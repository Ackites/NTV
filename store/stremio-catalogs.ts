// Pinned Stremio home catalog rows: persists user-selected browsable catalogs from installed
// Stremio addons in display order under "ntv.stremio-home.v1".
import { computed, untracked } from "nsh";
import type { StremioCatalogSpec } from "ntv-native";
import { catalogRequiresSearch } from "../lib/stremio-match";
import { persisted } from "./persist";
import { addonByInstanceId, enabledStremioAddons, type StremioAddonInstance } from "./stremio";

/** One Stremio catalog row pinned for the Home feed. */
export interface PinnedStremioCatalog {
  /** Stable unique key `${instanceId}|${type}|${catalogId}`. */
  key: string;
  instanceId: string;
  type: string;
  catalogId: string;
  title: string;
  enabled: boolean;
  order: number;
}

/** One browsable Stremio catalog offered by an enabled addon, paired with its current pin state. */
export interface AvailableStremioCatalog {
  key: string;
  instanceId: string;
  addonName: string;
  type: string;
  catalogId: string;
  title: string;
  spec: StremioCatalogSpec;
  pinned: boolean;
  enabled: boolean;
}

const STORAGE_KEY = "ntv.stremio-home.v1";

const state = persisted<PinnedStremioCatalog[]>(STORAGE_KEY, [], parsePinnedCatalogs);

/** Builds the stable key for a Stremio addon catalog row. */
export function pinnedCatalogKey(instanceId: string, type: string, catalogId: string): string {
  return `${instanceId}|${type}|${catalogId}`;
}

/** Reports whether a catalog can be fetched bare (no required extras such as `search`). */
function isBrowsableCatalog(spec: StremioCatalogSpec): boolean {
  return !catalogRequiresSearch(spec) && !spec.extra.some((extra) => extra.isRequired);
}

function catalogTitleOf(spec: StremioCatalogSpec): string {
  const name = spec.name?.trim();
  return name || spec.id;
}

function normalizeOrder(list: readonly PinnedStremioCatalog[]): PinnedStremioCatalog[] {
  return list.map((item, idx) => (item.order === idx ? item : { ...item, order: idx }));
}

const pinnedByKey = computed(() => new Map(state.get().map((item) => [item.key, item])));

/** Whether startup hydration from Storage has finished. */
export const pinnedStremioCatalogsLoaded = (): boolean => state.loaded();

/** All pinned Stremio catalog entries in ascending display order (subscribed where read). */
export const pinnedStremioCatalogs = (): PinnedStremioCatalog[] => state.get();

/**
 * Enabled pinned Stremio catalog entries in display order.
 * Automatically hides rows whose owning installed addon is currently disabled.
 */
export const enabledPinnedStremioCatalogs = computed<PinnedStremioCatalog[]>(() =>
  state.get().filter((entry) => {
    if (!entry.enabled) return false;
    const addon = addonByInstanceId(entry.instanceId);
    return addon === null || addon.enabled;
  }),
);

/**
 * All browsable (non-required-extra) catalogs from currently enabled Stremio addons,
 * enriched with their current pinned/enabled status for catalog management screens.
 */
export const availableStremioCatalogs = computed<AvailableStremioCatalog[]>(() => {
  const byKey = pinnedByKey();
  const out: AvailableStremioCatalog[] = [];
  const seen = new Set<string>();
  for (const addon of enabledStremioAddons()) {
    for (const spec of addon.manifest.catalogs) {
      if (!isBrowsableCatalog(spec)) continue;
      const key = pinnedCatalogKey(addon.instanceId, spec.type, spec.id);
      if (seen.has(key)) continue;
      seen.add(key);
      const existing = byKey.get(key);
      out.push({
        key,
        instanceId: addon.instanceId,
        addonName: addon.manifest.name,
        type: spec.type,
        catalogId: spec.id,
        title: existing?.title ?? catalogTitleOf(spec),
        spec,
        pinned: existing !== undefined,
        enabled: existing?.enabled ?? false,
      });
    }
  }
  return out;
});

/**
 * Synchronizes pinned catalog entries for `addon` against its current manifest:
 * - Skips search-required and other required-extra catalogs.
 * - Preserves existing entries' `enabled` and `order` while refreshing renamed titles.
 * - Drops entries whose `(type, catalogId)` are no longer declared in `addon.manifest.catalogs`.
 * - Appends newly declared browsable catalogs with `enabled = enableByDefault`.
 */
