// Deterministic, commutative, and idempotent cross-device merge engine for backup payloads.
// Every tie-break is resolved solely by timestamp + canonical JSON content (never argument order),
// guaranteeing `merge(A, B) === merge(B, A)` and `merge(M, M) === M`.
import { Plugins } from "ntv-native";
import type { Binding } from "../store/bindings";
import type { CatalogConfig } from "../store/catalog";
import { type Favorite, type FavoriteTombstones, pruneFavoriteTombstones } from "../store/favorites";
import type { HistoryEntry } from "../store/history";
import type { SavedIndex } from "../store/indexes";
import type { Instance } from "../store/instances";
import type { LibraryRoot } from "../store/library";
import type { ManualMatch } from "../store/library-index";
import type { Skip } from "../store/player-prefs";
import { showKeyOf } from "../store/snapshot";
import type { StremioAddonInstance } from "../store/stremio";
import type { PinnedStremioCatalog } from "../store/stremio-catalogs";
import type { Subscription } from "../store/subscriptions";
import type { BackupPayload, SyncableStoreKey } from "./backup-envelope";

const MAX_HISTORY_ENTRIES = 200;
const MAX_FAVORITE_ENTRIES = 500;
const MAX_SKIP_ENTRIES = 300;

const SCALAR_LWW_KEYS: readonly SyncableStoreKey[] = [
  "ntv.resolvers.v1",
  "ntv.theme.v1",
  "ntv.appearance.v1",
  "ntv.language.v1",
  "ntv.torrent-settings.v1",
];

/**
 * Deterministically merges two backup payloads across devices.
 *
 * - Commutative: `mergeBackupPayloads(a, b, now)` equals `mergeBackupPayloads(b, a, now)`.
 * - Idempotent: `mergeBackupPayloads(m, m, now)` equals `m`.
 * - Pure: never mutates `local` or `remote`; `now` defaults to `Math.max(local.exportedAt, remote.exportedAt)`
 *   so 90-day favorite tombstone pruning stays deterministic even without wall-clock injection.
 */
