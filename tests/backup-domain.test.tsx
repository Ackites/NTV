// Comprehensive unit tests for Batch 1 Wave 1D backup & sync domain:
// reactive store registry, secret stripping, manual match sync, 90-day favorite tombstones,
// deterministic/commutative/idempotent merge, WebDAV sync settings + 5-min throttle, and strict envelope validation.
import { effect, Storage } from "nsh";
import { expect, test } from "nsh/test";
import { Plugins, Stremio, type StremioManifest, type StremioManifestResult } from "ntv-native";
import {
  ALWAYS_SYNCED_KEYS,
  applyBackupPayload,
  BACKUP_FORMAT,
  BACKUP_VERSION,
  BackupParseError,
  type BackupPayload,
  createBackupPayload,
  DEVICE_LOCAL_KEYS,
  MAX_BACKUP_JSON_BYTES,
  parseBackupPayload,
  SECRET_BEARING_KEYS,
  serializeBackupPayload,
  stripBackupSecrets,
  SYNCABLE_STORE_KEYS,
} from "../lib/backup-envelope";
import { mergeBackupPayloads, mergeCatalogConfig } from "../lib/backup-merge";
import { buildDirectTorrentRoute, clearDirectTorrentRegistry } from "../lib/direct-torrent";
import { DIRECT_CATALOG, directMagnetId, directPageId, directTorrentId, directUrlId, parseDirectItemId, sourceCatalogKey } from "../lib/non-catalog";
import { bindingOf, removeBinding, setBinding } from "../store/bindings";
import {
  forgetCatalog,
  isPinnedCatalog,
  pinnedCatalogIds,
  pinnedCatalogs,
  primaryCatalog,
  reorderPinnedCatalogs,
  secondaryCatalogs,
  setPrimaryCatalog,
  togglePinnedCatalog,
} from "../store/catalog";
import {
  addFavoriteBack,
  allFavorites,
  clearFavorites,
  clearFavoriteTombstones,
  exportFavoriteTombstones,
  FAVORITE_TOMBSTONE_TTL_MS,
  favoriteTombstones,
  isFavorite,
  pruneFavoriteTombstones,
  removeFavorite,
  restoreFavoriteTombstones,
  toggleFavorite,
} from "../store/favorites";
import { allHistory, clearHistory, type HistoryEntry, recordHistory } from "../store/history";
import { allIndexes, removeIndex, saveIndex } from "../store/indexes";
import { addInstance, allInstances, removeInstance } from "../store/instances";
import { languageChoice, setLanguageChoice } from "../store/language";
import { addRoot, lastScanAt, libraryRoots, markScanned, removeRoot, setLibraryRootScrape } from "../store/library";
import {
  exportManualMatches,
  libraryEntries,
  type LibraryEntry,
  type ManualMatch,
  manualMatchesUpdatedAt,
  manualMatchKey,
  peekScrape,
  recordScrape,
  restoreManualMatches,
  updateLibraryEntries,
} from "../store/library-index";
import {
  clearPersistedUpdatedAt,
  hasPersistedKey,
  PERSIST_META_KEY,
  restorePersistedMap,
  setPersistedUpdatedAt,
  snapshotPersistedKeys,
  snapshotPersistedUpdatedAt,
} from "../store/persist";
import { playbackRate, setPlaybackRate, setSkip, skipOf } from "../store/player-prefs";
import { pluginById } from "../store/plugins";
import { activeTheme, appearancePrefs } from "../store/theme";
import { removeSettings, setSetting, settingsOf } from "../store/settings";
import type { MediaSnapshot } from "../store/snapshot";
import {
  clearStremioAddons,
  installStremioAddon,
  stremioAddons,
  type StremioAddonInstance,
} from "../store/stremio";
import { clearPinnedStremioCatalogs, pinnedStremioCatalogs, syncPinnedCatalogsForAddon } from "../store/stremio-catalogs";
import { addSubscription, allSubscriptions, removeSubscription } from "../store/subscriptions";
import { uninstall } from "../store/uninstall";
import {
  AUTO_SYNC_INTERVAL_MS,
  canAutoSync,
  clearSyncError,
  DEFAULT_ENCRYPTED_SYNC_PATH,
  DEFAULT_SYNC_CONFIG,
  DEFAULT_SYNC_PATH,
  effectiveSyncPath,
  isSyncBusy,
  recordSyncError,
  recordSyncSuccess,
  resetSyncConfig,
  setSyncStatus,
  syncConfig,
  syncStatus,
  updateSyncConfig,
} from "../store/sync";
import { resetTorrentSettings, torrentSettings, updateTorrentSettings } from "../store/torrent";
import { clearImdbCache, getCachedImdbId, setCachedImdbId } from "../store/imdb-cache";
import { setTvModePref, TV_MODE_STORAGE_KEY } from "../store/tv-mode";

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const snap = (id: string, title = id, season?: number): MediaSnapshot => ({
  catalog: "douban",
  id,
  title,
  poster: null,
  backdrop: null,
  year: "2024",
  rating: 8.8,
  ...(season !== undefined ? { season } : {}),
});

const makeManual = (id: string, title: string, season: number | null = null): ManualMatch => ({
  catalog: "douban",
  media: {
    id,
    kind: "movie",
    title,
    originalTitle: null,
    year: "2024",
    rating: 8.5,
    poster: null,
    backdrop: null,
  },
  season,
});

function makeStremioManifest(overrides: Partial<StremioManifest> = {}): StremioManifest {
  return {
    id: "com.example.addon",
    version: "1.0.0",
    name: "Example Addon",
    description: null,
    logo: null,
    background: null,
    types: ["movie", "series"],
    resources: [{ name: "stream", types: ["movie", "series"], idPrefixes: ["tt"] }],
    catalogs: [{ type: "movie", id: "top", name: "Top Movies", extra: [] }],
    addonCatalogs: [],
    idPrefixes: ["tt"],
    behaviorHints: { adult: false, p2p: false, configurable: false, configurationRequired: false },
    config: [],
    ...overrides,
  };
}

function makeManifestResult(
  transportUrl: string,
  manifestOverrides: Partial<StremioManifest> = {},
  configureUrl: string | null = null,
): StremioManifestResult {
  return {
    transportUrl,
    canonicalUrl: transportUrl,
    redactedUrl: Stremio.redactUrl(transportUrl),
    configureUrl,
    manifest: makeStremioManifest(manifestOverrides),
  };
}

function makeThirdPartyPlugin(id: string, version: number, extraMeta: string[] = []): string {
  return [
    "// ==NTVPlugin==",
    `// @id ${id}`,
    `// @name Plugin ${id}`,
    `// @version ${version}`,
    "// @api 2",
    "// @provides source",
    ...extraMeta,
    "// ==/NTVPlugin==",
    "export const source = { search() { return { items: [], hasMore: false }; }, detail() { return null; } };",
  ].join("\n");
}

function resetAllSyncableState() {
  clearHistory();
  clearFavorites();
  clearFavoriteTombstones();
  setPlaybackRate(1);
  setLanguageChoice("system");
  resetTorrentSettings();
  clearStremioAddons();
  clearPinnedStremioCatalogs();
  for (const inst of allInstances()) removeInstance(inst.id);
  for (const idx of allIndexes()) removeIndex(idx.url);
  for (const sub of allSubscriptions()) {
    try {
      removeSubscription(Plugins.manifest(sub.source, "en").id);
    } catch {
      // ignore
    }
  }
  for (const root of libraryRoots()) removeRoot(root);
  updateLibraryEntries(() => []);
  restoreManualMatches({}, "replace", 0);
  removeSettings("tmdb");
  removeSettings("quark-test");
  removeSettings("orphan-plugin");
  restorePersistedMap({
    "ntv.bindings.v2": {},
    "ntv.player.v1": {
      rate: 1,
      resizeMode: "fit",
      decoderMode: "auto",
      quality: "auto",
      subtitleSize: "normal",
      subtitleBox: false,
      skips: {},
    },
    "ntv.catalog.v1": { primary: null, pinned: [] },
    "ntv.resolvers.v1": { order: [], disabled: [] },
    "ntv.theme.v1": { plugin: null },
    "ntv.appearance.v1": { glass: "clear", accent: "blue" },
    "ntv.library.v1": { roots: [], scannedAt: null },
  });
  clearPersistedUpdatedAt();
  resetSyncConfig();
  clearImdbCache();
  setTvModePref("auto");
}

// ---------------------------------------------------------------- 1. Reactive persist.ts registry

