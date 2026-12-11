// End-to-end integration tests through the wired App.tsx shell and pages/routes.tsx:
// - `stremio://` launch & live deep links -> StremioInstall preview (secret-redacted, deduplicated, never silent auto-install)
// - PluginAdd auto-detection (`https://.../manifest.json` & `stremio://...`) -> StremioInstall -> StremioAddons -> StremioDiscover -> MediaDetail -> StreamPicker -> Player
// - Phone Mine & Plugins quick access + Tablet Settings split-pane navigation to StremioAddons & TorrentSettings
// - Startup Torrent.configure sync from persisted settings & background lifecycle guard for active P2P playback
import { expect, test } from "nsh/test";
import {
  Stremio,
  type StremioCatalogPage,
  type StremioManifest,
  type StremioManifestResult,
  type StremioMetaDetail,
  type StremioStream,
} from "ntv-native";
import type { CacheUsage, StreamHandle, TorrentConfig, TorrentStats } from "ntv-torrent";
import { isStremioAddonUrl, isStremioDeepLink } from "../lib/stremio-match";
import type { StremioAddonInstance } from "../store/stremio";
import { DOUBAN_NETWORK, openApp } from "./fixtures";

const TABLET = { width: 1280, height: 800, modules: { nsh: { "platform.idiom": "pad" } } };

const CATALOG_URL = "https://cinema.example/manifest.json";
const STREAM_URL = "https://streams.example/manifest.json";
const STREAM_DEEP_LINK = "stremio://streams.example/manifest.json";
const SECRET_DEEP_LINK = "stremio://addon.example/apikey=SECRET999/manifest.json";
const LIVE_DEEP_LINK = "stremio://live.example/manifest.json";

function makeCatalogManifest(): StremioManifest {
  return {
    id: "com.example.cinema",
    version: "1.2.0",
    name: "Cinema Catalog",
    description: "Long upstream description that must never appear in NTV UI.",
    logo: null,
    background: null,
    types: ["movie"],
    resources: [
      { name: "catalog", types: ["movie"], idPrefixes: null },
      { name: "meta", types: ["movie"], idPrefixes: ["tt"] },
    ],
    catalogs: [
      {
        type: "movie",
        id: "top",
        name: "Top Movies",
        extra: [{ name: "genre", isRequired: false, options: ["Sci-Fi", "Drama"], optionsLimit: 1 }],
      },
    ],
    addonCatalogs: [],
    idPrefixes: ["tt"],
    behaviorHints: { adult: false, p2p: false, configurable: false, configurationRequired: false },
    config: [],
  };
}

function makeStreamManifest(overrides: Partial<StremioManifest> = {}): StremioManifest {
  return {
    id: "com.example.streams",
    version: "2.0.1",
    name: "Stream Hub",
    description: null,
    logo: null,
    background: null,
    types: ["movie"],
    resources: [{ name: "stream", types: ["movie"], idPrefixes: ["tt"] }],
    catalogs: [],
    addonCatalogs: [],
    idPrefixes: ["tt"],
    behaviorHints: { adult: false, p2p: true, configurable: false, configurationRequired: false },
    config: [],
    ...overrides,
  };
}

function makeManifestResult(url: string, manifest: StremioManifest, configureUrl: string | null = null): StremioManifestResult {
  const normalized = url.toLowerCase().startsWith("stremio://") ? `https://${url.slice("stremio://".length)}` : url;
  return {
    transportUrl: normalized,
    canonicalUrl: normalized,
    redactedUrl: Stremio.redactUrl(normalized),
    configureUrl,
    manifest,
  };
}

function makeStoredAddon(instanceId: string, transportUrl: string, manifest: StremioManifest, order = 0): StremioAddonInstance {
  return {
    instanceId,
    transportUrl,
    redactedUrl: Stremio.redactUrl(transportUrl),
    configureUrl: null,
    manifest,
    enabled: true,
    order,
    installedAt: 1000,
    updatedAt: 1000,
  };
}

function makeInterstellarMedia() {
  return {
    id: "movie/tt0816692",
    kind: "movie" as const,
    title: "Interstellar",
    originalTitle: "Interstellar",
    year: "2014",
    rating: 8.7,
    poster: null,
    backdrop: null,
    logo: null,
    subtitle: null,
    overview: "A team of explorers travel through a wormhole in space.",
  };
}