export function mergeBackupPayloads(
  local: BackupPayload,
  remote: BackupPayload,
  now: number = Math.max(local.exportedAt, remote.exportedAt),
): BackupPayload {
  const stores: Partial<Record<SyncableStoreKey, unknown>> = {};
  const mergedUpdatedAt: Partial<Record<SyncableStoreKey, number>> = {};

  const recordTs = (key: SyncableStoreKey, hasA: boolean, hasB: boolean): { tsA: number; tsB: number } => {
    const tsA = keyTimestamp(local, key);
    const tsB = keyTimestamp(remote, key);
    if (hasA && hasB) mergedUpdatedAt[key] = Math.max(tsA, tsB);
    else if (hasA) mergedUpdatedAt[key] = tsA;
    else if (hasB) mergedUpdatedAt[key] = tsB;
    return { tsA, tsB };
  };

  // 1. Playback history: per-showKey newest updatedAt
  const histA = asArray<HistoryEntry>(local.stores["ntv.history.v3"]);
  const histB = asArray<HistoryEntry>(remote.stores["ntv.history.v3"]);
  if (histA !== undefined || histB !== undefined) {
    recordTs("ntv.history.v3", histA !== undefined, histB !== undefined);
    stores["ntv.history.v3"] = mergeHistory(histA ?? [], histB ?? []);
  }

  // 2. Favorites + 90-day deletion tombstones (LWW-Element-Set CRDT)
  const favA = asArray<Favorite>(local.stores["ntv.favorites.v3"]);
  const favB = asArray<Favorite>(remote.stores["ntv.favorites.v3"]);
  const mergedFavs = mergeFavoritesAndTombstones(
    favA ?? [],
    local.favoriteTombstones,
    favB ?? [],
    remote.favoriteTombstones,
    now,
  );
  if (favA !== undefined || favB !== undefined) {
    recordTs("ntv.favorites.v3", favA !== undefined, favB !== undefined);
    stores["ntv.favorites.v3"] = mergedFavs.favorites;
  }

  // 3. Player prefs + per-show skips
  const playerA = asPlainObject(local.stores["ntv.player.v1"]);
  const playerB = asPlainObject(remote.stores["ntv.player.v1"]);
  if (playerA !== undefined || playerB !== undefined) {
    const { tsA, tsB } = recordTs("ntv.player.v1", playerA !== undefined, playerB !== undefined);
    stores["ntv.player.v1"] = mergePlayerPrefs(playerA, tsA, playerB, tsB);
  }

  // 4. Media -> playback source bindings (per-key LWW)
  const bindingsA = asPlainObject(local.stores["ntv.bindings.v2"]) as Record<string, Binding> | undefined;
  const bindingsB = asPlainObject(remote.stores["ntv.bindings.v2"]) as Record<string, Binding> | undefined;
  if (bindingsA !== undefined || bindingsB !== undefined) {
    const { tsA, tsB } = recordTs("ntv.bindings.v2", bindingsA !== undefined, bindingsB !== undefined);
    stores["ntv.bindings.v2"] = mergeRecordByKey(bindingsA ?? {}, tsA, bindingsB ?? {}, tsB);
  }

  // 5. Third-party plugin subscriptions (by manifest id)
  const pluginsA = asArray<Subscription>(local.stores["ntv.plugins.v1"]);
  const pluginsB = asArray<Subscription>(remote.stores["ntv.plugins.v1"]);
  if (pluginsA !== undefined || pluginsB !== undefined) {
    recordTs("ntv.plugins.v1", pluginsA !== undefined, pluginsB !== undefined);
    stores["ntv.plugins.v1"] = mergeSubscriptions(pluginsA ?? [], pluginsB ?? []);
  }

  // 6. Plugin repository indexes (by URL)
  const indexesA = asArray<SavedIndex>(local.stores["ntv.plugin-indexes.v1"]);
  const indexesB = asArray<SavedIndex>(remote.stores["ntv.plugin-indexes.v1"]);
  if (indexesA !== undefined || indexesB !== undefined) {
    const { tsA, tsB } = recordTs("ntv.plugin-indexes.v1", indexesA !== undefined, indexesB !== undefined);
    stores["ntv.plugin-indexes.v1"] = mergeSavedIndexes(indexesA ?? [], tsA, indexesB ?? [], tsB);
  }

  // 7. Playback source instances (by id, merging config maps per key to preserve local secrets)
  const instancesA = asArray<Instance>(local.stores["ntv.instances.v1"]);
  const instancesB = asArray<Instance>(remote.stores["ntv.instances.v1"]);
  if (instancesA !== undefined || instancesB !== undefined) {
    const { tsA, tsB } = recordTs("ntv.instances.v1", instancesA !== undefined, instancesB !== undefined);
    stores["ntv.instances.v1"] = mergeInstances(instancesA ?? [], tsA, instancesB ?? [], tsB);
  }

  // 8. Plugin-level settings (per pluginId + setting key to preserve local secrets)
  const settingsA = asPlainObject(local.stores["ntv.plugin-settings.v1"]) as Record<string, Record<string, string>> | undefined;
  const settingsB = asPlainObject(remote.stores["ntv.plugin-settings.v1"]) as Record<string, Record<string, string>> | undefined;
  if (settingsA !== undefined || settingsB !== undefined) {
    const { tsA, tsB } = recordTs("ntv.plugin-settings.v1", settingsA !== undefined, settingsB !== undefined);
    stores["ntv.plugin-settings.v1"] = mergePluginSettings(settingsA ?? {}, tsA, settingsB ?? {}, tsB);
  }

  // 9. Stremio addons (union by instanceId & transportUrl, capturing dropped -> winning instanceId remap)
  const addonsA = asArray<StremioAddonInstance>(local.stores["ntv.stremio-addons.v1"]);
  const addonsB = asArray<StremioAddonInstance>(remote.stores["ntv.stremio-addons.v1"]);
  let addonInstanceRemap = new Map<string, string>();
  if (addonsA !== undefined || addonsB !== undefined) {
    const { tsA, tsB } = recordTs("ntv.stremio-addons.v1", addonsA !== undefined, addonsB !== undefined);
    const mergedAddons = mergeStremioAddons(addonsA ?? [], tsA, addonsB ?? [], tsB);
    stores["ntv.stremio-addons.v1"] = mergedAddons.addons;
    addonInstanceRemap = mergedAddons.instanceRemap;
  }

  // 10. Stremio pinned home catalogs (remaps dropped addon instanceIds before deduping by key)
  const pinnedA = asArray<PinnedStremioCatalog>(local.stores["ntv.stremio-home.v1"]);
  const pinnedB = asArray<PinnedStremioCatalog>(remote.stores["ntv.stremio-home.v1"]);
  if (pinnedA !== undefined || pinnedB !== undefined) {
    const { tsA, tsB } = recordTs("ntv.stremio-home.v1", pinnedA !== undefined, pinnedB !== undefined);
    stores["ntv.stremio-home.v1"] = mergePinnedCatalogs(pinnedA ?? [], tsA, pinnedB ?? [], tsB, addonInstanceRemap);
  }

  // 11. Library roots (union by instance|path preserving scrape toggle, always resetting scannedAt to null)
  const libA = asPlainObject(local.stores["ntv.library.v1"]);
  const libB = asPlainObject(remote.stores["ntv.library.v1"]);
  if (libA !== undefined || libB !== undefined) {
    const { tsA, tsB } = recordTs("ntv.library.v1", libA !== undefined, libB !== undefined);
    stores["ntv.library.v1"] = mergeLibrary(libA, tsA, libB, tsB);
  }

  // 11b. NTV JS catalog configuration (primary by newest timestamp, pinned[] union preserving newer order)
  const catA = local.stores["ntv.catalog.v1"];
  const catB = remote.stores["ntv.catalog.v1"];
  if (catA !== undefined || catB !== undefined) {
    const { tsA, tsB } = recordTs("ntv.catalog.v1", catA !== undefined, catB !== undefined);
    stores["ntv.catalog.v1"] = mergeCatalogConfig(catA, tsA, catB, tsB);
  }

  // 12. Scalar preference stores (LWW by per-key updatedAt with canonical tie-break)
  for (const key of SCALAR_LWW_KEYS) {
    const valA = local.stores[key];
    const valB = remote.stores[key];
    if (valA === undefined && valB === undefined) continue;
    const { tsA, tsB } = recordTs(key, valA !== undefined, valB !== undefined);
    if (valA === undefined) stores[key] = cloneJson(valB);
    else if (valB === undefined) stores[key] = cloneJson(valA);
    else stores[key] = cloneJson(pickNewer(valA, tsA, valB, tsB));
  }

  // 13. Manual library match overrides (per-key LWW)
  const manualTsA = manualTimestamp(local);
  const manualTsB = manualTimestamp(remote);
  const manualMatches = mergeRecordByKey(local.manualMatches, manualTsA, remote.manualMatches, manualTsB);

  const sortedStoreUpdatedAt: Partial<Record<SyncableStoreKey, number>> = {};
  for (const key of (Object.keys(mergedUpdatedAt) as SyncableStoreKey[]).sort(compareCodeUnits)) {
    sortedStoreUpdatedAt[key] = mergedUpdatedAt[key];
  }

  return {
    format: "ntv-backup",
    version: 1,
    encrypted: false,
    exportedAt: Math.max(local.exportedAt, remote.exportedAt),
    includeCredentials: local.includeCredentials || remote.includeCredentials,
    stores,
    storeUpdatedAt: sortedStoreUpdatedAt,
    manualMatches,
    manualMatchesUpdatedAt: Math.max(manualTsA, manualTsB),
    favoriteTombstones: mergedFavs.tombstones,
  };
}