test("store/persist: snapshotPersistedKeys clones state & restorePersistedMap validates and commits in one batch()", async () => {
  resetAllSyncableState();
  try {
    // All 17 syncable keys are registered automatically once backup-envelope is imported.
    expect(ALWAYS_SYNCED_KEYS.length).toBe(14);
    expect(SECRET_BEARING_KEYS.length).toBe(3);
    expect(SYNCABLE_STORE_KEYS.length).toBe(17);
    for (const key of SYNCABLE_STORE_KEYS) {
      expect(hasPersistedKey(key)).toBe(true);
    }

    // Snapshot returns isolated deep copies (mutating snapshot does not mutate live store).
    setBinding({ catalog: "douban", id: "m1" }, { instance: "i1", itemId: "1", title: "Film 1" });
    const shot = snapshotPersistedKeys(["ntv.bindings.v2"]);
    (shot["ntv.bindings.v2"] as Record<string, { title: string }>)["douban|m1"].title = "Mutated";
    expect(bindingOf({ catalog: "douban", id: "m1" })?.title).toBe("Film 1");

    // Effect observing multiple stores should fire ONLY ONCE during multi-store restorePersistedMap.
    let runs = 0;
    effect(() => {
      allHistory();
      allFavorites();
      languageChoice();
      playbackRate();
      bindingOf({ catalog: "douban", id: "m2" });
      runs += 1;
    });
    const runsBefore = runs;

    const historyItem: HistoryEntry = {
      media: snap("movie/42", "Batched Movie"),
      instance: "inst-a",
      itemId: "42",
      lineName: "HD",
      episodeIndex: 0,
      episodeName: "EP1",
      position: 120,
      duration: 3600,
      updatedAt: 5000,
    };

    const result = restorePersistedMap({
      "ntv.history.v3": [historyItem],
      "ntv.favorites.v3": [{ media: snap("movie/99", "Fav Movie"), addedAt: 6000 }],
      "ntv.language.v1": "en",
      "ntv.player.v1": {
        rate: 1.5,
        resizeMode: "fill",
        decoderMode: "software",
        quality: "highest",
        subtitleSize: "large",
        subtitleBox: true,
        skips: { "douban|movie/42": { intro: 90, outro: 60 } },
      },
      "ntv.bindings.v2": {
        "douban|m2": { instance: "inst-b", itemId: "2", title: "Film 2" },
      },
      // Invalid value for registered key -> skipped without breaking valid restores
      "ntv.plugin-indexes.v1": "not-an-array",
      // Unregistered key -> skipped cleanly
      "ntv.nonexistent.v9": { hello: "world" },
    });

    expect(runs).toBe(runsBefore + 1);
    expect(result.restored.sort()).toEqual([
      "ntv.bindings.v2",
      "ntv.favorites.v3",
      "ntv.history.v3",
      "ntv.language.v1",
      "ntv.player.v1",
    ]);
    expect(result.skipped.sort()).toEqual(["ntv.nonexistent.v9", "ntv.plugin-indexes.v1"]);
    expect(allHistory()[0]?.media.title).toBe("Batched Movie");
    expect(allFavorites()[0]?.media.title).toBe("Fav Movie");
    expect(languageChoice()).toBe("en");
    expect(playbackRate()).toBe(1.5);
    expect(skipOf({ catalog: "douban", id: "movie/42" })).toEqual({ intro: 90, outro: 60 });
    expect(bindingOf({ catalog: "douban", id: "m2" })?.title).toBe("Film 2");

    await flushMicrotasks();
    expect(JSON.parse((await Storage.getItem("ntv.language.v1")) ?? "null")).toBe("en");
  } finally {
    resetAllSyncableState();
  }
});

// ---------------------------------------------------------------- 2. Secret stripping & device-local exclusion

test("lib/backup-envelope: secret stripping scrubs WebDAV/SMB/TMDB/Quark/Debrid secrets while preserving public Stremio addons & excluding device-local keys", async () => {
  resetAllSyncableState();
  try {
    // Seed device-local stores that must NEVER appear in backups.
    setCachedImdbId("douban:1292052", "tt0111161", Date.now());
    setTvModePref("on");
    expect(DEVICE_LOCAL_KEYS).toContain(TV_MODE_STORAGE_KEY);
    updateSyncConfig({
      enabled: true,
      url: "https://dav.private.example/sync",
      username: "sync-user",
      password: "WEBDAV_SYNC_MASTER_PASSWORD",
    });

    // Seed built-in WebDAV & SMB instances with secret passwords.
    addInstance("webdav", "Home NAS", {
      url: "https://nas.example/dav/",
      username: "alice",
      password: "SUPER_SECRET_WEBDAV_PASS",
      connections: "4",
    });
    addInstance("smb", "Living Room SMB", {
      url: "smb://192.168.1.20/Movies",
      username: "bob",
      password: "SUPER_SECRET_SMB_PASS",
    });

    // Seed TMDB built-in secret setting.
    const tmdb = pluginById("tmdb");
    expect(tmdb).toBeDefined();
    setSetting(tmdb!, "TMDB_TOKEN", "TMDB_BEARER_SECRET_XYZ");

    // Seed third-party Quark-style plugin with both secret and non-secret settings.
    const quarkSource = makeThirdPartyPlugin("quark-test", 1, [
      "// @setting COOKIE secret Quark Cookie",
      "// @setting QUALITY select Quality",
      "// @option QUALITY 4k 4K",
      "// @option QUALITY 1080p 1080p",
    ]);
    addSubscription({ url: "https://ext.example/quark.js", source: quarkSource, manifest: Plugins.manifest(quarkSource, "en") });
    const quark = pluginById("quark-test");
    expect(quark).toBeDefined();
    setSetting(quark!, "COOKIE", "QUARK_SECRET_COOKIE_ABC");
    setSetting(quark!, "QUALITY", "4k");

    // Seed orphaned instance & settings for an uninstalled plugin (must fail closed!).
    restorePersistedMap({
      "ntv.instances.v1": [
        ...allInstances(),
        { id: "orphan-1", plugin: "orphan-plugin", name: "Orphan", config: { apiKey: "ORPHAN_INST_SECRET" }, enabled: true },
      ],
      "ntv.plugin-settings.v1": {
        tmdb: { TMDB_TOKEN: "TMDB_BEARER_SECRET_XYZ" },
        "quark-test": { COOKIE: "QUARK_SECRET_COOKIE_ABC", QUALITY: "4k" },
        "orphan-plugin": { TOKEN: "ORPHAN_SETTING_SECRET" },
      },
    });

    // Seed Stremio addons: public Cinemeta + OpenSubtitles v3 + secret Torrentio RD + query-token addon.
    const cinemetaUrl = "https://v3-cinemeta.strem.io/manifest.json";
    const openSubUrl = "https://opensubtitles-v3.strem.io/manifest.json";
    const rdUrl = "https://torrentio.strem.fun/realdebrid=SECRET_DEBRID_KEY_999/manifest.json";
    const querySecretUrl = "https://custom.addon.example/manifest.json?apiKey=QUERY_SECRET_777";

    await installStremioAddon(cinemetaUrl, {
      manifestResult: makeManifestResult(cinemetaUrl, { id: "com.linvo.cinemeta", name: "Cinemeta" }),
    });
    await installStremioAddon(rdUrl, {
      manifestResult: makeManifestResult(
        rdUrl,
        { id: "com.stremio.torrentio.addon", name: "Torrentio RD" },
        "https://torrentio.strem.fun/realdebrid=SECRET_DEBRID_KEY_999/configure",
      ),
    });
    await installStremioAddon(openSubUrl, {
      manifestResult: makeManifestResult(openSubUrl, { id: "org.stremio.opensubtitlesv3", name: "OpenSubtitles v3" }),
    });
    await installStremioAddon(querySecretUrl, {
      manifestResult: makeManifestResult(querySecretUrl, { id: "com.example.query", name: "Query Secret" }),
    });

    // Seed library root + scannedAt (must be reset to null on export).
    addRoot({ instance: allInstances()[0].id, path: "/Movies", name: "Movies" });
    markScanned(1_700_000_000_000);
    expect(lastScanAt()).toBe(1_700_000_000_000);

    // Export WITHOUT credentials (default).
    const stripped = createBackupPayload({ includeCredentials: false, now: 1_750_000_000_000 });
    expect(stripped.format).toBe(BACKUP_FORMAT);
    expect(stripped.version).toBe(BACKUP_VERSION);
    expect(stripped.encrypted).toBe(false);
    expect(stripped.includeCredentials).toBe(false);
    expect(stripped.exportedAt).toBe(1_750_000_000_000);

    // Zero device-local keys present (including persist-meta).
    for (const localKey of [...DEVICE_LOCAL_KEYS, PERSIST_META_KEY]) {
      expect(Object.prototype.hasOwnProperty.call(stripped.stores, localKey)).toBe(false);
    }

    // Library scannedAt reset to null.
    const exportedLib = stripped.stores["ntv.library.v1"] as { roots: unknown[]; scannedAt: number | null };
    expect(exportedLib.roots.length).toBe(1);
    expect(exportedLib.scannedAt).toBeNull();

    // Serialized JSON must contain ZERO secret values!
    const strippedJson = serializeBackupPayload(stripped);
    for (const secret of [
      "WEBDAV_SYNC_MASTER_PASSWORD",
      "SUPER_SECRET_WEBDAV_PASS",
      "SUPER_SECRET_SMB_PASS",
      "TMDB_BEARER_SECRET_XYZ",
      "QUARK_SECRET_COOKIE_ABC",
      "ORPHAN_INST_SECRET",
      "ORPHAN_SETTING_SECRET",
      "SECRET_DEBRID_KEY_999",
      "QUERY_SECRET_777",
    ]) {
      expect(strippedJson).not.toContain(secret);
    }

    // Non-secret fields & public Stremio addons ARE preserved cleanly!
    const strippedInstances = stripped.stores["ntv.instances.v1"] as { plugin: string; config: Record<string, string> }[];
    const webdavInst = strippedInstances.find((i) => i.plugin === "webdav");
    expect(webdavInst?.config).toEqual({ url: "https://nas.example/dav/", username: "alice", connections: "4" });
    const smbInst = strippedInstances.find((i) => i.plugin === "smb");
    expect(smbInst?.config).toEqual({ url: "smb://192.168.1.20/Movies", username: "bob" });
    const orphanInst = strippedInstances.find((i) => i.plugin === "orphan-plugin");
    expect(orphanInst?.config).toEqual({});

    const strippedSettings = stripped.stores["ntv.plugin-settings.v1"] as Record<string, Record<string, string>>;
    expect(strippedSettings.tmdb).toBeUndefined();
    expect(strippedSettings["orphan-plugin"]).toBeUndefined();
    expect(strippedSettings["quark-test"]).toEqual({ QUALITY: "4k" });

    const strippedAddons = stripped.stores["ntv.stremio-addons.v1"] as StremioAddonInstance[];
    expect(strippedAddons.map((a) => ({ id: a.manifest.id, url: a.transportUrl, order: a.order }))).toEqual([
      { id: "com.linvo.cinemeta", url: cinemetaUrl, order: 0 },
      { id: "org.stremio.opensubtitlesv3", url: openSubUrl, order: 1 },
    ]);

    // Export WITH credentials preserves every secret cleanly.
    const full = createBackupPayload({ includeCredentials: true, now: 1_750_000_000_000 });
    expect(full.includeCredentials).toBe(true);
    const fullJson = serializeBackupPayload(full);
    expect(fullJson).toContain("SUPER_SECRET_WEBDAV_PASS");
    expect(fullJson).toContain("SUPER_SECRET_SMB_PASS");
    expect(fullJson).toContain("TMDB_BEARER_SECRET_XYZ");
    expect(fullJson).toContain("QUARK_SECRET_COOKIE_ABC");
    expect(fullJson).toContain("SECRET_DEBRID_KEY_999");
    expect(fullJson).not.toContain("WEBDAV_SYNC_MASTER_PASSWORD");

    // Standalone stripBackupSecrets does not mutate `full`.
    const reStripped = stripBackupSecrets(full);
    expect(reStripped.includeCredentials).toBe(false);
    expect(serializeBackupPayload(reStripped)).not.toContain("SUPER_SECRET_WEBDAV_PASS");
    expect(serializeBackupPayload(full)).toContain("SUPER_SECRET_WEBDAV_PASS");
  } finally {
    resetAllSyncableState();
  }
});

