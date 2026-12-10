// Installed Stremio Protocol v3 addons: multi-instance (keyed by UUID instanceId so multiple
// configured instances of the same manifest.id can coexist), priority-ordered, secret-redacted,
// and persisted on the device under "ntv.stremio-addons.v1".
import { computed, untracked } from "nsh";
import {
  Stremio,
  type StremioBehaviorHints,
  type StremioCatalogSpec,
  type StremioConfigField,
  type StremioConfigKind,
  type StremioExtraSpec,
  type StremioManifest,
  type StremioManifestResult,
  type StremioResourceSpec,
} from "ntv-native";
import { addonHandlesResource } from "../lib/stremio-match";
import { persisted } from "./persist";

/** One installed Stremio addon instance. */
export interface StremioAddonInstance {
  /** Stable UUID supporting multiple configured instances of the same `manifest.id`. */
  instanceId: string;
  /** Canonical configured `manifest.json` URL (may contain credentials — never render raw in lists/logs). */
  transportUrl: string;
  /** Secret-safe redacted URL returned by `Stremio.redactUrl`. */
  redactedUrl: string;
  /** Derived `/configure` URL when configurable, or null. */
  configureUrl: string | null;
  /** Cached normalized Stremio Protocol v3 manifest snapshot. */
  manifest: StremioManifest;
  /** Whether this instance participates in catalog, meta, stream, and subtitle routing. */
  enabled: boolean;
  /** 0-based priority order (lower comes first). */
  order: number;
  installedAt: number;
  updatedAt: number;
}

/** Official preset addon offered as an explicit one-tap install option (never auto-installed). */
export interface StremioPresetAddon {
  id: string;
  name: string;
  url: string;
}

/** Explicit one-tap preset Stremio addons (no automatic installation or background telemetry). */
export const STREMIO_PRESET_ADDONS: readonly StremioPresetAddon[] = Object.freeze([
  Object.freeze({
    id: "com.linvo.cinemeta",
    name: "Cinemeta",
    url: "https://v3-cinemeta.strem.io/manifest.json",
  }),
  Object.freeze({
    id: "org.stremio.opensubtitlesv3",
    name: "OpenSubtitles v3",
    url: "https://opensubtitles-v3.strem.io/manifest.json",
  }),
]);

/** Optional overrides when installing or updating an addon (e.g. reusing a pre-fetched preview manifest). */
export interface StremioAddonFetchOptions {
  /** Cooperative cancellation token forwarded to `Stremio.fetchManifest`. */
  token?: string;
  /** Pre-fetched manifest result from an install preview to avoid a duplicate network fetch. */
  manifestResult?: StremioManifestResult;
}

const STORAGE_KEY = "ntv.stremio-addons.v1";

const state = persisted<StremioAddonInstance[]>(STORAGE_KEY, [], parseAddons);

/** Sorted addons normalized by ascending `order`. */
const orderedAddons = computed<StremioAddonInstance[]>(() => state.get());

/** Memoized O(1) lookup index over installed addon instances. */
const indexOfAddons = computed(() => {
  const byInstanceId = new Map<string, StremioAddonInstance>();
  const byTransportUrl = new Map<string, StremioAddonInstance>();
  for (const addon of orderedAddons()) {
    byInstanceId.set(addon.instanceId, addon);
    byTransportUrl.set(addon.transportUrl, addon);
  }
  return { byInstanceId, byTransportUrl };
});

/** Whether startup hydration from Storage has finished. */
export const stremioAddonsLoaded = (): boolean => state.loaded();

/** All installed Stremio addon instances in priority order (subscribed where read). */
export const stremioAddons = (): StremioAddonInstance[] => orderedAddons();

/** Enabled Stremio addon instances in priority order (memoized via `computed`). */
export const enabledStremioAddons = computed<StremioAddonInstance[]>(() => orderedAddons().filter((a) => a.enabled));

/** Looks up an installed addon by `instanceId` in O(1); returns null if absent. */
export const addonByInstanceId = (instanceId: string): StremioAddonInstance | null =>
  indexOfAddons().byInstanceId.get(instanceId) ?? null;