function keyTimestamp(payload: BackupPayload, key: SyncableStoreKey): number {
  const ts = payload.storeUpdatedAt?.[key];
  return typeof ts === "number" && Number.isFinite(ts) && ts >= 0 ? ts : payload.exportedAt;
}

function manualTimestamp(payload: BackupPayload): number {
  const ts = payload.manualMatchesUpdatedAt;
  return typeof ts === "number" && Number.isFinite(ts) && ts >= 0 ? ts : payload.exportedAt;
}

// ---------------------------------------------------------------- Per-domain merge helpers

function mergeHistory(a: readonly HistoryEntry[], b: readonly HistoryEntry[]): HistoryEntry[] {
  const byShow = new Map<string, HistoryEntry>();
  for (const entry of [...a, ...b]) {
    const key = showKeyOf(entry.media);
    const prev = byShow.get(key);
    byShow.set(key, prev ? pickNewer(prev, prev.updatedAt, entry, entry.updatedAt) : entry);
  }
  const merged = Array.from(byShow.values());
  merged.sort((x, y) => y.updatedAt - x.updatedAt || compareCodeUnits(showKeyOf(x.media), showKeyOf(y.media)));
  return merged.slice(0, MAX_HISTORY_ENTRIES).map(cloneJson);
}

function mergeFavoritesAndTombstones(
  favA: readonly Favorite[],
  tombA: Readonly<FavoriteTombstones>,
  favB: readonly Favorite[],
  tombB: Readonly<FavoriteTombstones>,
  now: number,
): { favorites: Favorite[]; tombstones: FavoriteTombstones } {
  const combinedTombs: FavoriteTombstones = {};
  for (const [key, deletedAt] of Object.entries(pruneFavoriteTombstones(tombA, now))) {
    combinedTombs[key] = deletedAt;
  }
  for (const [key, deletedAt] of Object.entries(pruneFavoriteTombstones(tombB, now))) {
    const prev = combinedTombs[key];
    if (prev === undefined || deletedAt > prev) combinedTombs[key] = deletedAt;
  }

  const byShow = new Map<string, Favorite>();
  for (const fav of [...favA, ...favB]) {
    const key = showKeyOf(fav.media);
    const prev = byShow.get(key);
    byShow.set(key, prev ? pickNewer(prev, prev.addedAt, fav, fav.addedAt) : fav);
  }

  for (const [key, fav] of Array.from(byShow.entries())) {
    const deletedAt = combinedTombs[key];
    if (deletedAt === undefined) continue;
    if (deletedAt > fav.addedAt) {
      byShow.delete(key);
    } else {
      // Re-favorited at or after deletion wins; clear obsolete tombstone so CRDT stays clean.
      delete combinedTombs[key];
    }
  }

  const favorites = Array.from(byShow.values());
  favorites.sort((x, y) => y.addedAt - x.addedAt || compareCodeUnits(showKeyOf(x.media), showKeyOf(y.media)));

  const sortedTombs: FavoriteTombstones = {};
  for (const key of Object.keys(combinedTombs).sort(compareCodeUnits)) {
    sortedTombs[key] = combinedTombs[key];
  }

  return {
    favorites: favorites.slice(0, MAX_FAVORITE_ENTRIES).map(cloneJson),
    tombstones: sortedTombs,
  };
}