// ---------------------------------------------------------------- 3. Library manual matches isolation & deferred attachment

test("store/library-index: exportManualMatches & restoreManualMatches sync only manual overrides without touching entries or scrapes", () => {
  resetAllSyncableState();
  try {
    const e1: LibraryEntry = {
      instance: "inst-1",
      itemId: "file-a",
      title: "Unknown Rip",
      aliases: [],
      year: "2024",
      kind: "movie",
      remarks: null,
      poster: null,
      root: "/movies",
      addedAt: 100,
      manual: makeManual("movie/100", "Matched A"),
    };
    const e2: LibraryEntry = {
      instance: "inst-1",
      itemId: "file-b",
      title: "Auto Scraped",
      aliases: [],
      year: "2023",
      kind: "movie",
      remarks: null,
      poster: null,
      root: "/movies",
      addedAt: 200,
      manual: null,
    };

    updateLibraryEntries(() => [e1, e2]);
    recordScrape("douban|auto scraped|2023|movie", {
      catalog: "douban",
      media: makeManual("movie/200", "Auto Scraped").media,
      season: null,
      at: 999,
    });

    // Export includes ONLY manual overrides, not raw entries or scrapes.
    const exported = exportManualMatches();
    expect(Object.keys(exported)).toEqual([manualMatchKey("inst-1", "file-a")]);
    expect(exported["inst-1|file-a"].media.title).toBe("Matched A");

    // Restoring in merge mode onto existing entries + an unscanned entry preserves scrapes & raw entries.
    restoreManualMatches(
      {
        "inst-1|file-b": makeManual("movie/201", "Manual B"),
        "inst-2|unscanned-c": makeManual("movie/300", "Deferred C", 2),
      },
      "merge",
    );

    expect(libraryEntries().length).toBe(2);
    expect(libraryEntries().find((e) => e.itemId === "file-a")?.manual?.media.title).toBe("Matched A");
    expect(libraryEntries().find((e) => e.itemId === "file-b")?.manual?.media.title).toBe("Manual B");
    expect(peekScrape("douban|auto scraped|2023|movie")?.at).toBe(999);

    // Pending override for unscanned entry still exports cleanly.
    expect(exportManualMatches()["inst-2|unscanned-c"]?.season).toBe(2);

    // When a later library scan discovers `inst-2|unscanned-c`, the pending manual match attaches automatically!
    updateLibraryEntries((prev) => [
      ...prev,
      {
        instance: "inst-2",
        itemId: "unscanned-c",
        title: "Folder C",
        aliases: [],
        year: null,
        kind: "tv",
        remarks: null,
        poster: null,
        root: "/tv",
        addedAt: 300,
        manual: null,
      },
    ]);
    const scannedC = libraryEntries().find((e) => e.instance === "inst-2" && e.itemId === "unscanned-c");
    expect(scannedC?.manual?.media.title).toBe("Deferred C");
    expect(scannedC?.manual?.season).toBe(2);
  } finally {
    resetAllSyncableState();
  }
});

// ---------------------------------------------------------------- 4. 90-day favorite deletion tombstones

test("store/favorites + merge: 90-day deletion tombstones prevent resurrection, clear on undo/re-favorite, and prune after 90 days", () => {
  resetAllSyncableState();
  try {
    const movieA = snap("movie/1", "Movie A");
    const movieB = snap("movie/2", "Movie B");

    // Local toggle -> remove -> records tombstone; undo clears tombstone.
    expect(toggleFavorite(movieA)).toBe(true);
    expect(isFavorite(movieA)).toBe(true);
    const savedEntry = allFavorites()[0];
    removeFavorite(movieA);
    expect(isFavorite(movieA)).toBe(false);
    expect(favoriteTombstones()["douban|movie/1"]).toBeGreaterThan(0);

    addFavoriteBack(savedEntry);
    expect(isFavorite(movieA)).toBe(true);
    expect(favoriteTombstones()["douban|movie/1"]).toBeUndefined();

    // Clear all records tombstones for every removed item.
    toggleFavorite(movieB);
    clearFavorites();
    expect(allFavorites().length).toBe(0);
    expect(favoriteTombstones()["douban|movie/1"]).toBeGreaterThan(0);
    expect(favoriteTombstones()["douban|movie/2"]).toBeGreaterThan(0);

    // Re-favoriting clears its tombstone.
    toggleFavorite(movieA);
    expect(favoriteTombstones()["douban|movie/1"]).toBeUndefined();

    // Pure TTL pruning: exactly 90 days kept, 90 days + 1ms dropped.
    const now = 1_800_000_000_000;
    const pruned = pruneFavoriteTombstones(
      {
        "douban|keep-exact": now - FAVORITE_TOMBSTONE_TTL_MS,
        "douban|keep-recent": now - 10_000,
        "douban|expired": now - FAVORITE_TOMBSTONE_TTL_MS - 1,
      },
      now,
    );
    expect(Object.keys(pruned).sort()).toEqual(["douban|keep-exact", "douban|keep-recent"]);

    // Cross-device merge tombstone propagation (no resurrection on either merge direction!).
    const baseTime = 1_800_000_000_000;
    const deviceA: BackupPayload = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      encrypted: false,
      exportedAt: baseTime,
      includeCredentials: false,
      stores: {
        "ntv.favorites.v3": [{ media: snap("movie/re-added", "Re-Added"), addedAt: baseTime - 500 }],
      },
      manualMatches: {},
      favoriteTombstones: {
        // Deleted Movie 1 AFTER Device B favorited it -> MUST suppress Movie 1!
        "douban|movie/1": baseTime - 1_000,
        // Expired tombstone (> 90 days old) -> MUST be pruned!
        "douban|movie/old-tomb": baseTime - FAVORITE_TOMBSTONE_TTL_MS - 5_000,
      },
    };
    const deviceB: BackupPayload = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      encrypted: false,
      exportedAt: baseTime - 2_000,
      includeCredentials: false,
      stores: {
        "ntv.favorites.v3": [
          { media: snap("movie/1", "Deleted On A"), addedAt: baseTime - 5_000 },
          { media: snap("movie/keep", "Keep From B"), addedAt: baseTime - 3_000 },
        ],
      },
      manualMatches: {},
      favoriteTombstones: {
        // Deleted Re-Added BEFORE Device A re-favorited it -> Re-Added survives & stale tombstone clears!
        "douban|movie/re-added": baseTime - 1_500,
      },
    };

    const mergedAB = mergeBackupPayloads(deviceA, deviceB, baseTime);
    const mergedBA = mergeBackupPayloads(deviceB, deviceA, baseTime);
    expect(JSON.stringify(mergedAB)).toBe(JSON.stringify(mergedBA));

    const favIds = (mergedAB.stores["ntv.favorites.v3"] as { media: MediaSnapshot }[]).map((f) => f.media.id);
    expect(favIds).toEqual(["movie/re-added", "movie/keep"]);
    expect(mergedAB.favoriteTombstones).toEqual({ "douban|movie/1": baseTime - 1_000 });

    // Restore tombstones + export verifies pruning on store helpers too.
    restoreFavoriteTombstones(
      {
        "douban|active": baseTime - 100,
        "douban|stale": baseTime - FAVORITE_TOMBSTONE_TTL_MS - 10,
      },
      baseTime,
    );
    expect(exportFavoriteTombstones(baseTime)).toEqual({ "douban|active": baseTime - 100 });
  } finally {
    resetAllSyncableState();
  }
});

// ---------------------------------------------------------------- 5. Deterministic, commutative, idempotent merge + credential-preserving apply

