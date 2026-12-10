// Comprehensive tests for Wave 2a Stremio & Torrent stores, resource matching,
// IMDb bridge LRU cache, and MatchTarget showIds preservation.
import { effect, Storage } from "nsh";
import { expect, test } from "nsh/test";
import { type MediaDetail, type Season, Stremio, type StremioCatalogSpec, type StremioManifest, type StremioManifestResult } from "ntv-native";
import { type StreamHandle, Torrent } from "ntv-torrent";
import { createMatcher } from "../lib/match/score";
import { matchTargetOf, titleTarget } from "../lib/match/target";
import {
  addonHandlesResource,
  buildStremioVideoId,
  catalogGenres,
  catalogRequiresSearch,
  catalogSupportsSearch,
  formatStremioItemId,
  isStremioCatalog,
  parseStremioItemId,
  STREMIO_CATALOG_PREFIX,
  stremioCatalogKey,
  stremioInstanceFromCatalog,
} from "../lib/stremio-match";
import {
  clearImdbCache,
  getCachedImdbId,
  IMDB_CACHE_MAX_ENTRIES,
  IMDB_NEGATIVE_TTL_MS,
  IMDB_POSITIVE_TTL_MS,
  imdbBridgeKey,
  imdbCacheSize,
  removeCachedImdbId,
  resolveCachedImdbId,
  setCachedImdbId,
} from "../store/imdb-cache";
import {
  addonByInstanceId,
  addonByTransportUrl,
  addonsForResource,
  clearStremioAddons,
  enabledStremioAddons,
  installStremioAddon,
  removeStremioAddon,
  reorderStremioAddons,
  STREMIO_PRESET_ADDONS,
  stremioAddons,
  toggleStremioAddon,
  updateStremioAddon,
} from "../store/stremio";
import {
  availableStremioCatalogs,
  clearPinnedStremioCatalogs,
  enabledPinnedStremioCatalogs,
  pinnedCatalogKey,
  pinnedStremioCatalogs,
  removePinnedCatalogsForAddon,
  reorderPinnedStremioCatalogs,
  syncPinnedCatalogsForAddon,
  togglePinnedStremioCatalog,
} from "../store/stremio-catalogs";
import {
  activeTorrentHandle,
  activeTorrentStats,
  applyTorrentConfig,
  DEFAULT_TORRENT_SETTINGS,
  pauseActiveTorrent,
  resetTorrentSettings,
  resumeActiveTorrent,
  setActiveTorrentHandle,
  stopActiveTorrent,
  torrentSettings,
  toTorrentConfig,
  updateTorrentSettings,
} from "../store/torrent";

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

function makeManifest(overrides: Partial<StremioManifest> = {}): StremioManifest {
  return {
    id: "com.example.addon",
    version: "1.0.0",
    name: "Example Addon",
    description: null,
    logo: null,
    background: null,
    types: ["movie", "series"],
    resources: [
      { name: "catalog", types: [], idPrefixes: null },
      { name: "meta", types: ["movie", "series"], idPrefixes: ["tt"] },
      { name: "stream", types: ["movie", "series"], idPrefixes: ["tt", "kitsu:"] },
    ],
    catalogs: [
      {
        type: "movie",
        id: "top",
        name: "Popular",
        extra: [
          { name: "search", isRequired: false, options: [], optionsLimit: null },
          { name: "genre", isRequired: false, options: ["Action", "Drama"], optionsLimit: 1 },
          { name: "skip", isRequired: false, options: [], optionsLimit: null },
        ],
      },
      {
        type: "movie",
        id: "search-only",
        name: "Search Movies",
        extra: [{ name: "search", isRequired: true, options: [], optionsLimit: null }],
      },
    ],
    addonCatalogs: [],
    idPrefixes: ["tt"],
    behaviorHints: { adult: false, p2p: false, configurable: true, configurationRequired: false },
    config: [],
    ...overrides,
  };
}

function makeManifestResult(
  transportUrl: string,
  manifestOverrides: Partial<StremioManifest> = {},
  configureUrl: string | null = null,
): StremioManifestResult {
  const manifest = makeManifest(manifestOverrides);
  const redactedUrl = Stremio.redactUrl(transportUrl);
  return {
    transportUrl,
    canonicalUrl: transportUrl,
    redactedUrl,
    configureUrl,
    manifest,
  };
}

// ---------------------------------------------------------------- lib/stremio-match.ts