function mergePlayerPrefs(
  a: Record<string, unknown> | undefined,
  tsA: number,
  b: Record<string, unknown> | undefined,
  tsB: number,
): Record<string, unknown> {
  if (!a) return normalizePlayerPrefs(b!);
  if (!b) return normalizePlayerPrefs(a);

  const { skips: rawSkipsA, ...scalarsA } = a;
  const { skips: rawSkipsB, ...scalarsB } = b;
  // Preserve every scalar preference (including future Wave 1A audio/subtitle/night-mode fields).
  const winningScalars = cloneJson(pickNewer(scalarsA, tsA, scalarsB, tsB));

  const skipsA = extractSkips(rawSkipsA);
  const skipsB = extractSkips(rawSkipsB);
  const mergedSkips = mergeRecordByKey(skipsA, tsA, skipsB, tsB);

  const skipKeys = Object.keys(mergedSkips);
  const boundedSkips: Record<string, Skip> = {};
  for (let i = 0; i < Math.min(skipKeys.length, MAX_SKIP_ENTRIES); i++) {
    const key = skipKeys[i];
    boundedSkips[key] = mergedSkips[key];
  }

  return { ...winningScalars, skips: boundedSkips };
}

function normalizePlayerPrefs(raw: Record<string, unknown>): Record<string, unknown> {
  const { skips: rawSkips, ...scalars } = raw;
  const skips = extractSkips(rawSkips);
  const sortedSkips: Record<string, Skip> = {};
  for (const key of Object.keys(skips).sort(compareCodeUnits).slice(0, MAX_SKIP_ENTRIES)) {
    sortedSkips[key] = skips[key];
  }
  return { ...cloneJson(scalars), skips: sortedSkips };
}