test("lib/backup-merge: deterministic, commutative (including equal timestamps), and idempotent across all 16 stores", () => {
  const t = 1_800_000_000_000;
  const pluginV1 = makeThirdPartyPlugin("ext.alpha", 1);
  const pluginV2 = makeThirdPartyPlugin("ext.alpha", 2);
  const pluginBeta = makeThirdPartyPlugin("ext.beta", 1);

  const cinemetaUrl = "https://v3-cinemeta.strem.io/manifest.json";
  const rdUrl = "https://torrentio.strem.fun/realdebrid=SECRET_LOCAL/manifest.json";
  const openSubUrl = "https://opensubtitles-v3.strem.io/manifest.json";

  const makePayload = (exportedAt: number, variant: "A" | "B"): BackupPayload =>
    variant === "A"
      ? {
          format: BACKUP_FORMAT,
          version: BACKUP_VERSION,
          encrypted: false,
          exportedAt,
          includeCredentials: true,
          stores: {
            "ntv.history.v3": [
              {
                media: snap("tv/10", "Show 10", 2),
                instance: "i1",
                itemId: "s2",
                lineName: "HD",
                episodeIndex: 3,
                episodeName: "EP4",
                position: 500,
                duration: 2400,
                updatedAt: t - 100,
              },
              {
                media: snap("movie/a-only", "Only A"),
                instance: "i1",
                itemId: "a1",
                lineName: "HD",
                episodeIndex: 0,
                episodeName: "Full",
                position: 100,
                duration: 3600,
                updatedAt: t - 500,
              },
            ],
            "ntv.favorites.v3": [{ media: snap("movie/fav-a", "Fav A"), addedAt: t - 200 }],
            "ntv.player.v1": {
              rate: 1.5,
              resizeMode: "fill",
              decoderMode: "auto",
              quality: "highest",
              subtitleSize: "large",
              subtitleBox: true,
              // Forward-compatible Wave 1A preference fields preserved automatically!
              audioLang: "ja",
              subtitleLang: "zh-Hans",
              secondarySubtitleLang: "en",
              audioNightMode: true,
              skips: {
                "douban|tv/10": { intro: 90, outro: 60 },
                "douban|tv/a": { intro: 45, outro: 0 },
              },
            },
            "ntv.bindings.v2": {
              "douban|tv/10|s2": { instance: "i1", itemId: "s2-a", title: "Show 10 A" },
              "douban|movie/a": { instance: "i1", itemId: "a", title: "A" },
            },
            "ntv.plugins.v1": [
              { url: "https://ext.example/alpha.js", source: pluginV2, addedAt: 100, checkedAt: 500, pendingVersion: null },
            ],
            "ntv.plugin-indexes.v1": [{ url: "https://idx.example/main.json", name: "Main A", addedAt: 200 }],
            "ntv.instances.v1": [
              {
                id: "dav-1",
                plugin: "webdav",
                name: "NAS",
                config: { url: "https://nas.example/dav/", username: "alice", password: "LOCAL_DAV_PASSWORD" },
                enabled: true,
              },
              { id: "a-only", plugin: "maccms", name: "Site A", config: { api: "https://a.example/api" }, enabled: true },
            ],
            "ntv.plugin-settings.v1": {
              tmdb: { TMDB_TOKEN: "LOCAL_TMDB_SECRET" },
              "quark-test": { COOKIE: "LOCAL_COOKIE", QUALITY: "1080p" },
            },
            "ntv.stremio-addons.v1": [
              {
                instanceId: "uuid-cin-a",
                transportUrl: cinemetaUrl,
                redactedUrl: cinemetaUrl,
                configureUrl: null,
                manifest: makeStremioManifest({ id: "com.linvo.cinemeta", version: "1.0.0", name: "Cinemeta" }),
                enabled: true,
                order: 0,
                installedAt: 100,
                updatedAt: 100,
              },
              {
                instanceId: "uuid-rd",
                transportUrl: rdUrl,
                redactedUrl: Stremio.redactUrl(rdUrl),
                configureUrl: null,
                manifest: makeStremioManifest({ id: "com.stremio.torrentio", name: "Torrentio RD" }),
                enabled: true,
                order: 1,
                installedAt: 110,
                updatedAt: 110,
              },
            ],
            "ntv.stremio-home.v1": [
              { key: "uuid-cin-a|movie|top", instanceId: "uuid-cin-a", type: "movie", catalogId: "top", title: "Top", enabled: true, order: 0 },
            ],
            "ntv.library.v1": {
              roots: [{ instance: "dav-1", path: "/movies", name: "Movies", within: null }],
              scannedAt: 123456,
            },
            "ntv.catalog.v1": { primary: "tmdb" },
            "ntv.resolvers.v1": { order: ["r1"], disabled: [] },
            "ntv.theme.v1": { plugin: "custom-theme" },
            "ntv.appearance.v1": { glass: "regular", accent: "emerald" },
            "ntv.language.v1": "en",
            "ntv.torrent-settings.v1": {
              mode: "embedded",
              cacheMaxMb: 4096,
              maxUploadKbps: 256,
              dhtEnabled: true,
              utpEnabled: true,
              externalServerUrl: "",
            },
          },
          manualMatches: {
            "dav-1|f1": makeManual("movie/1", "Manual 1 A"),
            "dav-1|fa": makeManual("movie/2", "Manual Only A"),
          },
          favoriteTombstones: {},
        }
      : {
          format: BACKUP_FORMAT,
          version: BACKUP_VERSION,
          encrypted: false,
          exportedAt,
          includeCredentials: false,
          stores: {
            "ntv.history.v3": [
              {
                media: snap("tv/10", "Show 10", 1),
                instance: "i1",
                itemId: "s1",
                lineName: "HD",
                episodeIndex: 1,
                episodeName: "EP2",
                position: 200,
                duration: 2400,
                updatedAt: t - 900,
              },
              {
                media: snap("movie/b-only", "Only B"),
                instance: "i2",
                itemId: "b1",
                lineName: "4K",
                episodeIndex: 0,
                episodeName: "Full",
                position: 300,
                duration: 5400,
                updatedAt: t - 50,
              },
            ],
            "ntv.favorites.v3": [{ media: snap("movie/fav-b", "Fav B"), addedAt: t - 100 }],
            "ntv.player.v1": {
              rate: 1.25,
              resizeMode: "fit",
              decoderMode: "software",
              quality: "auto",
              subtitleSize: "normal",
              subtitleBox: false,
              audioLang: "en",
              subtitleLang: "en",
              secondarySubtitleLang: "off",
              audioNightMode: false,
              skips: {
                "douban|tv/10": { intro: 85, outro: 55 },
                "douban|tv/b": { intro: 0, outro: 120 },
              },
            },
            "ntv.bindings.v2": {
              "douban|tv/10|s2": { instance: "i2", itemId: "s2-b", title: "Show 10 B" },
              "douban|movie/b": { instance: "i2", itemId: "b", title: "B" },
            },
            "ntv.plugins.v1": [
              { url: "https://ext.example/alpha.js", source: pluginV1, addedAt: 120, checkedAt: 999, pendingVersion: null },
              { url: "https://ext.example/beta.js", source: pluginBeta, addedAt: 150, checkedAt: 150, pendingVersion: null },
            ],
            "ntv.plugin-indexes.v1": [
              { url: "https://idx.example/main.json", name: "Main B", addedAt: 150 },
              { url: "https://idx.example/extra.json", name: "Extra", addedAt: 300 },
            ],
            "ntv.instances.v1": [
              {
                id: "dav-1",
                plugin: "webdav",
                name: "NAS Updated",
                // Credential-stripped remote lacks `password`!
                config: { url: "https://nas.example/dav-v2/", username: "alice" },
                enabled: true,
              },
              { id: "b-only", plugin: "maccms", name: "Site B", config: { api: "https://b.example/api" }, enabled: true },
            ],
            "ntv.plugin-settings.v1": {
              // Credential-stripped remote omits TMDB_TOKEN and COOKIE, only updates QUALITY!
              "quark-test": { QUALITY: "4k" },
            },
            "ntv.stremio-addons.v1": [
              {
                // Independent install of Cinemeta with a different instanceId & newer updatedAt -> deduplicated by transportUrl!
                instanceId: "uuid-cin-b",
                transportUrl: cinemetaUrl,
                redactedUrl: cinemetaUrl,
                configureUrl: null,
                manifest: makeStremioManifest({ id: "com.linvo.cinemeta", version: "1.0.5", name: "Cinemeta" }),
                enabled: true,
                order: 0,
                installedAt: 200,
                updatedAt: 500,
              },
              {
                instanceId: "uuid-sub",
                transportUrl: openSubUrl,
                redactedUrl: openSubUrl,
                configureUrl: null,
                manifest: makeStremioManifest({ id: "org.stremio.opensubtitlesv3", name: "OpenSubtitles v3" }),
                enabled: true,
                order: 1,
                installedAt: 210,
                updatedAt: 210,
              },
            ],
            "ntv.stremio-home.v1": [
              { key: "uuid-cin-b|series|top", instanceId: "uuid-cin-b", type: "series", catalogId: "top", title: "Series", enabled: true, order: 0 },
            ],
            "ntv.library.v1": {
              roots: [{ instance: "dav-1", path: "/tv", name: "TV", within: null }],
              scannedAt: 999999,
            },
            "ntv.catalog.v1": { primary: "douban" },
            "ntv.resolvers.v1": { order: ["r2"], disabled: ["r1"] },
            "ntv.theme.v1": { plugin: null },
            "ntv.language.v1": "zh",
            "ntv.torrent-settings.v1": {
              mode: "external",
              cacheMaxMb: 1024,
              maxUploadKbps: 512,
              dhtEnabled: false,
              utpEnabled: false,
              externalServerUrl: "http://127.0.0.1:11470",
            },
          },
          manualMatches: {
            "dav-1|f1": makeManual("movie/1", "Manual 1 B"),
            "dav-1|fb": makeManual("movie/3", "Manual Only B"),
          },
          favoriteTombstones: {},
        };

  // Distinct exportedAt (B is newer than A)
  const aOld = makePayload(t - 1_000, "A");
  const bNew = makePayload(t, "B");
  const mergedAB = mergeBackupPayloads(aOld, bNew, t);
  const mergedBA = mergeBackupPayloads(bNew, aOld, t);

  // Commutativity: merge(A, B) === merge(B, A)
  expect(JSON.stringify(mergedAB)).toBe(JSON.stringify(mergedBA));
  // Idempotency: merge(M, M) === M and merge(M, B) === M
  expect(JSON.stringify(mergeBackupPayloads(mergedAB, mergedAB, t))).toBe(JSON.stringify(mergedAB));
  expect(JSON.stringify(mergeBackupPayloads(mergedAB, bNew, t))).toBe(JSON.stringify(mergedAB));

  // Verify semantic merge rules:
  // 1. History keeps newest updatedAt per showKeyOf (tv/10 from A beats older tv/10 from B; b-only & a-only both kept)
  const mergedHist = mergedAB.stores["ntv.history.v3"] as HistoryEntry[];
  expect(mergedHist.map((h) => h.media.id)).toEqual(["movie/b-only", "tv/10", "movie/a-only"]);
  expect(mergedHist.find((h) => h.media.id === "tv/10")?.media.season).toBe(2);

  // 2. Player prefs: B's newer scalars win (including Wave 1A audioLang), while skips union per-key (A's tv/a + B's tv/b + B's newer tv/10)
  const mergedPlayer = mergedAB.stores["ntv.player.v1"] as Record<string, unknown>;
  expect(mergedPlayer.rate).toBe(1.25);
  expect(mergedPlayer.audioLang).toBe("en");
  expect(mergedPlayer.skips).toEqual({
    "douban|tv/10": { intro: 85, outro: 55 },
    "douban|tv/a": { intro: 45, outro: 0 },
    "douban|tv/b": { intro: 0, outro: 120 },
  });

  // 3. Plugins: v2 of ext.alpha beats v1 regardless of checkedAt, plus ext.beta unioned
  const mergedPlugins = mergedAB.stores["ntv.plugins.v1"] as { source: string }[];
  expect(mergedPlugins.map((p) => `${Plugins.manifest(p.source, "en").id}@${Plugins.manifest(p.source, "en").version}`)).toEqual([
    "ext.alpha@2",
    "ext.beta@1",
  ]);

  // 4. Instances: credential-stripped remote B updates `url` & `name` while PRESERVING A's local `password`!
  const mergedInsts = mergedAB.stores["ntv.instances.v1"] as { id: string; name: string; config: Record<string, string> }[];
  const dav = mergedInsts.find((i) => i.id === "dav-1");
  expect(dav?.name).toBe("NAS Updated");
  expect(dav?.config).toEqual({
    password: "LOCAL_DAV_PASSWORD",
    url: "https://nas.example/dav-v2/",
    username: "alice",
  });
  expect(mergedInsts.map((i) => i.id)).toEqual(["dav-1", "b-only", "a-only"]);

  // 5. Plugin settings: local TMDB_TOKEN & COOKIE survive while QUALITY updates to B's newer "4k"!
  expect(mergedAB.stores["ntv.plugin-settings.v1"]).toEqual({
    "quark-test": { COOKIE: "LOCAL_COOKIE", QUALITY: "4k" },
    tmdb: { TMDB_TOKEN: "LOCAL_TMDB_SECRET" },
  });

  // 6. Stremio addons: Cinemeta deduped by transportUrl (keeping newer v1.0.5), RD preserved, OpenSubtitles unioned!
  const mergedAddons = mergedAB.stores["ntv.stremio-addons.v1"] as StremioAddonInstance[];
  expect(mergedAddons.map((a) => ({ id: a.manifest.id, ver: a.manifest.version, order: a.order }))).toEqual([
    { id: "com.linvo.cinemeta", ver: "1.0.5", order: 0 },
    { id: "org.stremio.opensubtitlesv3", ver: "1.0.0", order: 1 },
    { id: "com.stremio.torrentio", ver: "1.0.0", order: 2 },
  ]);

  // 6b. Pinned Stremio catalogs: `uuid-cin-a|movie|top` MUST remap cleanly to surviving `uuid-cin-b|movie|top` (zero orphans!)
  const mergedPinned = mergedAB.stores["ntv.stremio-home.v1"] as { key: string; instanceId: string; order: number }[];
  expect(mergedPinned.map((c) => ({ key: c.key, instanceId: c.instanceId, order: c.order }))).toEqual([
    { key: "uuid-cin-b|series|top", instanceId: "uuid-cin-b", order: 0 },
    { key: "uuid-cin-b|movie|top", instanceId: "uuid-cin-b", order: 1 },
  ]);

  // 6c. Overlapping pinned catalogs on distinct Cinemeta UUIDs remap & deduplicate to one entry (commutative + idempotent)
  const overlapA: BackupPayload = {
    ...aOld,
    stores: {
      "ntv.stremio-addons.v1": aOld.stores["ntv.stremio-addons.v1"],
      "ntv.stremio-home.v1": [
        { key: "uuid-cin-a|movie|top", instanceId: "uuid-cin-a", type: "movie", catalogId: "top", title: "Top Old", enabled: false, order: 0 },
      ],
    },
  };
  const overlapB: BackupPayload = {
    ...bNew,
    stores: {
      "ntv.stremio-addons.v1": bNew.stores["ntv.stremio-addons.v1"],
      "ntv.stremio-home.v1": [
        { key: "uuid-cin-b|movie|top", instanceId: "uuid-cin-b", type: "movie", catalogId: "top", title: "Top New", enabled: true, order: 0 },
      ],
    },
  };
  const overlapAB = mergeBackupPayloads(overlapA, overlapB, t);
  const overlapBA = mergeBackupPayloads(overlapB, overlapA, t);
  expect(JSON.stringify(overlapAB)).toBe(JSON.stringify(overlapBA));
  expect(JSON.stringify(mergeBackupPayloads(overlapAB, overlapAB, t))).toBe(JSON.stringify(overlapAB));
  expect(overlapAB.stores["ntv.stremio-home.v1"]).toEqual([
    { key: "uuid-cin-b|movie|top", instanceId: "uuid-cin-b", type: "movie", catalogId: "top", title: "Top New", enabled: true, order: 0 },
  ]);

  // 7. Library roots unioned and scannedAt strictly reset to null!
  const mergedLib = mergedAB.stores["ntv.library.v1"] as { roots: { path: string }[]; scannedAt: number | null };
  expect(mergedLib.scannedAt).toBeNull();
  expect(mergedLib.roots.map((r) => r.path)).toEqual(["/tv", "/movies"]);

  // 8. Scalar prefs take newer B (language="zh", theme=null)
  expect(mergedAB.stores["ntv.language.v1"]).toBe("zh");
  expect(mergedAB.stores["ntv.theme.v1"]).toEqual({ plugin: null });

  // 9. Manual matches & bindings merged per-key
  expect(Object.keys(mergedAB.manualMatches).sort()).toEqual(["dav-1|f1", "dav-1|fa", "dav-1|fb"]);
  expect(mergedAB.manualMatches["dav-1|f1"].media.title).toBe("Manual 1 B");

  // 10. Equal `exportedAt` timestamp tie-breaking must ALSO remain 100% commutative and idempotent!
  const aTie = makePayload(t, "A");
  const bTie = makePayload(t, "B");
  const tieAB = mergeBackupPayloads(aTie, bTie, t);
  const tieBA = mergeBackupPayloads(bTie, aTie, t);
  expect(JSON.stringify(tieAB)).toBe(JSON.stringify(tieBA));
  expect(JSON.stringify(mergeBackupPayloads(tieAB, tieAB, t))).toBe(JSON.stringify(tieAB));
});