test("stremio-match: catalog keys, item IDs, video IDs, and catalog extra helpers", () => {
  expect(STREMIO_CATALOG_PREFIX).toBe("stremio:");
  expect(stremioCatalogKey("inst-1")).toBe("stremio:inst-1");
  expect(isStremioCatalog("stremio:inst-1")).toBe(true);
  expect(isStremioCatalog("stremio:")).toBe(false);
  expect(isStremioCatalog("douban")).toBe(false);
  expect(stremioInstanceFromCatalog("stremio:inst-1")).toBe("inst-1");
  expect(stremioInstanceFromCatalog("stremio:")).toBeNull();
  expect(stremioInstanceFromCatalog("tmdb")).toBeNull();

  // Split strictly on first "/" while preserving colons and nested slashes.
  expect(formatStremioItemId("anime", "kitsu:123")).toBe("anime/kitsu:123");
  expect(parseStremioItemId("anime/kitsu:123")).toEqual({ type: "anime", id: "kitsu:123" });
  expect(parseStremioItemId("movie/tmdb:550")).toEqual({ type: "movie", id: "tmdb:550" });
  expect(parseStremioItemId("other/ns/sub:42")).toEqual({ type: "other", id: "ns/sub:42" });
  expect(parseStremioItemId("noslash")).toBeNull();
  expect(parseStremioItemId("/leading")).toBeNull();
  expect(parseStremioItemId("trailing/")).toBeNull();

  // Video ID construction & explicit passthrough.
  expect(buildStremioVideoId("tt0111161")).toBe("tt0111161");
  expect(buildStremioVideoId("channel:bbc1", null, null)).toBe("channel:bbc1");
  expect(buildStremioVideoId("tt0903747", 1, 2)).toBe("tt0903747:1:2");
  expect(buildStremioVideoId("tt0903747", 0, 1)).toBe("tt0903747:0:1");
  expect(buildStremioVideoId("tmdb:1399", 2, 5)).toBe("tmdb:1399:2:5");
  expect(buildStremioVideoId("tt0903747:1:2", 1, 2)).toBe("tt0903747:1:2");
  expect(buildStremioVideoId("kitsu:123:5", 1, 5)).toBe("kitsu:123:5");
  expect(buildStremioVideoId("tmdb:1399:2:5", 2, 5)).toBe("tmdb:1399:2:5");
  expect(buildStremioVideoId("tt0903747", -1, 2)).toBe("tt0903747");
  expect(buildStremioVideoId("tt0903747", 1.5, 2)).toBe("tt0903747");

  // Catalog extra helpers.
  const browsable: StremioCatalogSpec = {
    type: "movie",
    id: "top",
    name: "Popular",
    extra: [
      { name: "search", isRequired: false, options: [], optionsLimit: null },
      { name: "genre", isRequired: false, options: ["Sci-Fi", "Thriller"], optionsLimit: 1 },
    ],
  };
  const searchOnly: StremioCatalogSpec = {
    type: "movie",
    id: "search",
    name: "Search",
    extra: [{ name: "search", isRequired: true, options: [], optionsLimit: null }],
  };
  const plain: StremioCatalogSpec = { type: "tv", id: "live", name: "Live", extra: [] };

  expect(catalogRequiresSearch(browsable)).toBe(false);
  expect(catalogSupportsSearch(browsable)).toBe(true);
  const genres = catalogGenres(browsable);
  expect(genres).toEqual(["Sci-Fi", "Thriller"]);
  genres.push("Mutated");
  expect(catalogGenres(browsable)).toEqual(["Sci-Fi", "Thriller"]);

  expect(catalogRequiresSearch(searchOnly)).toBe(true);
  expect(catalogSupportsSearch(searchOnly)).toBe(true);
  expect(catalogGenres(searchOnly)).toEqual([]);

  expect(catalogRequiresSearch(plain)).toBe(false);
  expect(catalogSupportsSearch(plain)).toBe(false);
});