function extractSkips(raw: unknown): Record<string, Skip> {
  const obj = asPlainObject(raw);
  if (!obj) return {};
  const out: Record<string, Skip> = {};
  for (const [key, value] of Object.entries(obj)) {
    const v = asPlainObject(value);
    if (!v) continue;
    const intro = typeof v.intro === "number" && Number.isFinite(v.intro) && v.intro > 0 ? Math.round(v.intro) : 0;
    const outro = typeof v.outro === "number" && Number.isFinite(v.outro) && v.outro > 0 ? Math.round(v.outro) : 0;
    if (intro > 0 || outro > 0) out[key] = { intro, outro };
  }
  return out;
}

function mergeSubscriptions(a: readonly Subscription[], b: readonly Subscription[]): Subscription[] {
  interface TaggedSub {
    id: string;
    version: number;
    sub: Subscription;
  }

  const byId = new Map<string, TaggedSub>();
  for (const sub of [...a, ...b]) {
    const meta = readSubscriptionMeta(sub);
    const prev = byId.get(meta.id);
    if (!prev) {
      byId.set(meta.id, { id: meta.id, version: meta.version, sub });
      continue;
    }
    if (meta.version !== prev.version) {
      if (meta.version > prev.version) byId.set(meta.id, { id: meta.id, version: meta.version, sub });
      continue;
    }
    const prevTs = Math.max(prev.sub.checkedAt, prev.sub.addedAt);
    const nextTs = Math.max(sub.checkedAt, sub.addedAt);
    const winner = pickNewer(prev.sub, prevTs, sub, nextTs);
    byId.set(meta.id, { id: meta.id, version: meta.version, sub: winner });
  }

  const list = Array.from(byId.values());
  list.sort((x, y) => x.sub.addedAt - y.sub.addedAt || compareCodeUnits(x.id, y.id));
  return list.map((item) => cloneJson(item.sub));
}

function readSubscriptionMeta(sub: Subscription): { id: string; version: number } {
  try {
    const manifest = Plugins.manifest(sub.source, "en");
    return { id: manifest.id, version: manifest.version };
  } catch {
    return { id: sub.url ?? sub.source, version: 0 };
  }
}

function mergeSavedIndexes(
  a: readonly SavedIndex[],
  tsA: number,
  b: readonly SavedIndex[],
  tsB: number,
): SavedIndex[] {
  const mapA = new Map(a.map((item) => [item.url, item]));
  const mapB = new Map(b.map((item) => [item.url, item]));
  const urls = new Set<string>([...mapA.keys(), ...mapB.keys()]);
  const out: SavedIndex[] = [];

  for (const url of urls) {
    const itemA = mapA.get(url);
    const itemB = mapB.get(url);
    if (itemA && itemB) {
      const name = pickNewer(itemA.name, tsA, itemB.name, tsB);
      out.push({ url, name, addedAt: Math.min(itemA.addedAt, itemB.addedAt) });
    } else {
      const only = (itemA ?? itemB)!;
      out.push({ url: only.url, name: only.name, addedAt: only.addedAt });
    }
  }

  out.sort((x, y) => x.addedAt - y.addedAt || compareCodeUnits(x.url, y.url));
  return out;
}