test("lib/backup-envelope: applyBackupPayload merge adopts past remote prefs on untouched or history-only device while preserving local credentials", async () => {
  resetAllSyncableState();
  try {
    const now = Date.now();
    const pastRemoteTs = now - 10_000;
    const olderLocalTs = now - 60_000;

    // 1. Completely untouched Device A merges a PAST remote payload -> MUST adopt remote scalar prefs & stamp restored timestamps!
    const cinemetaUrl = "https://v3-cinemeta.strem.io/manifest.json";
    const untouchedRemote: BackupPayload = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      encrypted: false,
      exportedAt: pastRemoteTs,
      includeCredentials: false,
      stores: {
        "ntv.language.v1": "en",
        "ntv.theme.v1": { plugin: null },
        "ntv.appearance.v1": { glass: "regular", accent: "emerald" },
        "ntv.player.v1": {
          rate: 1.5,
          resizeMode: "fill",
          decoderMode: "auto",
          quality: "highest",
          subtitleSize: "large",
          subtitleBox: true,
          skips: {},
        },
        "ntv.torrent-settings.v1": {
          mode: "external",
          cacheMaxMb: 4096,
          maxUploadKbps: 256,
          dhtEnabled: false,
          utpEnabled: true,
          externalServerUrl: "http://127.0.0.1:11470",
        },
      },
      manualMatches: {},
      favoriteTombstones: {},
    };

    applyBackupPayload(untouchedRemote, "merge", { now });
    expect(languageChoice()).toBe("en");
    expect(activeTheme()).toBeNull();
    expect(appearancePrefs()).toEqual({ glass: "regular", accent: "emerald" });
    expect(playbackRate()).toBe(1.5);
    expect(torrentSettings().cacheMaxMb).toBe(4096);
    // Restored timestamps match remote's past timestamp (NOT `now`!), so untouched stores stay at 0!
    const afterUntouchedMeta = snapshotPersistedUpdatedAt(["ntv.language.v1", "ntv.appearance.v1", "ntv.bindings.v2"]);
    expect(afterUntouchedMeta["ntv.language.v1"]).toBe(pastRemoteTs);
    expect(afterUntouchedMeta["ntv.appearance.v1"]).toBe(pastRemoteTs);
    expect(afterUntouchedMeta["ntv.bindings.v2"]).toBe(0);

    // 2. Device A with older local credentials + a brand-new history play at `now` (history-only touch)
    //    merges a PAST credential-free remote payload (`exportedAt = now - 10_000`).
    resetAllSyncableState();
    const dav = addInstance("webdav", "NAS", {
      url: "https://nas.example/dav/",
      username: "alice",
      password: "LOCAL_ONLY_SECRET",
    });
    const tmdb = pluginById("tmdb")!;
    setSetting(tmdb, "TMDB_TOKEN", "LOCAL_TMDB_KEY");
    const rdUrl = "https://torrentio.strem.fun/realdebrid=LOCAL_RD_TOKEN/manifest.json";
    await installStremioAddon(rdUrl, {
      manifestResult: makeManifestResult(rdUrl, { id: "com.stremio.torrentio", name: "Torrentio RD" }),
    });
    // Backdate those setup mutations to `olderLocalTs` (before remote's export) to simulate an existing synced device.
    setPersistedUpdatedAt("ntv.instances.v1", olderLocalTs);
    setPersistedUpdatedAt("ntv.plugin-settings.v1", olderLocalTs);
    setPersistedUpdatedAt("ntv.stremio-addons.v1", olderLocalTs);

    // Now Device A ONLY watches a video at `now` (mutating ONLY `ntv.history.v3` at `now`!).
    recordHistory({
      media: snap("movie/local", "Local Film"),
      instance: dav.id,
      itemId: "loc-1",
      lineName: "HD",
      episodeIndex: 0,
      episodeName: "Full",
      position: 50,
      duration: 1000,
    });

    // Remote credential-free backup exported in the PAST (`now - 10_000`) from Device B!
    const remotePayload: BackupPayload = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      encrypted: false,
      exportedAt: pastRemoteTs,
      includeCredentials: false,
      stores: {
        "ntv.history.v3": [
          {
            media: snap("movie/remote", "Remote Film"),
            instance: dav.id,
            itemId: "rem-1",
            lineName: "4K",
            episodeIndex: 0,
            episodeName: "Full",
            position: 200,
            duration: 2000,
            updatedAt: pastRemoteTs,
          },
        ],
        "ntv.instances.v1": [
          { id: dav.id, plugin: "webdav", name: "NAS Renamed", config: { url: "https://nas.example/dav/", username: "alice" }, enabled: true },
        ],
        "ntv.plugin-settings.v1": {},
        "ntv.stremio-addons.v1": [
          {
            instanceId: "cin-remote",
            transportUrl: cinemetaUrl,
            redactedUrl: cinemetaUrl,
            configureUrl: null,
            manifest: makeStremioManifest({ id: "com.linvo.cinemeta", name: "Cinemeta" }),
            enabled: true,
            order: 0,
            installedAt: 100,
            updatedAt: 100,
          },
        ],
        "ntv.language.v1": "en",
        "ntv.appearance.v1": { glass: "regular", accent: "emerald" },
      },
      manualMatches: {
        [`${dav.id}|rem-1`]: makeManual("movie/remote", "Remote Manual"),
      },
      favoriteTombstones: {},
    };

    let notifications = 0;
    effect(() => {
      allHistory();
      allInstances();
      stremioAddons();
      languageChoice();
      notifications += 1;
    });
    const beforeMerge = notifications;

    const mergeRes = applyBackupPayload(remotePayload, "merge", { now });
    expect(mergeRes.mode).toBe("merge");
    // Single atomic reactive batch!
    expect(notifications).toBe(beforeMerge + 1);

    // Local credentials AND new local history survived merge, while PAST remote's newer language, theme, and NAS rename WERE adopted!
    expect(allHistory().map((h) => h.media.id).sort()).toEqual(["movie/local", "movie/remote"]);
    expect(allInstances().find((i) => i.id === dav.id)?.config.password).toBe("LOCAL_ONLY_SECRET");
    expect(allInstances().find((i) => i.id === dav.id)?.name).toBe("NAS Renamed");
    expect(settingsOf(tmdb).TMDB_TOKEN).toBe("LOCAL_TMDB_KEY");
    expect(stremioAddons().map((a) => a.manifest.id).sort()).toEqual(["com.linvo.cinemeta", "com.stremio.torrentio"]);
    expect(languageChoice()).toBe("en");
    expect(appearancePrefs()).toEqual({ glass: "regular", accent: "emerald" });
    expect(exportManualMatches()[`${dav.id}|rem-1`]?.media.title).toBe("Remote Manual");
    expect(manualMatchesUpdatedAt()).toBe(pastRemoteTs);

    // 3. Explicit fresher local change (ntv.language.v1 = "zh" at now - 2_000) beats older remote ("en" at now - 10_000)!
    setLanguageChoice("zh");
    setPersistedUpdatedAt("ntv.language.v1", now - 2_000);
    applyBackupPayload(remotePayload, "merge", { now });
    expect(languageChoice()).toBe("zh");

    // 4. Replace mode overwrites directly in one atomic batch.
    const beforeReplace = notifications;
    const replaceRes = applyBackupPayload(remotePayload, "replace", { now });
    expect(replaceRes.mode).toBe("replace");
    expect(notifications).toBe(beforeReplace + 1);
    expect(allHistory().map((h) => h.media.id)).toEqual(["movie/remote"]);
    expect(allInstances().find((i) => i.id === dav.id)?.config.password).toBeUndefined();
    expect(settingsOf(tmdb).TMDB_TOKEN).toBeUndefined();
    expect(stremioAddons().map((a) => a.manifest.id)).toEqual(["com.linvo.cinemeta"]);
    expect(languageChoice()).toBe("en");
  } finally {
    resetAllSyncableState();
  }
});