/** Looks up an installed addon by canonical `transportUrl` (accepting `stremio://` aliases) in O(1); returns null if absent. */
export function addonByTransportUrl(transportUrl: string): StremioAddonInstance | null {
  const trimmed = transportUrl.trim();
  if (!trimmed) return null;
  const byUrl = indexOfAddons().byTransportUrl;
  const direct = byUrl.get(trimmed);
  if (direct) return direct;
  if (trimmed.toLowerCase().startsWith("stremio://")) {
    return byUrl.get(`https://${trimmed.slice("stremio://".length)}`) ?? null;
  }
  return null;
}

/**
 * Returns enabled Stremio addon instances in priority order that handle `(resource, type, id)`
 * according to Stremio Protocol v3 `resources`, `types`, and `idPrefixes` routing rules.
 */
export function addonsForResource(resource: string, type: string, id?: string | null): StremioAddonInstance[] {
  return enabledStremioAddons().filter((addon) => addonHandlesResource(addon.manifest, resource, type, id));
}

function normalizeOrder(list: readonly StremioAddonInstance[]): StremioAddonInstance[] {
  return list.map((item, idx) => (item.order === idx ? item : { ...item, order: idx }));
}

function safeRedactedUrl(result: StremioManifestResult): string {
  const candidate = result.redactedUrl.trim();
  return candidate || Stremio.redactUrl(result.transportUrl);
}

/**
 * Fetches and installs a Stremio addon by URL (`http://`, `https://`, or `stremio://`).
 *
 * Multiple configured instances sharing the same `manifest.id` (different `transportUrl`s) are kept
 * as distinct instances with separate UUIDs. Installing an already-installed identical canonical
 * `transportUrl` updates that instance's cached manifest in place.
 */
export async function installStremioAddon(
  url: string,
  options?: StremioAddonFetchOptions,
): Promise<StremioAddonInstance> {
  const fetched = options?.manifestResult ?? (await Stremio.fetchManifest(url, options?.token));
  const now = Date.now();
  const redactedUrl = safeRedactedUrl(fetched);
  const configureUrl = fetched.configureUrl ?? null;

  let saved: StremioAddonInstance | null = null;
  state.update((list) => {
    const existingIdx = list.findIndex((a) => a.transportUrl === fetched.transportUrl);
    if (existingIdx >= 0) {
      const prev = list[existingIdx];
      const updated: StremioAddonInstance = {
        ...prev,
        transportUrl: fetched.transportUrl,
        redactedUrl,
        configureUrl,
        manifest: fetched.manifest,
        updatedAt: now,
      };
      saved = updated;
      const next = list.slice();
      next[existingIdx] = updated;
      return next;
    }

    const created: StremioAddonInstance = {
      instanceId: crypto.randomUUID(),
      transportUrl: fetched.transportUrl,
      redactedUrl,
      configureUrl,
      manifest: fetched.manifest,
      enabled: true,
      order: list.length,
      installedAt: now,
      updatedAt: now,
    };
    saved = created;
    return [...list, created];
  });

  return saved!;
}

/**
 * Updates an installed addon instance in place, optionally switching to a new configured `nextUrl`.
 * Preserves `instanceId`, `enabled`, `order`, and `installedAt`.
 */
export async function updateStremioAddon(
  instanceId: string,
  nextUrl?: string,
  options?: StremioAddonFetchOptions,
): Promise<StremioAddonInstance> {
  const existing = untracked(() => addonByInstanceId(instanceId));
  if (!existing) throw new Error(`Stremio addon instance not found: ${instanceId}`);

  const targetUrl = nextUrl?.trim() ? nextUrl : existing.transportUrl;
  const fetched = options?.manifestResult ?? (await Stremio.fetchManifest(targetUrl, options?.token));
  const redactedUrl = safeRedactedUrl(fetched);
  const configureUrl = fetched.configureUrl ?? null;
  const now = Date.now();

  let updated: StremioAddonInstance | null = null;
  let duplicate = false;
  state.update((list) => {
    const idx = list.findIndex((a) => a.instanceId === instanceId);
    if (idx < 0) return list;
    if (list.some((a) => a.instanceId !== instanceId && a.transportUrl === fetched.transportUrl)) {
      duplicate = true;
      return list;
    }
    const prev = list[idx];
    const nextItem: StremioAddonInstance = {
      ...prev,
      transportUrl: fetched.transportUrl,
      redactedUrl,
      configureUrl,
      manifest: fetched.manifest,
      updatedAt: now,
    };
    updated = nextItem;
    const next = list.slice();
    next[idx] = nextItem;
    return next;
  });

  if (duplicate) throw new Error(`Stremio addon already installed for URL: ${redactedUrl}`);
  if (!updated) throw new Error(`Stremio addon instance not found: ${instanceId}`);
  return updated;
}