test("stremio-match: addonHandlesResource honors resource/manifest types and idPrefixes precedence", () => {
  const manifest = makeManifest({
    types: ["movie", "series"],
    idPrefixes: ["tt"],
    resources: [
      // Empty spec.types falls back to manifest.types; null spec.idPrefixes falls back to manifest.idPrefixes.
      { name: "meta", types: [], idPrefixes: null },
      // Resource-level types and idPrefixes override manifest-level values.
      { name: "stream", types: ["anime"], idPrefixes: ["kitsu:", "mal:"] },
      // Explicit empty spec.idPrefixes overrides manifest.idPrefixes and matches all IDs.
      { name: "subtitles", types: ["movie"], idPrefixes: [] },
    ],
  });

  // Fallback to manifest.types + manifest.idPrefixes
  expect(addonHandlesResource(manifest, "meta", "movie", "tt0111161")).toBe(true);
  expect(addonHandlesResource(manifest, "meta", "series", "tt0903747:1:1")).toBe(true);
  expect(addonHandlesResource(manifest, "meta", "anime", "tt0111161")).toBe(false);
  expect(addonHandlesResource(manifest, "meta", "movie", "tmdb:550")).toBe(false);
  expect(addonHandlesResource(manifest, "meta", "movie", "")).toBe(false);
  expect(addonHandlesResource(manifest, "meta", "movie")).toBe(true);

  // Resource-level overrides
  expect(addonHandlesResource(manifest, "stream", "anime", "kitsu:123:1")).toBe(true);
  expect(addonHandlesResource(manifest, "stream", "anime", "mal:1535")).toBe(true);
  expect(addonHandlesResource(manifest, "stream", "anime", "tt0111161")).toBe(false);
  expect(addonHandlesResource(manifest, "stream", "movie", "kitsu:123")).toBe(false);

  // Explicit empty spec.idPrefixes matches any ID even though manifest.idPrefixes is ["tt"]
  expect(addonHandlesResource(manifest, "subtitles", "movie", "custom:999")).toBe(true);
  expect(addonHandlesResource(manifest, "subtitles", "series", "tt0903747")).toBe(false);
  expect(addonHandlesResource(manifest, "catalog", "movie", "tt0111161")).toBe(false);

  // No prefixes at either level matches everything
  const openManifest = makeManifest({
    idPrefixes: null,
    resources: [{ name: "stream", types: ["movie"], idPrefixes: null }],
  });
  expect(addonHandlesResource(openManifest, "stream", "movie", "anything:42")).toBe(true);
});

// ---------------------------------------------------------------- store/stremio.ts

