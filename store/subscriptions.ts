// Third-party plugins: subscribed by URL or added by pasting a script (one plugin being one file). The source is stored (usable offline) and persisted on the device.
// They are identified by plugin id (install guarantees uniqueness). A subscribed plugin is checked for an update at most once a day after start-up: a new version reaching no new hosts replaces the old one directly
// and one reaching new hosts only has its version recorded, waiting for the user to confirm on the plugin page. A pasted plugin has no URL and is not checked, and pasting a new version of the same id is the update.
import { type PluginManifest, Plugins } from "ntv-native";
import { untracked } from "nsh";
import { type UiLanguage, uiLanguage } from "../lib/i18n";
import { type Downloaded, downloadPlugin, type UpdateKind, updateKind } from "../lib/plugin-source";
import { persisted } from "./persist";

export interface Subscription {
  /** The subscription URL (tidied up); null for one added by pasting a script. */
  url: string | null;
  /** The plugin's source. */
  source: string;
  addedAt: number;
  /** When the update was last checked. */
  checkedAt: number;
  /** The version of a remote update waiting for confirmation (one reaching new hosts). */
  pendingVersion: number | null;
}

/** The minimum interval between automatic update checks. */
const CHECK_INTERVAL = 24 * 60 * 60 * 1000;

/** Bounded concurrency for startup update checks. */
const UPDATE_CONCURRENCY = 4;

/** Maximum cached raw-source manifests per language for ad-hoc manifestOf(source) lookups. */
const MAX_RAW_MANIFEST_CACHE = 64;

const state = persisted<Subscription[]>("ntv.plugins.v1", [], parseSubscriptions);

/** Per-language manifest cache keyed directly by source string (no giant key concatenation) and bounded to avoid leaking removed sources. */
const rawManifests: Record<UiLanguage, Map<string, PluginManifest>> = { en: new Map(), zh: new Map() };

/** Subscription object -> parsed manifest per language (O(1) identity lookup without hashing 50-512 KB source strings). */
const subManifests = new WeakMap<Subscription, Partial<Record<UiLanguage, PluginManifest>>>();

/** Reads the manifest of a source in `language` (bounded cache, zero key concatenation). */
function manifestIn(source: string, language: UiLanguage): PluginManifest {
  const cache = rawManifests[language];
  let manifest = cache.get(source);
  if (!manifest) {
    manifest = Plugins.manifest(source, language);
    if (cache.size >= MAX_RAW_MANIFEST_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(source, manifest);
  }
  return manifest;
}

/** Reads the manifest of a source in the language shown (everything stored has been validated; reading it follows the language). */
export function manifestOf(source: string): PluginManifest {
  return manifestIn(source, uiLanguage());
}

/** Reads the manifest of a Subscription in the language shown using O(1) object-identity memoization. */
export function subscriptionManifest(sub: Subscription, language: UiLanguage = uiLanguage()): PluginManifest {
  let perLang = subManifests.get(sub);
  let manifest = perLang?.[language];
  if (!manifest) {
    manifest = manifestIn(sub.source, language);
    if (!perLang) {
      perLang = {};
      subManifests.set(sub, perLang);
    }
    perLang[language] = manifest;
  }
  return manifest;
}

/** Removes evicted source strings from the per-language manifest caches. */
function evictSource(source: string) {
  rawManifests.en.delete(source);
  rawManifests.zh.delete(source);
}

/** Lazy version-stamped O(1) lookup index over subscriptions. */
let subIndex: {
  list: Subscription[];
  byId: Map<string, Subscription>;
  byUrl: Map<string, Subscription>;
} | null = null;

function indexOfSubscriptions(): { list: Subscription[]; byId: Map<string, Subscription>; byUrl: Map<string, Subscription> } {
  const list = state.get();
  if (subIndex !== null && subIndex.list === list) return subIndex;
  const byId = new Map<string, Subscription>();
  const byUrl = new Map<string, Subscription>();
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    // Manifest id is language-independent; reading in "en" avoids tying index build to language switches.
    byId.set(subscriptionManifest(s, "en").id, s);
    if (s.url !== null) byUrl.set(s.url, s);
  }
  subIndex = { list, byId, byUrl };
  return subIndex;
}

/** Whether the read at start-up has finished. */
export const subscriptionsLoaded = () => state.loaded();

/** Every subscription, the first subscribed first. */
export const allSubscriptions = () => state.get();

/** A plugin id (language-independent, O(1) cached per Subscription). */
export const subscriptionId = (s: Subscription) => subscriptionManifest(s, "en").id;

export const subscriptionByUrl = (url: string) => indexOfSubscriptions().byUrl.get(url);

export const subscriptionById = (id: string) => indexOfSubscriptions().byId.get(id);