// ---------------------------------------------------------------- 6. store/sync.ts & 5-min auto-sync throttle

test("store/sync: defaults, effectiveSyncPath, password preservation, and 5-minute canAutoSync throttle", () => {
  resetSyncConfig();
  try {
    expect(syncConfig()).toEqual(DEFAULT_SYNC_CONFIG);
    expect(syncConfig().autoSync).toBe(false);
    expect(syncConfig().includeCredentials).toBe(false);
    expect(syncStatus()).toBe("idle");
    expect(isSyncBusy()).toBe(false);
    expect(effectiveSyncPath()).toBe(DEFAULT_SYNC_PATH);
    expect(effectiveSyncPath({ path: "  ", encrypted: true })).toBe(DEFAULT_ENCRYPTED_SYNC_PATH);
    expect(effectiveSyncPath({ path: "custom/my.ntvbak", encrypted: false })).toBe("custom/my.ntvbak");

    // Disabled / missing URL / autoSync off -> cannot auto-sync
    const t0 = 1_800_000_000_000;
    expect(canAutoSync(t0)).toBe(false);

    updateSyncConfig({
      enabled: true,
      url: "  https://dav.example.com/ntv/  ",
      username: "  alice  ",
      password: "  spaced pass  ",
      path: "  sync/backup.json  ",
    });
    expect(syncConfig().url).toBe("https://dav.example.com/ntv/");
    expect(syncConfig().username).toBe("alice");
    expect(syncConfig().password).toBe("  spaced pass  ");
    expect(syncConfig().path).toBe("sync/backup.json");
    // autoSync is still false by default -> must NOT auto-sync
    expect(canAutoSync(t0)).toBe(false);

    // Enable autoSync -> allowed immediately when never synced
    updateSyncConfig({ autoSync: true });
    expect(canAutoSync(t0)).toBe(true);

    // Busy runtime status blocks auto-sync
    setSyncStatus("syncing");
    expect(isSyncBusy()).toBe(true);
    expect(canAutoSync(t0)).toBe(false);
    setSyncStatus("idle");
    expect(isSyncBusy()).toBe(false);

    // After success, throttled strictly for 5 minutes (AUTO_SYNC_INTERVAL_MS = 300_000 ms)
    recordSyncSuccess({ syncedAt: t0, etag: '"etag-1"' });
    expect(syncConfig().lastSyncAt).toBe(t0);
    expect(syncConfig().lastEtag).toBe('"etag-1"');
    expect(syncConfig().lastError).toBeNull();
    expect(canAutoSync(t0)).toBe(false);
    expect(canAutoSync(t0 + AUTO_SYNC_INTERVAL_MS - 1)).toBe(false);
    expect(canAutoSync(t0 + AUTO_SYNC_INTERVAL_MS)).toBe(true);

    // Failed attempt also backs off for 5 minutes; updating connection settings clears failure backoff.
    const t1 = t0 + AUTO_SYNC_INTERVAL_MS;
    recordSyncError("HTTP 503", t1);
    expect(syncConfig().lastError).toBe("HTTP 503");
    expect(canAutoSync(t1 + 60_000)).toBe(false);
    expect(canAutoSync(t1 + AUTO_SYNC_INTERVAL_MS)).toBe(true);

    clearSyncError();
    expect(syncConfig().lastError).toBeNull();
    updateSyncConfig({ url: "https://dav2.example.com/ntv/" });
    expect(canAutoSync(t1 + 1_000)).toBe(true);
  } finally {
    resetSyncConfig();
  }
});

// ---------------------------------------------------------------- 7. parseBackupPayload strict schema validation & classifier