test("store/stremio: multi-instance CRUD, secret URL redaction, routing, ordering, and persistence", async () => {
  clearStremioAddons();
  try {
    // Explicit presets exist without auto-installing anything.
    expect(stremioAddons().length).toBe(0);
    expect(STREMIO_PRESET_ADDONS.map((p) => p.url)).toEqual([
      "https://v3-cinemeta.strem.io/manifest.json",
      "https://opensubtitles-v3.strem.io/manifest.json",
    ]);

    let enabledChanges = 0;
    effect(() => {
      enabledStremioAddons();
      enabledChanges += 1;
    });

    // Install two differently-configured instances of the same manifest.id (Torrentio RD + Torrentio AD).
    const rdUrl = "https://torrentio.strem.fun/realdebrid=SECRET_RD_TOKEN_123/manifest.json";
    const adUrl = "https://torrentio.strem.fun/alldebrid=SECRET_AD_TOKEN_456/manifest.json";

    const rd = await installStremioAddon(rdUrl, {
      manifestResult: makeManifestResult(
        rdUrl,
        {
          id: "com.stremio.torrentio.addon",
          name: "Torrentio RD",
          resources: [{ name: "stream", types: ["movie", "series"], idPrefixes: ["tt"] }],
        },
        "https://torrentio.strem.fun/realdebrid=SECRET_RD_TOKEN_123/configure",
      ),
    });

    const ad = await installStremioAddon(adUrl, {
      manifestResult: makeManifestResult(
        adUrl,
        {
          id: "com.stremio.torrentio.addon",
          name: "Torrentio AD",
          resources: [{ name: "stream", types: ["movie", "series"], idPrefixes: ["tt", "kitsu:"] }],
        },
        "https://torrentio.strem.fun/alldebrid=SECRET_AD_TOKEN_456/configure",
      ),
    });

    expect(rd.instanceId).not.toBe(ad.instanceId);
    expect(stremioAddons().length).toBe(2);
    expect(rd.order).toBe(0);
    expect(ad.order).toBe(1);
    expect(rd.redactedUrl).not.toContain("SECRET_RD_TOKEN_123");
    expect(ad.redactedUrl).not.toContain("SECRET_AD_TOKEN_456");
    expect(rd.redactedUrl).toContain("[redacted]");

    // Lookup by instanceId and transportUrl (including stremio:// alias).
    expect(addonByInstanceId(rd.instanceId)?.manifest.name).toBe("Torrentio RD");
    expect(addonByTransportUrl(adUrl)?.instanceId).toBe(ad.instanceId);
    expect(addonByTransportUrl(adUrl.replace("https://", "stremio://"))?.instanceId).toBe(ad.instanceId);

    // Re-installing the exact same canonical transportUrl updates in place instead of duplicating.
    const rdUpdated = await installStremioAddon(rdUrl, {
      manifestResult: makeManifestResult(rdUrl, {
        id: "com.stremio.torrentio.addon",
        version: "1.0.1",
        name: "Torrentio RD",
        resources: [{ name: "stream", types: ["movie", "series"], idPrefixes: ["tt"] }],
      }),
    });
    expect(rdUpdated.instanceId).toBe(rd.instanceId);
    expect(rdUpdated.manifest.version).toBe("1.0.1");
    expect(stremioAddons().length).toBe(2);

    // Resource routing returns enabled addons in priority order.
    expect(addonsForResource("stream", "movie", "tt0111161").map((a) => a.instanceId)).toEqual([rd.instanceId, ad.instanceId]);
    expect(addonsForResource("stream", "series", "kitsu:123:1").map((a) => a.instanceId)).toEqual([ad.instanceId]);

    // Reordering reverses priority order.
    reorderStremioAddons([ad.instanceId, "unknown-id", rd.instanceId]);
    expect(stremioAddons().map((a) => ({ id: a.instanceId, order: a.order }))).toEqual([
      { id: ad.instanceId, order: 0 },
      { id: rd.instanceId, order: 1 },
    ]);
    expect(addonsForResource("stream", "movie", "tt0111161").map((a) => a.instanceId)).toEqual([ad.instanceId, rd.instanceId]);

    // Disabling excludes from enabledStremioAddons & addonsForResource.
    const prevChanges = enabledChanges;
    expect(toggleStremioAddon(ad.instanceId, false)).toBe(false);
    expect(enabledChanges).toBeGreaterThan(prevChanges);
    expect(addonsForResource("stream", "movie", "tt0111161").map((a) => a.instanceId)).toEqual([rd.instanceId]);
    expect(toggleStremioAddon(ad.instanceId)).toBe(true);

    // Updating an addon to a new secret URL re-redacts and prevents colliding with another instance without leaking secrets.
    let collisionError = "";
    try {
      await updateStremioAddon(rd.instanceId, adUrl, {
        manifestResult: makeManifestResult(adUrl, { id: "com.stremio.torrentio.addon", name: "Dup" }),
      });
    } catch (e) {
      collisionError = e instanceof Error ? e.message : String(e);
    }
    expect(collisionError).toContain("[redacted]");
    expect(collisionError).not.toContain("SECRET_AD_TOKEN_456");

    const rdNewUrl = "https://torrentio.strem.fun/realdebrid=ROTATED_TOKEN_789/manifest.json";
    const reconfigured = await updateStremioAddon(rd.instanceId, rdNewUrl, {
      manifestResult: makeManifestResult(rdNewUrl, {
        id: "com.stremio.torrentio.addon",
        version: "1.0.2",
        name: "Torrentio RD",
      }),
    });
    expect(reconfigured.instanceId).toBe(rd.instanceId);
    expect(reconfigured.transportUrl).toBe(rdNewUrl);
    expect(reconfigured.redactedUrl).not.toContain("ROTATED_TOKEN_789");

    // Fallback redaction when manifestResult.redactedUrl is empty still scrubs secrets via Stremio.redactUrl.
    const rawSecretUrl = "https://addon.example/apiKey=SUPER_SECRET_999/manifest.json";
    const fallbackRedacted = await installStremioAddon(rawSecretUrl, {
      manifestResult: {
        transportUrl: rawSecretUrl,
        canonicalUrl: rawSecretUrl,
        redactedUrl: "",
        configureUrl: null,
        manifest: makeManifest({ id: "com.example.secret", name: "Secret Addon" }),
      },
    });
    expect(fallbackRedacted.redactedUrl).not.toContain("SUPER_SECRET_999");
    expect(fallbackRedacted.redactedUrl).toContain("[redacted]");

    // Invalid URLs reject cleanly via native Stremio.fetchManifest without mutating stored addons.
    const countBeforeError = stremioAddons().length;
    let badUrlError = false;
    try {
      await installStremioAddon("ftp://invalid.example/manifest.json");
    } catch {
      badUrlError = true;
    }
    expect(badUrlError).toBe(true);
    expect(stremioAddons().length).toBe(countBeforeError);

    // Updating a missing instanceId rejects cleanly.
    let missingUpdateError = false;
    try {
      await updateStremioAddon("missing-instance-id");
    } catch {
      missingUpdateError = true;
    }
    expect(missingUpdateError).toBe(true);

    // Persistence flush writes JSON under ntv.stremio-addons.v1.
    await flushMicrotasks();
    const stored = await Storage.getItem("ntv.stremio-addons.v1");
    expect(stored).not.toBeNull();
    expect(JSON.parse(stored!).length).toBe(3);

    // Removing re-normalizes order.
    expect(removeStremioAddon(fallbackRedacted.instanceId)).toBe(true);
    expect(removeStremioAddon(ad.instanceId)).toBe(true);
    expect(removeStremioAddon("missing-id")).toBe(false);
    expect(stremioAddons().map((a) => ({ id: a.instanceId, order: a.order }))).toEqual([{ id: rd.instanceId, order: 0 }]);
  } finally {
    clearStremioAddons();
  }
});