/** Refreshes an installed addon's cached manifest from its current `transportUrl`. */
export function refreshStremioAddon(instanceId: string, token?: string): Promise<StremioAddonInstance> {
  return updateStremioAddon(instanceId, undefined, token ? { token } : undefined);
}

/** Enables or disables an installed addon instance, returning its resulting `enabled` state. */
export function toggleStremioAddon(instanceId: string, enabled?: boolean): boolean {
  let result = false;
  state.update((list) => {
    const idx = list.findIndex((a) => a.instanceId === instanceId);
    if (idx < 0) return list;
    const prev = list[idx];
    const nextEnabled = enabled ?? !prev.enabled;
    result = nextEnabled;
    if (prev.enabled === nextEnabled) return list;
    const next = list.slice();
    next[idx] = { ...prev, enabled: nextEnabled };
    return next;
  });
  return result;
}

/**
 * Reorders installed addon instances to match `instanceIds`.
 * Unknown IDs are ignored and any remaining installed instances stay appended in their previous order.
 */
export function reorderStremioAddons(instanceIds: readonly string[]): void {
  state.update((list) => {
    if (list.length <= 1) return list;
    const byId = new Map(list.map((a) => [a.instanceId, a]));
    const ordered: StremioAddonInstance[] = [];
    const seen = new Set<string>();
    for (const id of instanceIds) {
      const addon = byId.get(id);
      if (addon && !seen.has(id)) {
        seen.add(id);
        ordered.push(addon);
      }
    }
    for (const addon of list) {
      if (!seen.has(addon.instanceId)) ordered.push(addon);
    }
    const changed = ordered.some((item, idx) => item.instanceId !== list[idx].instanceId || item.order !== idx);
    return changed ? normalizeOrder(ordered) : list;
  });
}

/** Removes an installed addon instance by `instanceId`, returning whether it existed. */
export function removeStremioAddon(instanceId: string): boolean {
  let removed = false;
  state.update((list) => {
    const filtered = list.filter((a) => a.instanceId !== instanceId);
    if (filtered.length === list.length) return list;
    removed = true;
    return normalizeOrder(filtered);
  });
  return removed;
}

/** Clears all installed Stremio addon instances. */
export function clearStremioAddons(): void {
  state.set([]);
}

// ---------------------------------------------------------------- Storage validation

const CONFIG_KINDS = new Set<StremioConfigKind>(["text", "number", "password", "checkbox", "select"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const optionalString = (v: unknown): string | null => (typeof v === "string" ? v : null);
const stringArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function parseExtraSpec(raw: unknown): StremioExtraSpec | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name) return null;
  return {
    name: raw.name,
    isRequired: raw.isRequired === true,
    options: stringArray(raw.options),
    optionsLimit: typeof raw.optionsLimit === "number" && Number.isInteger(raw.optionsLimit) ? raw.optionsLimit : null,
  };
}

function parseResourceSpec(raw: unknown): StremioResourceSpec | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name) return null;
  return {
    name: raw.name,
    types: stringArray(raw.types),
    idPrefixes: Array.isArray(raw.idPrefixes) ? stringArray(raw.idPrefixes) : null,
  };
}

function parseCatalogSpec(raw: unknown): StremioCatalogSpec | null {
  if (!isRecord(raw) || typeof raw.type !== "string" || !raw.type || typeof raw.id !== "string" || !raw.id) return null;
  const extra = Array.isArray(raw.extra) ? raw.extra.map(parseExtraSpec).filter((e): e is StremioExtraSpec => e !== null) : [];
  return {
    type: raw.type,
    id: raw.id,
    name: optionalString(raw.name),
    extra,
  };
}

