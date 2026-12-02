// Third-party plugins: subscribed by URL or added by pasting a script (one plugin being one file). The source is stored (usable offline) and persisted on the device.
// They are identified by plugin id (install guarantees uniqueness). A subscribed plugin is checked for an update at most once a day after start-up: a new version reaching no new hosts replaces the old one directly
// and one reaching new hosts only has its version recorded, waiting for the user to confirm on the plugin page. A pasted plugin has no URL and is not checked, and pasting a new version of the same id is the update.
import { type PluginManifest, Plugins } from "ntv-native";
import { untracked } from "nsh";
import { uiLanguage } from "../lib/i18n";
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

const state = persisted<Subscription[]>("ntv.plugins.v1", [], parseSubscriptions);

/** Manifests are cached by language and source, an unchanged source meaning an unchanged manifest, so reading the list does not parse it again every time. */
const manifests = new Map<string, PluginManifest>();

/** Reads the manifest of a source in the language shown (everything stored has been validated; reading it follows the language). */
export function manifestOf(source: string): PluginManifest {
  const language = uiLanguage();
  const key = `${language}
${source}`;
  let manifest = manifests.get(key);
  if (!manifest) {
    manifest = Plugins.manifest(source, language);
    manifests.set(key, manifest);
  }
  return manifest;
}

/** Whether the read at start-up has finished. */
export const subscriptionsLoaded = () => state.loaded();

/** Every subscription, the first subscribed first. */
export const allSubscriptions = () => state.get();

/** A plugin id. */
export const subscriptionId = (s: Subscription) => manifestOf(s.source).id;

export const subscriptionByUrl = (url: string) => state.get().find((s) => s.url === url);

export const subscriptionById = (id: string) => state.get().find((s) => subscriptionId(s) === id);

export function addSubscription(d: Downloaded) {
  const now = Date.now();
  state.update((list) => [...list, { url: d.url, source: d.source, addedAt: now, checkedAt: now, pendingVersion: null }]);
}

/** Replaces plugin `id`'s source with the new version. */
export function replaceSource(id: string, source: string) {
  state.update((list) =>
    list.map((s) => (subscriptionId(s) === id ? { ...s, source, checkedAt: Date.now(), pendingVersion: null } : s)),
  );
}

function markChecked(id: string, pendingVersion: number | null) {
  state.update((list) => list.map((s) => (subscriptionId(s) === id ? { ...s, checkedAt: Date.now(), pendingVersion } : s)));
}

export function removeSubscription(id: string) {
  state.update((list) => list.filter((s) => subscriptionId(s) !== id));
}

/** Checks one subscription for an update (only a subscribed one can be checked): one updatable directly is replaced at once and one needing confirmation only has its version recorded, with the result left to the caller to report. */
export async function checkUpdate(sub: Subscription & { url: string }): Promise<{ kind: UpdateKind; downloaded: Downloaded }> {
  const downloaded = await downloadPlugin(sub.url);
  const id = subscriptionId(sub);
  const kind = updateKind(manifestOf(sub.source), downloaded.manifest);
  if (kind === "auto") replaceSource(id, downloaded.source);
  else markChecked(id, kind === "confirm" ? downloaded.manifest.version : null);
  return { kind, downloaded };
}

/** Called once after start-up: the subscribed plugins last checked more than a day ago are checked one by one, and a failure records no check time so the next start-up tries again. */
export async function autoCheckUpdates() {
  for (const sub of untracked(allSubscriptions)) {
    if (sub.url === null || Date.now() - sub.checkedAt < CHECK_INTERVAL) continue;
    try {
      await checkUpdate({ ...sub, url: sub.url });
    } catch (e) {
      console.warn(`checking the plugin update failed: ${sub.url}`, e);
    }
  }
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
      manifestOf(s.source);
      return true;
    } catch {
      return false;
    }
  });
}