test("lib/backup-envelope: parseBackupPayload classifies plain vs encrypted envelopes and rejects malformed inputs", () => {
  resetAllSyncableState();
  try {
    // 1. Valid plain round-trip (also verifies injected device-local keys are ignored safely)
    updateTorrentSettings({ cacheMaxMb: 1024 });
    const exported = createBackupPayload({ includeCredentials: false, now: 1_800_000_000_000 });
    const rawWithDeviceLocal = JSON.stringify({
      ...exported,
      stores: {
        ...exported.stores,
        "ntv.sync.v1": { enabled: true, url: "https://evil.example" },
        "ntv.imdb-bridge.v1": { "douban:1": { imdbId: "tt0000001", at: 1 } },
        "ntv.update.v1": { skippedBuild: 999 },
      },
    });
    const plainParsed = parseBackupPayload(rawWithDeviceLocal);
    expect(plainParsed.kind).toBe("plain");
    if (plainParsed.kind === "plain") {
      expect(plainParsed.payload.exportedAt).toBe(1_800_000_000_000);
      expect((plainParsed.payload.stores["ntv.torrent-settings.v1"] as { cacheMaxMb: number }).cacheMaxMb).toBe(1024);
      expect(Object.prototype.hasOwnProperty.call(plainParsed.payload.stores, "ntv.sync.v1")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(plainParsed.payload.stores, "ntv.imdb-bridge.v1")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(plainParsed.payload.stores, "ntv.update.v1")).toBe(false);
    }

    // 2. Valid encrypted envelope matching ext/ntv-native/src/backup/crypto.rs schema
    const encryptedRaw = JSON.stringify({
      format: "ntv-backup",
      version: 1,
      encrypted: true,
      kdf: "pbkdf2-sha256",
      iterations: 200_000,
      salt: "AAAAAAAAAAAAAAAAAAAAAA==",
      nonce: "BBBBBBBBBBBBBBBB",
      ciphertext: "Q0lQSEVSVEVYVA==",
    });
    const encParsed = parseBackupPayload(encryptedRaw);
    expect(encParsed.kind).toBe("encrypted");
    if (encParsed.kind === "encrypted") {
      expect(encParsed.envelope.iterations).toBe(200_000);
      expect(encParsed.envelope.kdf).toBe("pbkdf2-sha256");
    }

    // 3. Reject malformed inputs with exact BackupParseError codes
    const expectParseCode = (raw: string, expectedCode: string) => {
      let caught: unknown;
      try {
        parseBackupPayload(raw);
      } catch (e) {
        caught = e;
      }
      expect(caught instanceof BackupParseError).toBe(true);
      expect((caught as BackupParseError).code).toBe(expectedCode);
    };

    expectParseCode("", "invalid_json");
    expectParseCode("{broken json", "invalid_json");
    expectParseCode("[]", "invalid_envelope");
    expectParseCode("null", "invalid_envelope");
    expectParseCode(JSON.stringify({ format: "other", version: 1, encrypted: false }), "unsupported_format");
    expectParseCode(JSON.stringify({ format: "ntv-backup", version: 2, encrypted: false }), "unsupported_version");
    expectParseCode(JSON.stringify({ format: "ntv-backup", version: 1, encrypted: "no" }), "invalid_envelope");
    expectParseCode(
      JSON.stringify({
        format: "ntv-backup",
        version: 1,
        encrypted: false,
        exportedAt: -1,
        includeCredentials: false,
        stores: {},
        manualMatches: {},
        favoriteTombstones: {},
      }),
      "invalid_envelope",
    );
    expectParseCode(
      JSON.stringify({
        format: "ntv-backup",
        version: 1,
        encrypted: false,
        exportedAt: 100,
        includeCredentials: false,
        stores: { "ntv.history.v3": "corrupt-not-array" },
        manualMatches: {},
        favoriteTombstones: {},
      }),
      "invalid_stores",
    );
    expectParseCode(
      JSON.stringify({
        format: "ntv-backup",
        version: 1,
        encrypted: false,
        exportedAt: 100,
        includeCredentials: false,
        stores: {},
        manualMatches: [],
        favoriteTombstones: {},
      }),
      "invalid_manual_matches",
    );
    expectParseCode(
      JSON.stringify({
        format: "ntv-backup",
        version: 1,
        encrypted: false,
        exportedAt: 100,
        includeCredentials: false,
        stores: {},
        manualMatches: {},
        favoriteTombstones: "bad",
      }),
      "invalid_favorite_tombstones",
    );
    expectParseCode(
      JSON.stringify({
        format: "ntv-backup",
        version: 1,
        encrypted: true,
        kdf: "scrypt",
        iterations: 200_000,
        salt: "AAAA",
        nonce: "BBBB",
        ciphertext: "CCCC",
      }),
      "invalid_encrypted_envelope",
    );
    expectParseCode(
      JSON.stringify({
        format: "ntv-backup",
        version: 1,
        encrypted: true,
        kdf: "pbkdf2-sha256",
        iterations: 50,
        salt: "AAAA",
        nonce: "BBBB",
        ciphertext: "CCCC",
      }),
      "invalid_encrypted_envelope",
    );
    expectParseCode(
      JSON.stringify({
        format: "ntv-backup",
        version: 1,
        encrypted: true,
        kdf: "pbkdf2-sha256",
        iterations: 200_000,
        salt: "not valid base64!!",
        nonce: "BBBB",
        ciphertext: "CCCC",
      }),
      "invalid_encrypted_envelope",
    );
    expectParseCode(
      JSON.stringify({
        format: "ntv-backup",
        version: 1,
        encrypted: false,
        exportedAt: 100,
        includeCredentials: false,
        stores: {},
        storeUpdatedAt: { "ntv.language.v1": -5 },
        manualMatches: {},
        favoriteTombstones: {},
      }),
      "invalid_envelope",
    );
    expectParseCode(
      JSON.stringify({
        format: "ntv-backup",
        version: 1,
        encrypted: false,
        exportedAt: 100,
        includeCredentials: false,
        stores: {},
        manualMatches: {},
        manualMatchesUpdatedAt: -1,
        favoriteTombstones: {},
      }),
      "invalid_envelope",
    );
    expectParseCode("x".repeat(MAX_BACKUP_JSON_BYTES + 1), "payload_too_large");

    // Verify imdb-cache was untouched during parse
    expect(getCachedImdbId("douban:1", 10)).toBeUndefined();
    expect(torrentSettings().cacheMaxMb).toBe(1024);
  } finally {
    resetAllSyncableState();
  }
});

// ---------------------------------------------------------------- 8. Batch 2: Multi-catalog pinning, uninstall cleanup, direct-torrent alignment, and non-catalog / scrape / pinned backup merge

function makeCatalogPlugin(id: string, name = `Catalog ${id}`, extraMeta: string[] = []): string {
  return [
    "// ==NTVPlugin==",
    `// @id ${id}`,
    `// @name ${name}`,
    "// @version 1",
    "// @api 2",
    "// @provides catalog",
    ...extraMeta,
    "// ==/NTVPlugin==",
    "export const catalog = { home() { return []; }, list() { return { items: [], hasMore: false }; }, search() { return { items: [], hasMore: false }; }, detail() { return null; } };",
  ].join("\n");
}

test("store/catalog + store/uninstall: legacy parsing, multi-catalog pinning, reorder, non-duplication of primary, and uninstall cleanup", () => {
  resetAllSyncableState();
  try {
    const catAlphaSrc = makeCatalogPlugin("cat.alpha", "Alpha Catalog");
    const catBetaSrc = makeCatalogPlugin("cat.beta", "Beta Catalog");
    const catNeedsSetupSrc = makeCatalogPlugin("cat.setup", "Needs Setup", ["// @setting API_KEY secret API Key"]);

    addSubscription({ url: "https://ext.example/alpha.js", source: catAlphaSrc, manifest: Plugins.manifest(catAlphaSrc, "en") });
    addSubscription({ url: "https://ext.example/beta.js", source: catBetaSrc, manifest: Plugins.manifest(catBetaSrc, "en") });
    addSubscription({ url: "https://ext.example/setup.js", source: catNeedsSetupSrc, manifest: Plugins.manifest(catNeedsSetupSrc, "en") });

    // Legacy bare-string format and legacy `{ primary }` format both hydrate cleanly with `pinned: []`.
    restorePersistedMap({ "ntv.catalog.v1": "cat.alpha" });
    expect(primaryCatalog().manifest.id).toBe("cat.alpha");
    expect(pinnedCatalogIds()).toEqual([]);

    restorePersistedMap({ "ntv.catalog.v1": { primary: "cat.beta" } });
    expect(primaryCatalog().manifest.id).toBe("cat.beta");
    expect(pinnedCatalogIds()).toEqual([]);

    // Pinning, toggling, reordering, and filtering out primary & unconfigured plugins.
    expect(togglePinnedCatalog("cat.alpha")).toBe(true);
    expect(togglePinnedCatalog("cat.setup", true)).toBe(true);
    expect(togglePinnedCatalog("douban", true)).toBe(true);
    expect(isPinnedCatalog("cat.alpha")).toBe(true);
    expect(pinnedCatalogIds()).toEqual(["cat.alpha", "cat.setup", "douban"]);

    // `pinnedCatalogs()` excludes unconfigured `cat.setup` and active primary `cat.beta`.
    expect(pinnedCatalogs().map((p) => p.manifest.id)).toEqual(["cat.alpha", "douban"]);
    // `secondaryCatalogs()` includes configured non-primary catalogs only (excludes primary `cat.beta` & unconfigured `cat.setup`).
    const secondaryIds = secondaryCatalogs().map((p) => p.manifest.id);
    expect(secondaryIds).toContain("cat.alpha");
    expect(secondaryIds).toContain("douban");
    expect(secondaryIds).not.toContain("cat.beta");
    expect(secondaryIds).not.toContain("cat.setup");

    // Reordering respects provided order, ignores unknown IDs, and keeps unlisted pinned entries appended.
    reorderPinnedCatalogs(["douban", "nonexistent", "cat.alpha"]);
    expect(pinnedCatalogIds()).toEqual(["douban", "cat.alpha", "cat.setup"]);
    expect(pinnedCatalogs().map((p) => p.manifest.id)).toEqual(["douban", "cat.alpha"]);

    // Switching primary preserves `pinned` and automatically prevents primary from appearing in `pinnedCatalogs()`.
    const alphaPlugin = pluginById("cat.alpha")!;
    setPrimaryCatalog(alphaPlugin);
    expect(primaryCatalog().manifest.id).toBe("cat.alpha");
    expect(pinnedCatalogIds()).toEqual(["douban", "cat.alpha", "cat.setup"]);
    expect(pinnedCatalogs().map((p) => p.manifest.id)).toEqual(["douban"]);

    // Uninstalling `cat.alpha` invokes `forgetCatalog`, resetting primary to default AND removing `cat.alpha` from `pinned`.
    uninstall(alphaPlugin);
    expect(primaryCatalog().manifest.id).not.toBe("cat.alpha");
    expect(isPinnedCatalog("cat.alpha")).toBe(false);
    expect(pinnedCatalogIds()).toEqual(["douban", "cat.setup"]);

    // Direct `forgetCatalog` removes pinned-only plugin too.
    forgetCatalog("cat.setup");
    expect(pinnedCatalogIds()).toEqual(["douban"]);
    expect(togglePinnedCatalog("douban", false)).toBe(false);
    expect(pinnedCatalogIds()).toEqual([]);
  } finally {
    resetAllSyncableState();
  }
});

test("lib/direct-torrent: buildDirectTorrentRoute emits catalog='direct' with self-contained torrent:<hash> ID while preserving instance='torrent'", () => {
  clearDirectTorrentRegistry();
  try {
    const hash = "08ada5a7a6183aae1e09d831df6748d566095a10";
    const route = buildDirectTorrentRoute({
      infoHash: hash.toUpperCase(),
      name: "Direct Pack",
      sources: [],
      files: [{ idx: 0, name: "Movie.mkv", path: "Movie.mkv", size: 1_000_000, isVideo: true }],
      defaultFileIdx: 0,
      isPrivate: false,
    });
    expect(route.media.catalog).toBe(DIRECT_CATALOG);
    expect(route.media.id).toBe(directTorrentId(hash));
    expect(parseDirectItemId(route.media.id)).toEqual({ kind: "torrent", value: hash });
    expect(route.instance).toBe("torrent");
    expect(route.itemId).toBe(hash);
  } finally {
    clearDirectTorrentRegistry();
  }
});