function parseConfigField(raw: unknown): StremioConfigField | null {
  if (!isRecord(raw) || typeof raw.key !== "string" || !raw.key) return null;
  if (typeof raw.type !== "string" || !CONFIG_KINDS.has(raw.type as StremioConfigKind)) return null;
  return {
    key: raw.key,
    type: raw.type as StremioConfigKind,
    default: optionalString(raw.default),
    title: optionalString(raw.title),
    options: stringArray(raw.options),
    required: raw.required === true,
  };
}

function parseBehaviorHints(raw: unknown): StremioBehaviorHints {
  const r = isRecord(raw) ? raw : {};
  return {
    adult: r.adult === true,
    p2p: r.p2p === true,
    configurable: r.configurable === true,
    configurationRequired: r.configurationRequired === true,
  };
}

function parseManifest(raw: unknown): StremioManifest | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id || typeof raw.version !== "string" || typeof raw.name !== "string" || !raw.name) {
    return null;
  }
  const resources = Array.isArray(raw.resources)
    ? raw.resources.map(parseResourceSpec).filter((r): r is StremioResourceSpec => r !== null)
    : [];
  const catalogs = Array.isArray(raw.catalogs)
    ? raw.catalogs.map(parseCatalogSpec).filter((c): c is StremioCatalogSpec => c !== null)
    : [];
  const addonCatalogs = Array.isArray(raw.addonCatalogs)
    ? raw.addonCatalogs.map(parseCatalogSpec).filter((c): c is StremioCatalogSpec => c !== null)
    : [];
  const config = Array.isArray(raw.config)
    ? raw.config.map(parseConfigField).filter((f): f is StremioConfigField => f !== null)
    : [];
  return {
    id: raw.id,
    version: raw.version,
    name: raw.name,
    description: optionalString(raw.description),
    logo: optionalString(raw.logo),
    background: optionalString(raw.background),
    types: stringArray(raw.types),
    resources,
    catalogs,
    addonCatalogs,
    idPrefixes: Array.isArray(raw.idPrefixes) ? stringArray(raw.idPrefixes) : null,
    behaviorHints: parseBehaviorHints(raw.behaviorHints),
    config,
  };
}

function parseAddonInstance(raw: unknown, fallbackOrder: number): StremioAddonInstance | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.instanceId !== "string" || !raw.instanceId) return null;
  if (typeof raw.transportUrl !== "string" || !raw.transportUrl) return null;
  const manifest = parseManifest(raw.manifest);
  if (!manifest) return null;
  const redactedUrl =
    typeof raw.redactedUrl === "string" && raw.redactedUrl.trim() ? raw.redactedUrl : Stremio.redactUrl(raw.transportUrl);
  const installedAt = typeof raw.installedAt === "number" && Number.isFinite(raw.installedAt) ? raw.installedAt : 0;
  const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : installedAt;
  const order = typeof raw.order === "number" && Number.isFinite(raw.order) ? raw.order : fallbackOrder;
  return {
    instanceId: raw.instanceId,
    transportUrl: raw.transportUrl,
    redactedUrl,
    configureUrl: optionalString(raw.configureUrl),
    manifest,
    enabled: raw.enabled !== false,
    order,
    installedAt,
    updatedAt,
  };
}

/** Validates persisted addon list: non-arrays are dropped and individually damaged entries are skipped. */
function parseAddons(raw: unknown): StremioAddonInstance[] | null {
  if (!Array.isArray(raw)) return null;
  const seenInstanceIds = new Set<string>();
  const seenUrls = new Set<string>();
  const parsed: StremioAddonInstance[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = parseAddonInstance(raw[i], i);
    if (!item || seenInstanceIds.has(item.instanceId) || seenUrls.has(item.transportUrl)) continue;
    seenInstanceIds.add(item.instanceId);
    seenUrls.add(item.transportUrl);
    parsed.push(item);
  }
  parsed.sort((a, b) => a.order - b.order);
  return normalizeOrder(parsed);
}