function mergeInstances(
  a: readonly Instance[],
  tsA: number,
  b: readonly Instance[],
  tsB: number,
): Instance[] {
  const mapA = new Map(a.map((inst) => [inst.id, inst]));
  const mapB = new Map(b.map((inst) => [inst.id, inst]));
  const mergedById = new Map<string, Instance>();

  for (const id of new Set([...mapA.keys(), ...mapB.keys()])) {
    const instA = mapA.get(id);
    const instB = mapB.get(id);
    if (instA && instB) {
      const metaA = { plugin: instA.plugin, name: instA.name, enabled: instA.enabled };
      const metaB = { plugin: instB.plugin, name: instB.name, enabled: instB.enabled };
      const meta = pickNewer(metaA, tsA, metaB, tsB);
      // Merge config per key so a credential-stripped remote payload never wipes local secrets.
      const config = mergeRecordByKey(instA.config, tsA, instB.config, tsB);
      mergedById.set(id, { id, plugin: meta.plugin, name: meta.name, config, enabled: meta.enabled });
    } else {
      const only = (instA ?? instB)!;
      mergedById.set(id, {
        id: only.id,
        plugin: only.plugin,
        name: only.name,
        config: sortStringRecord(only.config),
        enabled: only.enabled,
      });
    }
  }

  const primaryIsA = choosePrimary(a, tsA, b, tsB);
  const primary = primaryIsA ? a : b;
  const secondary = primaryIsA ? b : a;
  const ordered: Instance[] = [];
  const emitted = new Set<string>();

  for (const item of [...primary, ...secondary]) {
    if (emitted.has(item.id)) continue;
    emitted.add(item.id);
    const resolved = mergedById.get(item.id);
    if (resolved) ordered.push(resolved);
  }
  return ordered;
}

function mergePluginSettings(
  a: Record<string, Record<string, string>>,
  tsA: number,
  b: Record<string, Record<string, string>>,
  tsB: number,
): Record<string, Record<string, string>> {
  const pluginIds = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).sort(compareCodeUnits);
  const out: Record<string, Record<string, string>> = {};
  for (const pluginId of pluginIds) {
    const recA = asPlainObject(a[pluginId]) as Record<string, string> | undefined;
    const recB = asPlainObject(b[pluginId]) as Record<string, string> | undefined;
    const merged = mergeRecordByKey(recA ?? {}, tsA, recB ?? {}, tsB);
    if (Object.keys(merged).length > 0) out[pluginId] = merged;
  }
  return out;
}

function mergeStremioAddons(
  a: readonly StremioAddonInstance[],
  tsA: number,
  b: readonly StremioAddonInstance[],
  tsB: number,
): { addons: StremioAddonInstance[]; instanceRemap: Map<string, string> } {
  // Phase 1: Deduplicate by instanceId (newest updatedAt wins)
  const byInstanceId = new Map<string, StremioAddonInstance>();
  for (const addon of [...a, ...b]) {
    const prev = byInstanceId.get(addon.instanceId);
    byInstanceId.set(addon.instanceId, prev ? pickNewerAddon(prev, addon) : addon);
  }

  // Phase 2: Deduplicate distinct instanceIds sharing the exact same canonical transportUrl
  const byUrl = new Map<string, StremioAddonInstance>();
  for (const addon of byInstanceId.values()) {
    const prev = byUrl.get(addon.transportUrl);
    byUrl.set(addon.transportUrl, prev ? pickNewerAddon(prev, addon) : addon);
  }

  // Record dropped instanceId -> winning instanceId so pinned catalogs stay linked to the surviving addon.
  const instanceRemap = new Map<string, string>();
  for (const addon of byInstanceId.values()) {
    const winner = byUrl.get(addon.transportUrl);
    if (winner && winner.instanceId !== addon.instanceId) {
      instanceRemap.set(addon.instanceId, winner.instanceId);
    }
  }

  // Phase 3: Deterministic order — primary list order first, then secondary-only entries
  const primaryIsA = choosePrimary(a, tsA, b, tsB);
  const primary = primaryIsA ? a : b;
  const secondary = primaryIsA ? b : a;
  const ordered: StremioAddonInstance[] = [];
  const emittedUrls = new Set<string>();

  for (const item of [...primary, ...secondary]) {
    const resolved = byInstanceId.get(item.instanceId);
    const winner = resolved ? byUrl.get(resolved.transportUrl) : byUrl.get(item.transportUrl);
    if (!winner || emittedUrls.has(winner.transportUrl)) continue;
    emittedUrls.add(winner.transportUrl);
    ordered.push({ ...cloneJson(winner), order: ordered.length });
  }
  return { addons: ordered, instanceRemap };
}