// ---------------------------------------------------------------- store/stremio-catalogs.ts

test("store/stremio-catalogs: sync, search-only filtering, addon toggle propagation, reorder, and remove", async () => {
  clearStremioAddons();
  clearPinnedStremioCatalogs();
  try {
    const urlA = "https://cinemeta.example/manifest.json";
    const addonA = await installStremioAddon(urlA, {
      manifestResult: makeManifestResult(urlA, {
        id: "com.linvo.cinemeta",
        name: "Cinemeta",
        catalogs: [
          {
            type: "movie",
            id: "top",
            name: "Popular Movies",
            extra: [{ name: "search", isRequired: false, options: [], optionsLimit: null }],
          },
          {
            type: "series",
            id: "top",
            name: "Popular Series",
            extra: [{ name: "genre", isRequired: false, options: ["Drama"], optionsLimit: 1 }],
          },
          {
            type: "movie",
            id: "search",
            name: "Search Only",
            extra: [{ name: "search", isRequired: true, options: [], optionsLimit: null }],
          },
          {
            type: "movie",
            id: "genre-required",
            name: "Required Genre",
            extra: [{ name: "genre", isRequired: true, options: ["Action"], optionsLimit: 1 }],
          },
        ],
      }),
    });

    // Only browsable (non-required-extra) catalogs are synced.
    const synced = syncPinnedCatalogsForAddon(addonA, true);
    expect(synced.map((c) => ({ key: c.key, title: c.title, enabled: c.enabled, order: c.order }))).toEqual([
      { key: pinnedCatalogKey(addonA.instanceId, "movie", "top"), title: "Popular Movies", enabled: true, order: 0 },
      { key: pinnedCatalogKey(addonA.instanceId, "series", "top"), title: "Popular Series", enabled: true, order: 1 },
    ]);
    expect(enabledPinnedStremioCatalogs().length).toBe(2);

    // availableStremioCatalogs reflects installed browsable catalogs and pin state.
    const avail = availableStremioCatalogs();
    expect(avail.map((c) => ({ catalogId: c.catalogId, type: c.type, pinned: c.pinned, enabled: c.enabled }))).toEqual([
      { catalogId: "top", type: "movie", pinned: true, enabled: true },
      { catalogId: "top", type: "series", pinned: true, enabled: true },
    ]);

    // Disabling the owning addon hides its pinned rows without deleting them.
    toggleStremioAddon(addonA.instanceId, false);
    expect(pinnedStremioCatalogs().length).toBe(2);
    expect(enabledPinnedStremioCatalogs().length).toBe(0);
    toggleStremioAddon(addonA.instanceId, true);
    expect(enabledPinnedStremioCatalogs().length).toBe(2);

    // Toggle one catalog off, reorder, then re-sync with renamed + new + dropped catalog.
    const movieKey = pinnedCatalogKey(addonA.instanceId, "movie", "top");
    const seriesKey = pinnedCatalogKey(addonA.instanceId, "series", "top");
    expect(togglePinnedStremioCatalog(movieKey, false)).toBe(false);
    reorderPinnedStremioCatalogs([seriesKey, movieKey]);
    expect(pinnedStremioCatalogs().map((c) => c.key)).toEqual([seriesKey, movieKey]);

    const updatedAddonA = {
      ...addonA,
      manifest: {
        ...addonA.manifest,
        catalogs: [
          { type: "series", id: "top", name: "Top Series", extra: [] },
          { type: "movie", id: "featured", name: "Featured", extra: [] },
        ],
      },
    };
    syncPinnedCatalogsForAddon(updatedAddonA, false);
    const featuredKey = pinnedCatalogKey(addonA.instanceId, "movie", "featured");
    expect(pinnedStremioCatalogs().map((c) => ({ key: c.key, title: c.title, enabled: c.enabled, order: c.order }))).toEqual([
      { key: seriesKey, title: "Top Series", enabled: true, order: 0 },
      { key: featuredKey, title: "Featured", enabled: false, order: 1 },
    ]);

    // Multi-instance isolation: a second addon with the same (type, catalogId) keeps distinct keys and survives addonA removal.
    const urlB = "https://catalog-b.example/manifest.json";
    const addonB = await installStremioAddon(urlB, {
      manifestResult: makeManifestResult(urlB, {
        id: "com.example.b",
        name: "Catalog B",
        catalogs: [{ type: "movie", id: "top", name: "B Movies", extra: [] }],
      }),
    });
    syncPinnedCatalogsForAddon(addonB, true);
    const bMovieKey = pinnedCatalogKey(addonB.instanceId, "movie", "top");
    expect(pinnedStremioCatalogs().length).toBe(3);

    // Removing addonA catalogs leaves addonB intact and re-normalizes order to 0.
    removePinnedCatalogsForAddon(addonA.instanceId);
    expect(pinnedStremioCatalogs().map((c) => ({ key: c.key, order: c.order }))).toEqual([{ key: bMovieKey, order: 0 }]);

    // Toggling an available unpinned catalog inserts and enables it.
    expect(togglePinnedStremioCatalog(movieKey, true)).toBe(true);
    expect(pinnedStremioCatalogs().map((c) => ({ key: c.key, enabled: c.enabled, order: c.order }))).toEqual([
      { key: bMovieKey, enabled: true, order: 0 },
      { key: movieKey, enabled: true, order: 1 },
    ]);
  } finally {
    clearPinnedStremioCatalogs();
    clearStremioAddons();
  }
});