export function addSubscription(d: Downloaded) {
  const now = Date.now();
  const entry: Subscription = { url: d.url, source: d.source, addedAt: now, checkedAt: now, pendingVersion: null };
  // Seed WeakMap cache for the current language from the already-parsed manifest.
  subManifests.set(entry, { [untracked(uiLanguage)]: d.manifest });
  state.update((list) => [...list, entry]);
}

/** Replaces plugin `id`'s source with the new version. */
export function replaceSource(id: string, source: string) {
  const oldSources: string[] = [];
  state.update((list) =>
    list.map((s) => {
      if (subscriptionId(s) !== id) return s;
      if (s.source !== source) oldSources.push(s.source);
      return { ...s, source, checkedAt: Date.now(), pendingVersion: null };
    }),
  );
  for (const old of oldSources) evictSource(old);
}

function markChecked(id: string, pendingVersion: number | null) {
  state.update((list) => list.map((s) => (subscriptionId(s) === id ? { ...s, checkedAt: Date.now(), pendingVersion } : s)));
}

export function removeSubscription(id: string) {
  const oldSources: string[] = [];
  state.update((list) =>
    list.filter((s) => {
      if (subscriptionId(s) !== id) return true;
      oldSources.push(s.source);
      return false;
    }),
  );
  for (const old of oldSources) evictSource(old);
}

/** Checks one subscription for an update (only a subscribed one can be checked): one updatable directly is replaced at once and one needing confirmation only has its version recorded, with the result left to the caller to report. */
export async function checkUpdate(sub: Subscription & { url: string }): Promise<{ kind: UpdateKind; downloaded: Downloaded }> {
  const downloaded = await downloadPlugin(sub.url);
  const id = subscriptionId(sub);
  const kind = updateKind(subscriptionManifest(sub), downloaded.manifest);
  if (kind === "auto") replaceSource(id, downloaded.source);
  else markChecked(id, kind === "confirm" ? downloaded.manifest.version : null);
  return { kind, downloaded };
}

/**
 * Called once after start-up: checks stale subscribed plugins with bounded parallelism and commits all changes
 * in a single persisted write (avoiding N full-source Storage rewrites at startup).
 */
export async function autoCheckUpdates() {
  const now = Date.now();
  const due = untracked(allSubscriptions).filter(
    (sub): sub is Subscription & { url: string } => sub.url !== null && now - sub.checkedAt >= CHECK_INTERVAL,
  );
  if (due.length === 0) return;

  type CheckOutcome = { id: string; url: string; prevSource: string; kind: UpdateKind; downloaded: Downloaded; at: number };
  const outcomes = new Map<string, CheckOutcome>();
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < due.length) {
      const sub = due[nextIdx++];
      try {
        const downloaded = await downloadPlugin(sub.url);
        const id = subscriptionId(sub);
        const kind = updateKind(subscriptionManifest(sub), downloaded.manifest);
        outcomes.set(id, { id, url: sub.url, prevSource: sub.source, kind, downloaded, at: Date.now() });
      } catch (e) {
        console.warn(`checking the plugin update failed: ${sub.url}`, e);
      }
    }
  };

  const workers = Math.min(UPDATE_CONCURRENCY, due.length);
  await Promise.all(Array.from({ length: workers }, worker));
  if (outcomes.size === 0) return;

  const evicted: string[] = [];
  state.update((list) => {
    let changed = false;
    const next = list.map((s) => {
      const id = subscriptionId(s);
      const outcome = outcomes.get(id);
      if (!outcome || s.url !== outcome.url || s.source !== outcome.prevSource) return s;
      changed = true;
      if (outcome.kind === "auto") {
        if (s.source !== outcome.downloaded.source) evicted.push(s.source);
        return { ...s, source: outcome.downloaded.source, checkedAt: outcome.at, pendingVersion: null };
      }
      return { ...s, checkedAt: outcome.at, pendingVersion: outcome.kind === "confirm" ? outcome.downloaded.manifest.version : null };
    });
    return changed ? next : list;
  });
  for (const old of evicted) evictSource(old);
}

function isSubscription(value: unknown): value is Subscription {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    (typeof v.url === "string" || v.url === null) &&
    typeof v.source === "string" &&
    typeof v.addedAt === "number" &&
    typeof v.checkedAt === "number" &&
    (typeof v.pendingVersion === "number" || v.pendingVersion === null)
  );
}

/** Validates the stored data: not an array is dropped entirely and individually damaged entries or ones with an invalid manifest are skipped. */
function parseSubscriptions(raw: unknown): Subscription[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.filter(isSubscription).filter((s) => {
    try {
      subscriptionManifest(s, "en");
      return true;
    } catch {
      return false;
    }
  });
}