function makeInterstellarMeta(): StremioMetaDetail {
  return {
    id: "tt0816692",
    type: "movie",
    defaultVideoId: null,
    links: [],
    trailers: [],
    trailerStreams: [],
    releaseInfo: "2014",
    website: null,
    cacheMaxAge: 3600,
    detail: {
      media: makeInterstellarMedia(),
      genres: ["Sci-Fi"],
      countries: ["US"],
      runtime: "169m",
      episodeCount: null,
      directors: [],
      cast: [],
      backdrops: [],
      aliases: [],
      ids: { imdb: "tt0816692" },
      seasons: [],
      sections: [],
    },
    videos: [],
  };
}

function makeCatalogPage(): StremioCatalogPage {
  return {
    items: [
      {
        id: "tt0816692",
        type: "movie",
        kind: "movie",
        name: "Interstellar",
        poster: null,
        posterShape: null,
        background: null,
        logo: null,
        description: null,
        releaseInfo: "2014",
        year: "2014",
        rating: 8.7,
        genres: ["Sci-Fi"],
        media: makeInterstellarMedia(),
      },
    ],
    hasMore: false,
    cacheMaxAge: 300,
  };
}

function makeDirectStream(): StremioStream {
  return {
    kind: "url",
    unsupportedReason: null,
    name: "Stream Hub",
    title: "Cinema 4K",
    url: "https://cdn.example/interstellar.mp4",
    infoHash: null,
    fileIdx: null,
    sources: [],
    ytId: null,
    externalUrl: null,
    notWebReady: false,
    bingeGroup: null,
    headers: null,
    responseHeaders: null,
    videoHash: null,
    videoSize: null,
    filename: "interstellar.mp4",
    countryWhitelist: [],
    quality: "4K",
    sizeLabel: "8.2 GB",
    seeders: null,
  };
}

function makeP2pStream(): StremioStream {
  return {
    kind: "torrent",
    unsupportedReason: null,
    name: "Stream Hub",
    title: "Interstellar P2P 1080p",
    url: null,
    infoHash: "08ada5a7a6183aae1e09d831df6748d566095a10",
    fileIdx: 0,
    sources: ["tracker:udp://tracker.example:1337/announce"],
    ytId: null,
    externalUrl: null,
    notWebReady: false,
    bingeGroup: null,
    headers: null,
    responseHeaders: null,
    videoHash: null,
    videoSize: null,
    filename: "interstellar.1080p.mkv",
    countryWhitelist: [],
    quality: "1080p",
    sizeLabel: "4.1 GB",
    seeders: 42,
  };
}

// ---------------------------------------------------------------- 1. URL auto-detection unit tests

test("stremio URL detection distinguishes stremio:// and /manifest.json from NTV plugins and repos", () => {
  expect(isStremioDeepLink("stremio://v3-cinemeta.strem.io/manifest.json")).toBe(true);
  expect(isStremioDeepLink("STREMIO://torrentio.strem.fun/sort=quality/manifest.json")).toBe(true);
  expect(isStremioDeepLink("stremio://")).toBe(false);
  expect(isStremioDeepLink("stremio:///")).toBe(false);
  expect(isStremioDeepLink("https://v3-cinemeta.strem.io/manifest.json")).toBe(false);

  expect(isStremioAddonUrl("stremio://v3-cinemeta.strem.io/manifest.json")).toBe(true);
  expect(isStremioAddonUrl("https://v3-cinemeta.strem.io/manifest.json")).toBe(true);
  expect(isStremioAddonUrl("https://addon.example/cfg=1/manifest.json?token=abc")).toBe(true);
  expect(isStremioAddonUrl("http://127.0.0.1:7000/MANIFEST.JSON")).toBe(true);
  expect(isStremioAddonUrl("https://ext.example/demo.js")).toBe(false);
  expect(isStremioAddonUrl("https://ext.example/index.json")).toBe(false);
  expect(isStremioAddonUrl("// ==NTVPlugin==\n// https://x.example/manifest.json")).toBe(false);
});

// ---------------------------------------------------------------- 2. Deep-link launch & live openWithUrl