// ---------------------------------------------------------------- store/torrent.ts

test("store/torrent: settings validation, native Torrent.configure sync, and active handle lifecycle", async () => {
  resetTorrentSettings();
  await stopActiveTorrent();
  try {
    expect(torrentSettings()).toEqual(DEFAULT_TORRENT_SETTINGS);

    const updated = updateTorrentSettings({
      mode: "external",
      cacheMaxMb: 4096,
      maxUploadKbps: 1024,
      dhtEnabled: false,
      utpEnabled: true,
      externalServerUrl: "  http://127.0.0.1:11470  ",
    });
    expect(updated).toEqual({
      mode: "external",
      cacheMaxMb: 4096,
      maxUploadKbps: 1024,
      dhtEnabled: false,
      utpEnabled: true,
      externalServerUrl: "http://127.0.0.1:11470",
    });

    // Zero upload cap disables upload throttling cleanly.
    updateTorrentSettings({ maxUploadKbps: 0 });
    expect(torrentSettings().maxUploadKbps).toBe(0);
    expect(toTorrentConfig(torrentSettings()).maxUploadKbps).toBe(0);
    updateTorrentSettings({ maxUploadKbps: 1024 });

    // Invalid numbers are ignored and previous valid settings stay intact.
    updateTorrentSettings({
      cacheMaxMb: -50,
      maxUploadKbps: Number.NaN,
    });
    expect(torrentSettings().cacheMaxMb).toBe(4096);
    expect(torrentSettings().maxUploadKbps).toBe(1024);

    // Native TorrentConfig projection converts MiB -> bytes and omits empty external URL.
    expect(toTorrentConfig({ ...DEFAULT_TORRENT_SETTINGS, cacheMaxMb: 1024, externalServerUrl: "   " })).toEqual({
      cacheMaxBytes: 1024 * 1024 * 1024,
      maxUploadKbps: 512,
      dhtEnabled: true,
      utpEnabled: false,
      externalServerUrl: null,
    });

    // Apply config to native Torrent module and verify budget propagates via cacheUsage (still lazy: 0 P2P threads!).
    await applyTorrentConfig();
    const usage = await Torrent.cacheUsage();
    expect(usage.limitBytes).toBe(4096 * 1024 * 1024);

    // Invalid external server URL rejects cleanly through native validation.
    updateTorrentSettings({ externalServerUrl: "ftp://invalid.local" });
    let configFailed = false;
    try {
      await applyTorrentConfig();
    } catch {
      configFailed = true;
    }
    expect(configFailed).toBe(true);

    // Active handle lifecycle + safe no-op pause/resume/stop when idle.
    expect(activeTorrentHandle()).toBeNull();
    expect(activeTorrentStats()).toBeNull();
    await pauseActiveTorrent();
    await resumeActiveTorrent();

    const syntheticHandle: StreamHandle = {
      handleId: "non-existent-handle-id",
      url: "http://127.0.0.1:11470/08ada5a7a6183aae1e09d831df6748d566095a10/0",
      fileIdx: 0,
      fileName: "video.mp4",
      fileSize: 1024,
      mode: "external",
    };
    setActiveTorrentHandle(syntheticHandle);
    expect(activeTorrentHandle()?.handleId).toBe("non-existent-handle-id");
    await flushMicrotasks();
    await stopActiveTorrent();
    expect(activeTorrentHandle()).toBeNull();
    expect(activeTorrentStats()).toBeNull();
  } finally {
    await stopActiveTorrent();
    resetTorrentSettings();
    await applyTorrentConfig();
  }
});

