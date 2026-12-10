// Third-party plugins: subscribed by URL or added by pasting a script (one plugin being one file). The source is stored (usable offline) and persisted on the device.
// They are identified by plugin id (install guarantees uniqueness). A subscribed plugin is checked for an update at most once a day after start-up: a new version reaching no new hosts replaces the old one directly
// and one reaching new hosts only has its version recorded, waiting for the user to confirm on the plugin page. A pasted plugin has no URL and is not checked, and pasting a new version of the same id is the update.
import { computed, untracked } from "nsh";
import { type PluginManifest, Plugins } from "ntv-native";
import { runPool } from "../lib/async";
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

const state = persisted<Subscription[]>("ntv.plugins.v1", [], parseSubscriptions);

/** Subscription object -> parsed manifest per language (O(1) identity lookup, GC'd automatically when removed/replaced). */
const subManifests = new WeakMap<Subscription, Partial<Record<UiLanguage, PluginManifest>>>();

/** Reads the manifest of a Subscription in the language shown using O(1) object-identity memoization. */
export function subscriptionManifest(sub: Subscription, language: UiLanguage = uiLanguage()): PluginManifest {
  let perLang = subManifests.get(sub);
  let manifest = perLang?.[language];
  if (!manifest) {
    manifest = Plugins.manifest(sub.source, language);
    if (!perLang) {
      perLang = {};
      subManifests.set(sub, perLang);
    }
    perLang[language] = manifest;
  }
  return manifest;
}

/** A changed copy of `s` that carries its parsed manifests over while the source stays the same (no re-parse on metadata-only updates). */
function patched(s: Subscription, patch: Partial<Subscription>): Subscription {
  const next = { ...s, ...patch };
  const manifests = subManifests.get(s);
  if (manifests && next.source === s.source) subManifests.set(next, manifests);
  return next;
}

/** A plugin id (language-independent, O(1) cached per Subscription). */
const subscriptionId = (s: Subscription) => subscriptionManifest(s, "en").id;

/** Memoized O(1) lookup index over subscriptions. */
const indexOfSubscriptions = computed(() => {
  const byId = new Map<string, Subscription>();
  const byUrl = new Map<string, Subscription>();
  for (const s of state.get()) {
    // Manifest id is language-independent; reading in "en" avoids tying index build to language switches.
    byId.set(subscriptionId(s), s);
    if (s.url !== null) byUrl.set(s.url, s);
  }
  return { byId, byUrl };
});

/** Whether the read at start-up has finished. */
export const subscriptionsLoaded = () => state.loaded();
/** Every subscription, the first subscribed first. */
export const allSubscriptions = () => state.get();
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
  state.update((list) =>
    list.map((s) => (subscriptionId(s) === id ? patched(s, { source, checkedAt: Date.now(), pendingVersion: null }) : s)),
  );
}

function markChecked(id: string, pendingVersion: number | null) {
  state.update((list) => list.map((s) => (subscriptionId(s) === id ? patched(s, { checkedAt: Date.now(), pendingVersion }) : s)));
}

export function removeSubscription(id: string) {
  state.update((list) => list.filter((s) => subscriptionId(s) !== id));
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

  type CheckOutcome = { url: string; prevSource: string; kind: UpdateKind; downloaded: Downloaded; at: number };
  const outcomes = new Map<string, CheckOutcome>();

  await runPool(due.length, UPDATE_CONCURRENCY, async (idx) => {
    const sub = due[idx];
    try {
      const downloaded = await downloadPlugin(sub.url);
      const id = subscriptionId(sub);
      const kind = updateKind(subscriptionManifest(sub), downloaded.manifest);
      outcomes.set(id, { url: sub.url, prevSource: sub.source, kind, downloaded, at: Date.now() });
    } catch (e) {
      console.warn(`checking the plugin update failed: ${sub.url}`, e);
    }
  });
  if (outcomes.size === 0) return;

  state.update((list) => {
    let changed = false;
    const next = list.map((s) => {
      const outcome = outcomes.get(subscriptionId(s));
      if (!outcome || s.url !== outcome.url || s.source !== outcome.prevSource) return s;
      changed = true;
      if (outcome.kind === "auto") {
        return patched(s, { source: outcome.downloaded.source, checkedAt: outcome.at, pendingVersion: null });
      }
      return patched(s, { checkedAt: outcome.at, pendingVersion: outcome.kind === "confirm" ? outcome.downloaded.manifest.version : null });
    });
    return changed ? next : list;
  });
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