function pickNewerAddon(a: StremioAddonInstance, b: StremioAddonInstance): StremioAddonInstance {
  // Ignore volatile `order` field when comparing tie-break content so reordering does not break commutativity.
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  const normA = { ...a, order: 0 };
  const normB = { ...b, order: 0 };
  return stableStringify(normA) >= stableStringify(normB) ? a : b;
}

function mergePinnedCatalogs(
  a: readonly PinnedStremioCatalog[],
  tsA: number,
  b: readonly PinnedStremioCatalog[],
  tsB: number,
  instanceRemap: ReadonlyMap<string, string>,
): PinnedStremioCatalog[] {
  const remapEntry = (entry: PinnedStremioCatalog): PinnedStremioCatalog => {
    const mappedId = instanceRemap.get(entry.instanceId);
    if (!mappedId || mappedId === entry.instanceId) return entry;
    return {
      ...entry,
      instanceId: mappedId,
      key: `${mappedId}|${entry.type}|${entry.catalogId}`,
    };
  };

  const remappedA = a.map(remapEntry);
  const remappedB = b.map(remapEntry);

  const mapA = new Map<string, PinnedStremioCatalog>();
  for (const entry of remappedA) {
    const prev = mapA.get(entry.key);
    mapA.set(entry.key, prev ? pickNewer(prev, tsA, entry, tsA) : entry);
  }
  const mapB = new Map<string, PinnedStremioCatalog>();
  for (const entry of remappedB) {
    const prev = mapB.get(entry.key);
    mapB.set(entry.key, prev ? pickNewer(prev, tsB, entry, tsB) : entry);
  }

  const mergedByKey = new Map<string, PinnedStremioCatalog>();
  for (const key of new Set([...mapA.keys(), ...mapB.keys()])) {
    const itemA = mapA.get(key);
    const itemB = mapB.get(key);
    if (itemA && itemB) {
      mergedByKey.set(key, pickNewer({ ...itemA, order: 0 }, tsA, { ...itemB, order: 0 }, tsB));
    } else {
      mergedByKey.set(key, (itemA ?? itemB)!);
    }
  }

  const primaryIsA = choosePrimary(remappedA, tsA, remappedB, tsB);
  const primary = primaryIsA ? remappedA : remappedB;
  const secondary = primaryIsA ? remappedB : remappedA;
  const ordered: PinnedStremioCatalog[] = [];
  const emitted = new Set<string>();

  for (const item of [...primary, ...secondary]) {
    if (emitted.has(item.key)) continue;
    emitted.add(item.key);
    const resolved = mergedByKey.get(item.key);
    if (resolved) ordered.push({ ...cloneJson(resolved), order: ordered.length });
  }
  return ordered;
}

function normalizeLibraryRoot(r: LibraryRoot): LibraryRoot {
  return {
    instance: r.instance,
    path: r.path,
    name: r.name,
    within: typeof r.within === "string" ? r.within : null,
    scrape: r.scrape !== false,
  };
}

function mergeLibrary(
  a: Record<string, unknown> | undefined,
  tsA: number,
  b: Record<string, unknown> | undefined,
  tsB: number,
): { roots: LibraryRoot[]; scannedAt: null } {
  const rootsA = (asArray<LibraryRoot>(a?.roots) ?? []).map(normalizeLibraryRoot);
  const rootsB = (asArray<LibraryRoot>(b?.roots) ?? []).map(normalizeLibraryRoot);
  const rootKey = (r: LibraryRoot) => `${r.instance}|${r.path}`;

  const mapA = new Map(rootsA.map((r) => [rootKey(r), r]));
  const mapB = new Map(rootsB.map((r) => [rootKey(r), r]));
  const mergedByKey = new Map<string, LibraryRoot>();

  for (const key of new Set([...mapA.keys(), ...mapB.keys()])) {
    const rA = mapA.get(key);
    const rB = mapB.get(key);
    if (rA && rB) mergedByKey.set(key, pickNewer(rA, tsA, rB, tsB));
    else mergedByKey.set(key, (rA ?? rB)!);
  }

  const primaryIsA = choosePrimary(rootsA, tsA, rootsB, tsB);
  const primary = primaryIsA ? rootsA : rootsB;
  const secondary = primaryIsA ? rootsB : rootsA;
  const roots: LibraryRoot[] = [];
  const emitted = new Set<string>();

  for (const item of [...primary, ...secondary]) {
    const key = rootKey(item);
    if (emitted.has(key)) continue;
    emitted.add(key);
    const resolved = mergedByKey.get(key);
    if (resolved) roots.push(cloneJson(resolved));
  }

  return { roots, scannedAt: null };
}