// ---------------------------------------------------------------- store/imdb-cache.ts

test("store/imdb-cache: 30d positive TTL, 24h negative TTL, 500-entry LRU eviction, and cache-hit resolve", async () => {
  clearImdbCache();
  try {
    expect(imdbBridgeKey("Douban", "1292052")).toBe("douban:1292052");

    const t0 = 1_700_000_000_000;
    // Positive entry lives 30 days.
    setCachedImdbId("douban:1292052", "tt0111161", t0);
    expect(getCachedImdbId("douban:1292052", t0 + IMDB_POSITIVE_TTL_MS - 1)).toBe("tt0111161");
    expect(getCachedImdbId("douban:1292052", t0 + IMDB_POSITIVE_TTL_MS)).toBeUndefined();

    // Negative miss lives 24 hours and returns `null` (distinct from `undefined` miss).
    setCachedImdbId("douban:9999999", null, t0);
    expect(getCachedImdbId("douban:9999999", t0 + IMDB_NEGATIVE_TTL_MS - 1)).toBeNull();
    expect(getCachedImdbId("douban:9999999", t0 + IMDB_NEGATIVE_TTL_MS)).toBeUndefined();

    // resolveCachedImdbId returns fresh positive & negative cache entries immediately without network I/O.
    const now = Date.now();
    setCachedImdbId("douban:hit", "tt0903747", now);
    setCachedImdbId("douban:miss", null, now);
    const req = { title: "Breaking Bad", originalTitle: "Breaking Bad", aliases: [], year: "2008", kind: "tv" as const };
    expect(await resolveCachedImdbId("douban:hit", req)).toBe("tt0903747");
    expect(await resolveCachedImdbId("douban:miss", req)).toBeNull();

    // Pre-cancelled native Stremio.resolveImdbId rejects without network I/O and never poisons the cache.
    Stremio.cancel("imdb-cache-cancel-test");
    let cancelled = false;
    try {
      await resolveCachedImdbId("douban:cancelled-1", req, "imdb-cache-cancel-test");
    } catch {
      cancelled = true;
    }
    expect(cancelled).toBe(true);
    expect(getCachedImdbId("douban:cancelled-1", Date.now())).toBeUndefined();

    // Remove single entry.
    removeCachedImdbId("douban:miss");
    expect(getCachedImdbId("douban:miss", now)).toBeUndefined();

    // Bounded LRU eviction caps at IMDB_CACHE_MAX_ENTRIES (500) and promotes touched entries.
    clearImdbCache();
    const lruBase = Date.now();
    for (let i = 0; i < IMDB_CACHE_MAX_ENTRIES; i++) {
      setCachedImdbId(`douban:${i}`, `tt${String(i).padStart(7, "0")}`, lruBase);
    }
    expect(imdbCacheSize()).toBe(IMDB_CACHE_MAX_ENTRIES);

    // Touch douban:0 via resolveCachedImdbId so it moves to the MRU tail and survives eviction.
    expect(await resolveCachedImdbId("douban:0", req)).toBe("tt0000000");

    // Insert 5 more entries -> douban:1..5 are evicted while touched douban:0 remains.
    for (let i = IMDB_CACHE_MAX_ENTRIES; i < IMDB_CACHE_MAX_ENTRIES + 5; i++) {
      setCachedImdbId(`douban:${i}`, `tt${String(i).padStart(7, "0")}`, lruBase);
    }
    expect(imdbCacheSize()).toBe(IMDB_CACHE_MAX_ENTRIES);
    expect(getCachedImdbId("douban:0", lruBase)).toBe("tt0000000");
    expect(getCachedImdbId("douban:1", lruBase)).toBeUndefined();
    expect(getCachedImdbId("douban:5", lruBase)).toBeUndefined();
    expect(getCachedImdbId("douban:6", lruBase)).toBe("tt0000006");
    expect(getCachedImdbId(`douban:${IMDB_CACHE_MAX_ENTRIES + 4}`, lruBase)).toBe(`tt${String(IMDB_CACHE_MAX_ENTRIES + 4).padStart(7, "0")}`);

    await flushMicrotasks();
    const persistedJson = await Storage.getItem("ntv.imdb-bridge.v1");
    expect(persistedJson).not.toBeNull();
    expect(Object.keys(JSON.parse(persistedJson!)).length).toBe(IMDB_CACHE_MAX_ENTRIES);
  } finally {
    clearImdbCache();
  }
});