test("App.tsx routes launch and live stremio:// deep links to StremioInstall preview with redaction, deduplication, and no silent install", async () => {
  const secretManifest = makeStreamManifest({ id: "com.example.secret", name: "Secret Debrid" });
  const liveManifest = makeStreamManifest({
    id: "com.example.live",
    name: "Live Addon",
    behaviorHints: { adult: false, p2p: false, configurable: true, configurationRequired: false },
  });

  const app = await openApp({
    locale: "en-US",
    urlScheme: SECRET_DEEP_LINK,
    network: DOUBAN_NETWORK,
    modules: {
      "ntv-native": {
        "Stremio.fetchManifest": (url: string) => {
          if (url.includes("live.example")) return makeManifestResult(url, liveManifest, "https://live.example/configure");
          return makeManifestResult(url, secretManifest);
        },
        "Stremio.cancel": () => {},
      },
      "ntv-torrent": {
        "Torrent.configure": () => undefined,
      },
    },
  });

  // Launch deep link opens StremioInstall preview directly without installing automatically.
  await app.waitFor("Secret Debrid");
  await app.waitFor("role:button[Install]");
  expect(app.texts().join("\n")).not.toContain("SECRET999");
  expect(app.storage()["ntv.stremio-addons.v1"]).toBeUndefined();

  // Deduplication check: a single back pop returns straight to the main Home screen.
  await app.back();
  await app.waitFor("Secret Debrid", { state: "gone" });
  await app.waitFor("role:tab[Home]");

  // Live deep link while running opens StremioInstall preview for the new URL, and Configure opens StremioConfigureWeb.
  await app.openWithUrl(LIVE_DEEP_LINK);
  await app.waitFor("Live Addon");
  await app.waitFor("role:button[Install]");
  expect(app.storage()["ntv.stremio-addons.v1"]).toBeUndefined();
  await app.press("role:button[Configure]");
  await app.waitFor("role:button[Browser]");
});

// ---------------------------------------------------------------- 3. Full E2E flow: PluginAdd -> StremioInstall -> StremioAddons -> StremioDiscover -> MediaDetail -> StreamPicker -> Player

test("E2E: PluginAdd detects manifest.json & stremio:// -> installs addons -> browses StremioDiscover -> MediaDetail -> StreamPicker -> Player", async () => {
  const catalogManifest = makeCatalogManifest();
  const streamManifest = makeStreamManifest();

  const app = await openApp({
    locale: "en-US",
    network: DOUBAN_NETWORK,
    modules: {
      "ntv-native": {
        "Stremio.fetchManifest": (url: string) => {
          if (url.includes("streams.example")) return makeManifestResult(url, streamManifest);
          return makeManifestResult(url, catalogManifest);
        },
        "Stremio.fetchCatalog": () => makeCatalogPage(),
        "Stremio.fetchMeta": () => makeInterstellarMeta(),
        "Stremio.fetchStreams": () => [makeDirectStream()],
        "Stremio.fetchSubtitles": () => [],
        "Stremio.cancel": () => {},
      },
      "ntv-torrent": {
        "Torrent.configure": () => undefined,
      },
    },
  });

  // Step 1: PluginAdd detects https://.../manifest.json -> routes straight to StremioInstall preview.
  await app.press("role:tab[Mine]");
  await app.press("Plugins");
  await app.press("role:button[Add a plugin]");
  await app.type("label:Plugin address or script", CATALOG_URL);
  await app.press("role:button[Download and add]");

  await app.waitFor("Cinema Catalog");
  await app.press("role:button[Install]");
  await app.waitUntil(() => {
    const raw = app.storage()["ntv.stremio-addons.v1"];
    return typeof raw === "string" && raw.includes("com.example.cinema");
  });
  // Install replaces into StremioAddonDetail.
  await app.waitFor("v1.2.0");
  await app.waitFor("cinema.example");

  // Return to Plugins and also verify PluginAdd detects stremio:// URLs.
  await app.back();
  await app.waitFor("role:button[Add a plugin]");
  await app.press("role:button[Add a plugin]");
  await app.type("label:Plugin address or script", STREAM_DEEP_LINK);
  await app.press("role:button[Download and add]");

  await app.waitFor("Stream Hub");
  await app.press("role:button[Install]");
  await app.waitUntil(() => {
    const raw = app.storage()["ntv.stremio-addons.v1"];
    return typeof raw === "string" && raw.includes("com.example.streams");
  });

  // Step 2: Open StremioAddons from Mine and verify both installed addons appear.
  await app.back();
  await app.back();
  await app.press("Stremio Addons");
  await app.waitFor("Cinema Catalog");
  await app.waitFor("Stream Hub");

  // Step 3: Navigate to StremioDiscover via Mine -> Home source -> Discover.
  await app.back();
  await app.press("Home source");
  await app.press("Discover");
  await app.waitFor("label:Interstellar");

  // Step 4: Tap Interstellar -> MediaDetail -> open StreamPicker -> pick stream -> Player.
  await app.press("label:Interstellar");
  await app.waitFor("Interstellar");
  await app.press("Streams");
  await app.waitFor("Cinema 4K");
  await app.press("Cinema 4K");

  // Step 5: Player mounts with the selected stream title and media title.
  await app.waitFor("Interstellar");
  await app.waitUntil(() => app.texts().some((text) => text.includes("Cinema 4K")));
  await app.waitFor("Episodes (1)");
});