test("lib/backup-envelope + lib/backup-merge: non-catalog history/favorites, LibraryRoot.scrape=false, and ntv.catalog.v1 pinned[] merge commutatively and idempotently", () => {
  resetAllSyncableState();
  try {
    expect(SYNCABLE_STORE_KEYS.length).toBe(17);
    const t = 1_850_000_000_000;
    const srcSnap = (id: string, title: string): MediaSnapshot => ({
      catalog: sourceCatalogKey("nas-1"),
      id,
      title,
      poster: `ntv-cover://entry_${id}`,
      backdrop: null,
      year: "2026",
      rating: null,
    });
    const directSnap = (id: string, title: string): MediaSnapshot => ({
      catalog: DIRECT_CATALOG,
      id,
      title,
      poster: null,
      backdrop: null,
      year: null,
      rating: null,
    });

    // 1. Round-trip local store -> createBackupPayload -> parseBackupPayload -> applyBackupPayload preserves scrape:false, pinned[], and non-catalog items.
    addRoot({ instance: "nas-1", path: "/home-videos", name: "Home Videos" });
    setLibraryRootScrape("nas-1", "/home-videos", false);
    addRoot({ instance: "nas-1", path: "/movies", name: "Movies" });
    togglePinnedCatalog("cat.one", true);
    togglePinnedCatalog("cat.two", true);
    recordHistory({
      media: srcSnap("clip-1", "Family Trip"),
      instance: "nas-1",
      itemId: "clip-1",
      lineName: "Direct",
      episodeIndex: 0,
      episodeName: "Full",
      position: 95,
      duration: 300,
    });
    toggleFavorite(directSnap(directUrlId("https://cdn.example/live.m3u8"), "Live Stream"));
    toggleFavorite(srcSnap("clip-1", "Family Trip"));

    const exported = createBackupPayload({ includeCredentials: false, now: t });
    const parsed = parseBackupPayload(serializeBackupPayload(exported));
    expect(parsed.kind).toBe("plain");
    if (parsed.kind === "plain") {
      const lib = parsed.payload.stores["ntv.library.v1"] as { roots: { path: string; scrape?: boolean }[]; scannedAt: null };
      expect(lib.scannedAt).toBeNull();
      expect(lib.roots.find((r) => r.path === "/home-videos")?.scrape).toBe(false);
      expect(lib.roots.find((r) => r.path === "/movies")?.scrape).toBe(true);
      expect(parsed.payload.stores["ntv.catalog.v1"]).toEqual({ primary: null, pinned: ["cat.one", "cat.two"] });
    }

    // 2. Commutative + idempotent cross-device merge across source:<id>, direct (url/page/magnet/torrent), LibraryRoot.scrape, and ntv.catalog.v1 pinned[].
    const urlItem = directSnap(directUrlId("https://cdn.example/a.mp4"), "Direct Video");
    const pageItem = directSnap(directPageId("https://watch.example/v/1"), "Web Video");
    const magnetItem = directSnap(directMagnetId("magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10"), "Magnet Video");
    const torrentItem = directSnap(directTorrentId("18ada5a7a6183aae1e09d831df6748d566095a11"), "Torrent Pack");

    const deviceA: BackupPayload = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      encrypted: false,
      exportedAt: t - 5_000,
      includeCredentials: false,
      stores: {
        "ntv.history.v3": [
          {
            media: srcSnap("clip-1", "Family Trip"),
            instance: "nas-1",
            itemId: "clip-1",
            lineName: "Direct",
            episodeIndex: 0,
            episodeName: "Full",
            position: 100,
            duration: 600,
            updatedAt: t - 4_000,
          },
          {
            media: urlItem,
            instance: "direct",
            itemId: urlItem.id,
            lineName: "Direct",
            episodeIndex: 0,
            episodeName: "Direct Video",
            position: 40,
            duration: 120,
            updatedAt: t - 1_000,
          },
        ],
        "ntv.favorites.v3": [
          { media: srcSnap("clip-1", "Family Trip"), addedAt: t - 3_000 },
          { media: pageItem, addedAt: t - 2_000 },
          { media: magnetItem, addedAt: t - 6_000 },
        ],
        "ntv.library.v1": {
          roots: [
            { instance: "nas-1", path: "/home-videos", name: "Home Videos", within: null, scrape: true },
            { instance: "nas-1", path: "/a-only", name: "A Only", within: null, scrape: false },
          ],
          scannedAt: null,
        },
        "ntv.catalog.v1": { primary: "douban", pinned: ["cat.a", "cat.shared"] },
      },
      manualMatches: {},
      favoriteTombstones: {},
    };

    const deviceB: BackupPayload = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      encrypted: false,
      exportedAt: t,
      includeCredentials: false,
      stores: {
        "ntv.history.v3": [
          {
            media: srcSnap("clip-1", "Family Trip"),
            instance: "nas-1",
            itemId: "clip-1",
            lineName: "Direct",
            episodeIndex: 0,
            episodeName: "Full",
            position: 250,
            duration: 600,
            updatedAt: t - 500,
          },
          {
            media: torrentItem,
            instance: "torrent",
            itemId: "18ada5a7a6183aae1e09d831df6748d566095a11",
            lineName: "Torrent & P2P",
            episodeIndex: 0,
            episodeName: "Ep01",
            position: 60,
            duration: 1800,
            updatedAt: t - 200,
          },
        ],
        "ntv.favorites.v3": [{ media: torrentItem, addedAt: t - 1_000 }],
        "ntv.library.v1": {
          roots: [
            { instance: "nas-1", path: "/home-videos", name: "Home Videos", within: null, scrape: false },
            { instance: "nas-1", path: "/b-only", name: "B Only", within: null },
          ],
          scannedAt: null,
        },
        "ntv.catalog.v1": { primary: "tmdb", pinned: ["cat.b", "cat.shared"] },
      },
      manualMatches: {},
      favoriteTombstones: {
        // Tombstone for a `direct` magnet favorite suppresses resurrection across devices!
        [`${DIRECT_CATALOG}|${magnetItem.id}`]: t - 1_000,
      },
    };

    const mergedAB = mergeBackupPayloads(deviceA, deviceB, t);
    const mergedBA = mergeBackupPayloads(deviceB, deviceA, t);
    expect(JSON.stringify(mergedAB)).toBe(JSON.stringify(mergedBA));
    expect(JSON.stringify(mergeBackupPayloads(mergedAB, mergedAB, t))).toBe(JSON.stringify(mergedAB));
    expect(JSON.stringify(mergeBackupPayloads(mergedAB, deviceB, t))).toBe(JSON.stringify(mergedAB));

    // History keeps newest progress for `source:nas-1|clip-1` (250s) plus both `direct` URL & torrent items.
    const hist = mergedAB.stores["ntv.history.v3"] as HistoryEntry[];
    expect(hist.map((h) => `${h.media.catalog}|${h.media.id}`)).toEqual([
      `direct|${torrentItem.id}`,
      "source:nas-1|clip-1",
      `direct|${urlItem.id}`,
    ]);
    expect(hist.find((h) => h.media.id === "clip-1")?.position).toBe(250);

    // Favorites merge `source:nas-1`, `direct|page:...`, `direct|torrent:...`, while tombstone suppresses `direct|magnet:...`.
    const favs = mergedAB.stores["ntv.favorites.v3"] as { media: MediaSnapshot }[];
    expect(favs.map((f) => `${f.media.catalog}|${f.media.id}`)).toEqual([
      `direct|${torrentItem.id}`,
      `direct|${pageItem.id}`,
      "source:nas-1|clip-1",
    ]);

    // Library roots preserve `scrape: false` from newer B on `/home-videos`, `scrape: false` on `/a-only`, and default `scrape: true` on `/b-only`.
    const mergedLib = mergedAB.stores["ntv.library.v1"] as { roots: { path: string; scrape: boolean }[]; scannedAt: null };
    expect(mergedLib.roots).toEqual([
      { instance: "nas-1", path: "/home-videos", name: "Home Videos", within: null, scrape: false },
      { instance: "nas-1", path: "/b-only", name: "B Only", within: null, scrape: true },
      { instance: "nas-1", path: "/a-only", name: "A Only", within: null, scrape: false },
    ]);

    // `ntv.catalog.v1` takes newer `primary: "tmdb"` and unions `pinned[]` preserving newer B's order first.
    expect(mergedAB.stores["ntv.catalog.v1"]).toEqual({
      primary: "tmdb",
      pinned: ["cat.b", "cat.shared", "cat.a"],
    });

    // Equal-timestamp tie-breaking for `mergeCatalogConfig` (including legacy string & legacy `{ primary }` inputs) is strictly commutative & idempotent.
    const eqAB = mergeCatalogConfig({ primary: "douban", pinned: ["x", "y"] }, t, { primary: "tmdb", pinned: ["z", "y"] }, t);
    const eqBA = mergeCatalogConfig({ primary: "tmdb", pinned: ["z", "y"] }, t, { primary: "douban", pinned: ["x", "y"] }, t);
    expect(eqAB).toEqual(eqBA);
    expect(mergeCatalogConfig(eqAB, t, eqAB, t)).toEqual(eqAB);
    expect(mergeCatalogConfig("douban", t - 10, { primary: "tmdb", pinned: ["p1"] }, t)).toEqual({
      primary: "tmdb",
      pinned: ["p1"],
    });

    // Applying the merged payload restores all Batch 2 fields live into stores.
    applyBackupPayload(mergedAB, "replace", { now: t });
    expect(pinnedCatalogIds()).toEqual(["cat.b", "cat.shared", "cat.a"]);
    expect(libraryRoots().find((r) => r.path === "/home-videos")?.scrape).toBe(false);
    expect(libraryRoots().find((r) => r.path === "/a-only")?.scrape).toBe(false);
    expect(libraryRoots().find((r) => r.path === "/b-only")?.scrape).toBe(true);
    expect(isFavorite(pageItem)).toBe(true);
    expect(isFavorite(magnetItem)).toBe(false);
  } finally {
    resetAllSyncableState();
  }
});