// ---------------------------------------------------------------- lib/match/target.ts

test("lib/match/target: preserves showIds on multi-season TV while keeping ids empty for CMS title-matching", () => {
  const showDetail: MediaDetail = {
    media: {
      id: "tv/1399",
      kind: "tv",
      title: "权力的游戏",
      originalTitle: "Game of Thrones",
      year: "2011",
      rating: 9.4,
      poster: null,
      backdrop: null,
      logo: null,
      subtitle: null,
      overview: null,
    },
    genres: ["剧情"],
    countries: ["美国"],
    runtime: null,
    episodeCount: 73,
    directors: [],
    cast: [],
    backdrops: [],
    aliases: ["冰与火之歌"],
    ids: { imdb: "tt0944947", tmdb: "1399" },
    seasons: [
      { number: 1, title: "第1季", year: "2011", episodeCount: 10, poster: null },
      { number: 2, title: "第2季", year: "2012", episodeCount: 10, poster: null },
    ],
    sections: [],
  };

  // Without a picked season (e.g. movie or single-entry show), both ids and showIds hold detail.ids.
  const wholeShow = matchTargetOf(showDetail, null);
  expect(wholeShow.ids).toEqual({ imdb: "tt0944947", tmdb: "1399" });
  expect(wholeShow.showIds).toEqual({ imdb: "tt0944947", tmdb: "1399" });

  // With a picked season, ids is cleared for Chinese CMS matching while showIds preserves imdb/tmdb for Stremio addons.
  const season2: Season = showDetail.seasons[1];
  const seasonTarget = matchTargetOf(showDetail, season2);
  expect(seasonTarget.season).toBe(2);
  expect(seasonTarget.year).toBe("2012");
  expect(seasonTarget.ids).toEqual({});
  expect(seasonTarget.showIds).toEqual({ imdb: "tt0944947", tmdb: "1399" });

  // Verify Chinese CMS matcher does NOT falsely match Season 1 via showIds!
  const matcher = createMatcher(seasonTarget);
  expect(
    matcher({
      id: "cms-s1",
      title: "权力的游戏第一季",
      year: "2011",
      kind: "tv",
      aliases: [],
      ids: { imdb: "tt0944947", tmdb: "1399" },
      people: [],
    }),
  ).toBeNull();
  expect(
    matcher({
      id: "cms-s2",
      title: "权力的游戏第二季",
      year: "2012",
      kind: "tv",
      aliases: [],
      ids: {},
      people: [],
    })?.tier,
  ).toBe("strong");

  // titleTarget initializes both ids and showIds empty.
  const fallback = titleTarget("权力的游戏");
  expect(fallback.ids).toEqual({});
  expect(fallback.showIds).toEqual({});
});