// ---------------------------------------------------------------- 4. Phone Mine + Plugins quick link & Tablet Settings split-pane

test("Phone Mine, Plugins quick link, and Tablet Settings split-pane navigate to StremioAddons and TorrentSettings", async () => {
  const usage: CacheUsage = { bytes: 128 * 1024 * 1024, limitBytes: 2048 * 1024 * 1024, entries: 2 };
  const torrentMock = {
    "Torrent.configure": () => undefined,
    "Torrent.cacheUsage": () => usage,
    "Torrent.clearCache": () => undefined,
  };

  // Phone: Mine -> Stremio Addons, Mine -> P2P / Torrent, and Plugins -> Stremio Addons quick link.
  const phone = await openApp({
    locale: "en-US",
    network: DOUBAN_NETWORK,
    modules: { "ntv-torrent": torrentMock },
  });
  await phone.press("role:tab[Mine]");
  await phone.waitFor("Stremio Addons");
  await phone.waitFor("Torrent & P2P");

  await phone.press("Stremio Addons");
  await phone.waitFor("Cinemeta");
  await phone.back();

  await phone.press("Torrent & P2P");
  await phone.waitFor("Embedded");
  await phone.waitFor("128 MB / 2.0 GB · 2 items");
  await phone.back();

  await phone.press("Plugins");
  await phone.press("Stremio Addons");
  await phone.waitFor("Cinemeta");

  // Tablet: Settings split-pane sidebar selects StremioAddons & TorrentSettings in paneStack.
  const tablet = await openApp({
    ...TABLET,
    locale: "en-US",
    network: DOUBAN_NETWORK,
    modules: {
      ...TABLET.modules,
      "ntv-native": {
        "Stremio.fetchAddonCatalog": () => [
          {
            transportUrl: STREAM_URL,
            redactedUrl: STREAM_URL,
            transportName: "http",
            manifest: makeStreamManifest(),
          },
        ],
        "Stremio.cancel": () => {},
      },
      "ntv-torrent": torrentMock,
    },
  });
  await tablet.press("role:button[Mine]");
  await tablet.waitFor("Stremio Addons");
  await tablet.waitFor("Torrent & P2P");
  expect(tablet.count("role:button[Back]")).toBe(1);

  // Select Stremio Addons in right pane and push StremioInstall & StremioAddonCatalog inside paneStack (2 Back buttons).
  await tablet.press("Stremio Addons");
  await tablet.waitFor("Cinemeta");
  await tablet.press("role:button[Install Stremio Addon]");
  await tablet.waitFor("role:button[Load]");
  expect(tablet.count("role:button[Back]")).toBe(2);
  await tablet.back();
  await tablet.press("role:button[Addon Directory]");
  await tablet.waitFor("Addon Directory");
  // Built-in official directory loads cleanly with 0 installed addons and non-duplicate Source × Type chips.
  await tablet.waitFor("Stream Hub");
  expect(tablet.count("role:button[Community]")).toBe(1);
  expect(tablet.count("role:button[Official]")).toBe(1);
  expect(tablet.count("role:button[All]")).toBe(1);
  expect(tablet.count("role:button[Movie]")).toBe(1);
  expect(tablet.count("role:button[Back]")).toBe(2);

  // Switch sidebar to Torrent & P2P -> right pane replaces with TorrentSettings (1 Back button).
  await tablet.press("Torrent & P2P");
  await tablet.waitFor("128 MB / 2.0 GB · 2 items");
  expect(tablet.count("role:button[Back]")).toBe(1);
  await tablet.press("label:Mode");
  await tablet.waitFor("External");
  await tablet.press("External");
  await tablet.waitUntil(() => {
    const raw = tablet.storage()["ntv.torrent-settings.v1"];
    return typeof raw === "string" && JSON.parse(raw).mode === "external";
  });
});