function normalizeCatalogConfig(raw: unknown): CatalogConfig {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return { primary: trimmed.length > 0 ? trimmed : null, pinned: [] };
  }
  const obj = asPlainObject(raw);
  const primary = typeof obj?.primary === "string" && obj.primary.trim().length > 0 ? obj.primary.trim() : null;
  const pinned: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(obj?.pinned)) {
    for (const item of obj.pinned) {
      if (typeof item !== "string") continue;
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      pinned.push(id);
    }
  }
  return { primary, pinned };
}

/** Deterministically merges `ntv.catalog.v1`: `primary` by newest timestamp and `pinned[]` union preserving newer order. */
export function mergeCatalogConfig(rawA: unknown, tsA: number, rawB: unknown, tsB: number): CatalogConfig {
  if (rawA === undefined) return normalizeCatalogConfig(rawB);
  if (rawB === undefined) return normalizeCatalogConfig(rawA);
  const a = normalizeCatalogConfig(rawA);
  const b = normalizeCatalogConfig(rawB);
  const primary = pickNewer(a.primary, tsA, b.primary, tsB);
  const primaryIsA = choosePrimary(a.pinned, tsA, b.pinned, tsB);
  const first = primaryIsA ? a.pinned : b.pinned;
  const second = primaryIsA ? b.pinned : a.pinned;
  const pinned: string[] = [];
  const seen = new Set<string>();
  for (const id of [...first, ...second]) {
    if (seen.has(id)) continue;
    seen.add(id);
    pinned.push(id);
  }
  return { primary, pinned };
}

function mergeRecordByKey<T>(
  a: Record<string, T>,
  tsA: number,
  b: Record<string, T>,
  tsB: number,
): Record<string, T> {
  const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).sort(compareCodeUnits);
  const out: Record<string, T> = {};
  for (const key of keys) {
    const hasA = Object.prototype.hasOwnProperty.call(a, key);
    const hasB = Object.prototype.hasOwnProperty.call(b, key);
    if (hasA && hasB) {
      out[key] = cloneJson(pickNewer(a[key], tsA, b[key], tsB));
    } else if (hasA) {
      out[key] = cloneJson(a[key]);
    } else if (hasB) {
      out[key] = cloneJson(b[key]);
    }
  }
  return out;
}

// ---------------------------------------------------------------- Pure determinism primitives

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Deterministic total-order join over `(timestamp, canonicalJson)`. */
function pickNewer<T>(a: T, tsA: number, b: T, tsB: number): T {
  if (tsA !== tsB) return tsA > tsB ? a : b;
  return stableStringify(a) >= stableStringify(b) ? a : b;
}

/** Deterministically selects which list defines primary order (commutative even when `tsA === tsB`). */
function choosePrimary<T>(a: T, tsA: number, b: T, tsB: number): boolean {
  if (tsA !== tsB) return tsA > tsB;
  return stableStringify(a) >= stableStringify(b);
}

/** Canonical JSON serialization with sorted object keys for order-independent tie-breaking. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort(compareCodeUnits);
  const parts: string[] = [];
  for (const key of keys) {
    if (record[key] === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${stableStringify(record[key])}`);
  }
  return `{${parts.join(",")}}`;
}

function sortStringRecord(rec: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(rec).sort(compareCodeUnits)) {
    out[key] = rec[key];
  }
  return out;
}

function asArray<T>(value: unknown): readonly T[] | undefined {
  return Array.isArray(value) ? (value as readonly T[]) : undefined;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