export function syncPinnedCatalogsForAddon(
  addon: StremioAddonInstance,
  enableByDefault = false,
): PinnedStremioCatalog[] {
  const desired = new Map<string, { type: string; catalogId: string; title: string }>();
  for (const spec of addon.manifest.catalogs) {
    if (!isBrowsableCatalog(spec)) continue;
    const key = pinnedCatalogKey(addon.instanceId, spec.type, spec.id);
    if (!desired.has(key)) {
      desired.set(key, { type: spec.type, catalogId: spec.id, title: catalogTitleOf(spec) });
    }
  }

  let addonEntries: PinnedStremioCatalog[] = [];
  state.update((list) => {
    const kept: PinnedStremioCatalog[] = [];
    const seenForAddon = new Set<string>();

    for (const item of list) {
      if (item.instanceId !== addon.instanceId) {
        kept.push(item);
        continue;
      }
      const nextMeta = desired.get(item.key);
      if (!nextMeta) continue;
      seenForAddon.add(item.key);
      kept.push(item.title === nextMeta.title ? item : { ...item, title: nextMeta.title });
    }

    for (const [key, meta] of desired) {
      if (seenForAddon.has(key)) continue;
      kept.push({
        key,
        instanceId: addon.instanceId,
        type: meta.type,
        catalogId: meta.catalogId,
        title: meta.title,
        enabled: enableByDefault,
        order: kept.length,
      });
    }

    const normalized = normalizeOrder(kept);
    addonEntries = normalized.filter((item) => item.instanceId === addon.instanceId);
    const unchanged =
      normalized.length === list.length &&
      normalized.every(
        (item, idx) =>
          item.key === list[idx].key &&
          item.title === list[idx].title &&
          item.enabled === list[idx].enabled &&
          item.order === list[idx].order,
      );
    return unchanged ? list : normalized;
  });

  return addonEntries;
}

/** Removes every pinned catalog entry belonging to `instanceId`. */
export function removePinnedCatalogsForAddon(instanceId: string): void {
  state.update((list) => {
    const filtered = list.filter((item) => item.instanceId !== instanceId);
    return filtered.length === list.length ? list : normalizeOrder(filtered);
  });
}

/**
 * Toggles or sets whether pinned catalog `key` is enabled on Home.
 * If `key` corresponds to an available catalog not yet stored, inserts it with the target state.
 * Returns the resulting `enabled` state (false when `key` is unknown).
 */
export function togglePinnedStremioCatalog(key: string, enabled?: boolean): boolean {
  let result = false;
  state.update((list) => {
    const idx = list.findIndex((item) => item.key === key);
    if (idx >= 0) {
      const prev = list[idx];
      const nextEnabled = enabled ?? !prev.enabled;
      result = nextEnabled;
      if (prev.enabled === nextEnabled) return list;
      const next = list.slice();
      next[idx] = { ...prev, enabled: nextEnabled };
      return next;
    }

    const avail = untracked(availableStremioCatalogs).find((c) => c.key === key);
    if (!avail) return list;
    const nextEnabled = enabled ?? true;
    result = nextEnabled;
    return [
      ...list,
      {
        key: avail.key,
        instanceId: avail.instanceId,
        type: avail.type,
        catalogId: avail.catalogId,
        title: avail.title,
        enabled: nextEnabled,
        order: list.length,
      },
    ];
  });
  return result;
}

/**
 * Reorders pinned Stremio catalogs according to `keys`.
 * Unknown keys are ignored and unlisted existing entries remain appended in their prior order.
 */
export function reorderPinnedStremioCatalogs(keys: readonly string[]): void {
  state.update((list) => {
    if (list.length <= 1) return list;
    const byKey = new Map(list.map((item) => [item.key, item]));
    const ordered: PinnedStremioCatalog[] = [];
    const seen = new Set<string>();
    for (const key of keys) {
      const item = byKey.get(key);
      if (item && !seen.has(key)) {
        seen.add(key);
        ordered.push(item);
      }
    }
    for (const item of list) {
      if (!seen.has(item.key)) ordered.push(item);
    }
    const changed = ordered.some((item, idx) => item.key !== list[idx].key || item.order !== idx);
    return changed ? normalizeOrder(ordered) : list;
  });
}

/** Clears all pinned Stremio catalog entries. */
export function clearPinnedStremioCatalogs(): void {
  state.set([]);
}

// ---------------------------------------------------------------- Storage validation

function parsePinnedEntry(raw: unknown, fallbackOrder: number): PinnedStremioCatalog | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (
    typeof v.instanceId !== "string" ||
    !v.instanceId ||
    typeof v.type !== "string" ||
    !v.type ||
    typeof v.catalogId !== "string" ||
    !v.catalogId
  ) {
    return null;
  }
  const key = pinnedCatalogKey(v.instanceId, v.type, v.catalogId);
  const title = typeof v.title === "string" && v.title.trim() ? v.title.trim() : v.catalogId;
  const order = typeof v.order === "number" && Number.isFinite(v.order) ? v.order : fallbackOrder;
  return {
    key,
    instanceId: v.instanceId,
    type: v.type,
    catalogId: v.catalogId,
    title,
    enabled: v.enabled !== false,
    order,
  };
}

function parsePinnedCatalogs(raw: unknown): PinnedStremioCatalog[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const parsed: PinnedStremioCatalog[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = parsePinnedEntry(raw[i], i);
    if (!entry || seen.has(entry.key)) continue;
    seen.add(entry.key);
    parsed.push(entry);
  }
  parsed.sort((a, b) => a.order - b.order);
  return normalizeOrder(parsed);
}