// ---------------------------------------------------------------- 5. Startup Torrent.configure sync & active P2P background protection

test("App.tsx pushes persisted Torrent settings on startup and keeps active P2P playback unpaused on background transition", async () => {
  const configured: TorrentConfig[] = [];
  const pausedHandles: string[] = [];
  const stoppedHandles: string[] = [];

  const handle: StreamHandle = {
    handleId: "e2e-torrent-1",
    url: "http://127.0.0.1:45123/tok/0/interstellar.1080p.mkv",
    fileIdx: 0,
    fileName: "interstellar.1080p.mkv",
    fileSize: 4_100_000_000,
    mode: "embedded",
  };
  const stats: TorrentStats = {
    state: "streaming",
    progress: 0.25,
    downloadBytesPerSec: 3_500_000,
    uploadBytesPerSec: 120_000,
    peersLive: 12,
    peersTotal: 28,
    totalBytes: 4_100_000_000,
    downloadedBytes: 1_025_000_000,
    fileIdx: 0,
    fileName: "interstellar.1080p.mkv",
    error: null,
  };

  const catalogAddon = makeStoredAddon("cat-1", CATALOG_URL, makeCatalogManifest(), 0);
  const streamAddon = makeStoredAddon("str-1", STREAM_URL, makeStreamManifest(), 1);

  const app = await openApp({
    locale: "en-US",
    storage: {
      "ntv.torrent-settings.v1": JSON.stringify({
        mode: "embedded",
        cacheMaxMb: 4096,
        maxUploadKbps: 256,
        dhtEnabled: false,
        utpEnabled: true,
        externalServerUrl: "",
      }),
      "ntv.stremio-addons.v1": JSON.stringify([catalogAddon, streamAddon]),
    },
    network: DOUBAN_NETWORK,
    modules: {
      "ntv-native": {
        "Stremio.fetchCatalog": () => makeCatalogPage(),
        "Stremio.fetchMeta": () => makeInterstellarMeta(),
        "Stremio.fetchStreams": () => [makeP2pStream()],
        "Stremio.fetchSubtitles": () => [],
        "Stremio.cancel": () => {},
      },
      "ntv-torrent": {
        "Torrent.configure": (cfg: TorrentConfig) => {
          configured.push(cfg);
        },
        "Torrent.startStream": () => handle,
        "Torrent.stats": () => stats,
        "Torrent.pause": (id: string) => {
          pausedHandles.push(id);
        },
        "Torrent.stop": (id: string) => {
          stoppedHandles.push(id);
        },
        "Torrent.cancel": () => {},
      },
    },
  });

  // Startup hydrated Torrent.configure call received the persisted preferences.
  await app.waitUntil(() => configured.length >= 1);
  expect(configured[0]).toMatchObject({
    cacheMaxBytes: 4096 * 1024 * 1024,
    maxUploadKbps: 256,
    dhtEnabled: false,
    utpEnabled: true,
  });

  // Open StremioDiscover -> MediaDetail -> start P2P stream -> Player.
  await app.press("role:tab[Mine]");
  await app.press("Home source");
  await app.press("Discover");
  await app.press("label:Interstellar");
  await app.press("Streams");
  await app.waitFor("Interstellar P2P 1080p");
  await app.press("Interstellar P2P 1080p");
  await app.waitFor("12 · 3.3 MB/s");
  await app.waitUntil(() => app.texts().some((text) => text.includes("Interstellar P2P 1080p")));

  // Backgrounding while actively playing on the Player route must NOT pause the torrent.
  await app.setLifecycle("background");
  await app.wait(50);
  expect(pausedHandles).toEqual([]);

  // Leaving Player stops the active torrent cleanly.
  await app.setLifecycle("active");
  await app.back();
  await app.waitUntil(() => stoppedHandles.includes("e2e-torrent-1"));
});
