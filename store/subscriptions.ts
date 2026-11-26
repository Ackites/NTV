import { type PluginManifest, Plugins } from "ntv-native";
import { untracked } from "nsh";
import { type Downloaded, downloadPlugin, type UpdateKind, updateKind } from "../lib/plugin-source";
import { persisted } from "./persist";

export interface Subscription {
  url: string;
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

/** Manifests are cached by source, unchanged source meaning an unchanged manifest, so reading the list does not parse it again every time. */
const manifests = new Map<string, PluginManifest>();

/** Reads the manifest of a source (everything stored has been validated). */
export function manifestOf(source: string): PluginManifest {
  let manifest = manifests.get(source);
  if (!manifest) {
    manifest = Plugins.manifest(source);
    manifests.set(source, manifest);
  }
  return manifest;
}

/** Whether the read at start-up has finished. */
export const subscriptionsLoaded = () => state.loaded();

/** Every subscription, the first subscribed first. */
export const allSubscriptions = () => state.get();

export const subscriptionByUrl = (url: string) => state.get().find((s) => s.url === url);

export function addSubscription(d: Downloaded) {
  const now = Date.now();
  state.update((list) => [...list, { url: d.url, source: d.source, addedAt: now, checkedAt: now, pendingVersion: null }]);
}

export function replaceSource(url: string, source: string) {
  state.update((list) =>
    list.map((s) => (s.url === url ? { ...s, source, checkedAt: Date.now(), pendingVersion: null } : s)),
  );
}

function markChecked(url: string, pendingVersion: number | null) {
  state.update((list) => list.map((s) => (s.url === url ? { ...s, checkedAt: Date.now(), pendingVersion } : s)));
}

export function removeSubscription(url: string) {
  state.update((list) => list.filter((s) => s.url !== url));
}

export async function checkUpdate(sub: Subscription): Promise<{ kind: UpdateKind; downloaded: Downloaded }> {
  const downloaded = await downloadPlugin(sub.url);
  const kind = updateKind(manifestOf(sub.source), downloaded.manifest);
  if (kind === "auto") replaceSource(sub.url, downloaded.source);
  else markChecked(sub.url, kind === "confirm" ? downloaded.manifest.version : null);
  return { kind, downloaded };
}

export async function autoCheckUpdates() {
  for (const sub of untracked(allSubscriptions)) {
    if (Date.now() - sub.checkedAt < CHECK_INTERVAL) continue;
    try {
      await checkUpdate(sub);
    } catch (e) {
      console.warn(`检查插件更新失败：${sub.url}`, e);
    }
  }
}

function isSubscription(value: unknown): value is Subscription {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.url === "string" &&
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
