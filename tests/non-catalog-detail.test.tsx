// End-to-end headless UI tests for non-catalog `MediaDetail` (`source:<instanceId>` and `direct`)
// and `components/playback/controller.ts` direct-source playback:
// - `source:<instanceId>`: direct `Sources.detail` (no catalog lookup or cross-source search),
//   episode list, resume from history, Favorite toggle, Match metadata, and Custom/Reset cover.
// - `direct` (`url:`): reopen without route snapshot (derived title), Favorite toggle, resume,
//   Custom/Reset cover, and Play.
// - `direct` (`page:`): reopen after restart without route snapshot (`inspectDirectLink` fetches
//   fresh title, `og:image`, and resolver streams), Favorite toggle, and Play.
// - `direct` (`torrent:`): reopen after restart with empty session registry re-inspects via
//   `Torrent.inspectMagnet`, shows episodes, resumes, favorites, and plays.
import { expect, test } from "nsh/test";
import type { StreamHandle, TorrentInspection } from "ntv-torrent";
import { clearDirectTorrentRegistry } from "../lib/direct-torrent";
import {
  coverKeyForDirect,
  coverKeyForEntry,
  DIRECT_CATALOG,
  directPageId,
  directTorrentId,
  directUrlId,
  ntvCoverUri,
  sourceCatalogKey,
} from "../lib/non-catalog";
import {
  DOUBAN_NETWORK,
  fakeCovers,
  fakePageMeta,
  historyStorage,
  makePlugin,
  openApp,
  openMine,
  pasted,
  RESOLVER_PLUGIN,
  TINY_JPEG_BASE64,
} from "./fixtures";

const HASH_A = "08ada5a7a6183aae1e09d831df6748d566095a10";
const TINY_JPEG_BYTES = new Uint8Array(Buffer.from(TINY_JPEG_BASE64, "base64"));

/** Asserts that no rendered UI text violates the strict zero-explanatory-copy rule. */
function assertNoExplanatoryCopy(texts: readonly string[]) {
  const forbidden = [
    /\byou can\b/i,
    /\btap to\b/i,
    /\bclick here\b/i,
    /\benter a\b/i,
    /\bpaste a\b/i,
    /\bselect a\b/i,
    /\ballows you\b/i,
    /你可以/,
    /点击此处/,
    /请粘贴/,
    /请选择/,
    /在这里可以/,
  ];
  for (const text of texts) {
    for (const pattern of forbidden) {
      expect(pattern.test(text)).toBe(false);
    }
    expect(text.length).toBeLessThan(120);
  }
}

const NAS_SOURCE_PLUGIN = makePlugin({
  id: "nas-direct",
  name: "NAS Direct",
  provides: "source",
  body: [
    "export const source = {",
    '  search() { throw new Error("Cross-source search must not run for source:<instanceId>"); },',
    "  detail(id) {",
    '    if (id !== "item-42") return null;',
    "    return {",
    "      id,",
    '      title: "Home Video Pack",',
    '      year: "2024",',
    '      remarks: "4K",',
    "      lines: [",
    "        {",
    '          name: "LAN Direct",',
    "          episodes: [",
    '            { name: "EP01", url: "https://nas.example/ep1.mp4", playable: true },',
    '            { name: "EP02", url: "https://nas.example/ep2.mp4", playable: true },',
    "          ],",
    "        },",
    "      ],",
    "    };",
    "  },",
    "};",
  ],
});

// ---------------------------------------------------------------- 1. `source:<instanceId>` MediaDetail

test("non-catalog MediaDetail (source:<instanceId>): fetches Sources.detail directly without cross-source search, resumes, toggles Favorite, matches metadata, and manages custom/reset cover", async () => {
  const covers = fakeCovers({
    // Prevent auto video extraction from populating cache so Reset Cover cleanly returns to no cover.
    onExtractVideo: () => ({ ok: false, layer: null, durationMs: null }),
  });
  const sourceCatalog = sourceCatalogKey("nas-1");
  const entryCoverKey = coverKeyForEntry("nas-1", "item-42");

  const libraryIndexJson = JSON.stringify({
    version: 1,
    entries: [
      {
        instance: "nas-1",
        itemId: "item-42",
        title: "Home Video Pack",
        aliases: [],
        year: "2024",
        kind: null,
        remarks: "4K",
        poster: null,
        root: "/videos",
        addedAt: 1000,
        manual: null,
      },
    ],
    scrapes: {},
  });

  const app = await openApp({
    locale: "en-US",
    network: DOUBAN_NETWORK,
    storage: {
      ...pasted(NAS_SOURCE_PLUGIN),
      "ntv.instances.v1": JSON.stringify([
        { id: "nas-1", plugin: "nas-direct", name: "My NAS", config: {}, enabled: true },
      ]),
      ...historyStorage({
        media: {
          catalog: sourceCatalog,
          id: "item-42",
          title: "Placeholder Title",
          poster: null,
          backdrop: null,
          year: null,
          rating: null,
        },
        instance: "nas-1",
        itemId: "item-42",
        lineName: "LAN Direct",
        episodeIndex: 1,
        episodeName: "EP02",
        position: 125,
        duration: 1800,
        updatedAt: 5000,
      }),
    },
    modules: {
      "ntv-player": covers.module,
      "ntv-native": {
        "LibraryFiles.load": () => libraryIndexJson,
        "LibraryFiles.save": () => {},
      },
    },
  });

  // Reopen `source:nas-1` entry from Playback History -> MediaDetail loads `Sources.detail` directly.
  await openMine(app, "Playback history");
  await app.waitFor("Placeholder Title");
  await app.press("Placeholder Title");

  await app.waitFor("Home Video Pack");
  await app.waitFor("My NAS");
  await app.waitFor("EP01");
  await app.waitFor("EP02");
  await app.waitFor("role:button[Resume EP02 02:05]");
  expect(app.count("role:button[Reset Cover]")).toBe(0);
  assertNoExplanatoryCopy(app.texts());

  // Favorite toggle saves synthesized snapshot under `source:nas-1`.
  await app.waitUntil(() => app.enabled("role:button[Favorite]"));
  await app.press("role:button[Favorite]");
  await app.waitFor("role:button[Remove from favorites]");
  await app.waitUntil(() => {
    const raw = app.storage()["ntv.favorites.v3"];
    if (!raw) return false;
    const favs = JSON.parse(raw) as Array<{ media: { catalog: string; id: string; title: string } }>;
    return favs.some(
      (f) => f.media.catalog === sourceCatalog && f.media.id === "item-42" && f.media.title === "Home Video Pack",
    );
  });

  // Custom Cover saves via `Covers.saveCustom(entryCoverKey, ...)` and exposes Reset Cover.
  app.onPick(() => [{ name: "custom.jpg", type: "image/jpeg", data: TINY_JPEG_BYTES }]);
  await app.press("role:button[Custom Cover]");
  await app.waitFor("Cover updated");
  await app.waitFor("role:button[Reset Cover]");
  expect(covers.saved).toHaveLength(1);
  expect(covers.saved[0].key).toBe(entryCoverKey);
  expect(covers.custom.has(entryCoverKey)).toBe(true);

  // Reset Cover removes Layer 4 custom cover via `Covers.removeCustom(entryCoverKey)` and hides Reset Cover.
  await app.press("role:button[Reset Cover]");
  await app.waitFor("role:button[Reset Cover]", { state: "gone" });
  expect(covers.removed).toContain(entryCoverKey);
  expect(covers.custom.has(entryCoverKey)).toBe(false);

  // Match metadata opens LibraryMatch cleanly and returns on back.
  await app.press("role:button[Correct the match]");
  await app.waitFor("Choose a title");
  await app.back();
  await app.waitFor("Home Video Pack");

  // Resume button launches Player directly into EP02 on My NAS (never running cross-source search).
  await app.press("role:button[Resume EP02 02:05]");
  await app.waitFor("My NAS · EP02");
});

// ---------------------------------------------------------------- 2. `direct` (`url:`) MediaDetail

test("non-catalog MediaDetail (direct url:): reopens without route snapshot, derives title, toggles Favorite, manages custom cover, and plays with resume", async () => {
  const directUrl = "https://cdn.example/clips/Mountain.Trip.mp4";
  const directId = directUrlId(directUrl);
  const directCoverKey = coverKeyForDirect(directId);
  const covers = fakeCovers({
    onExtractVideo: () => ({ ok: false, layer: null, durationMs: null }),
  });

  const app = await openApp({
    locale: "en-US",
    network: DOUBAN_NETWORK,
    storage: historyStorage({
      media: {
        catalog: DIRECT_CATALOG,
        id: directId,
        // Empty title & null poster simulate reopening with no snapshot fields.
        title: "",
        poster: null,
        backdrop: null,
        year: null,
        rating: null,
      },
      instance: DIRECT_CATALOG,
      itemId: directId,
      lineName: "Direct",
      episodeIndex: 0,
      episodeName: "Mountain.Trip",
      position: 90,
      duration: 600,
      updatedAt: 2000,
    }),
    modules: {
      "ntv-player": covers.module,
    },
  });

  // Open via Continue Watching / History tile (empty title -> caption is `"Mountain.Trip"`).
  await openMine(app, "Playback history");
  await app.waitFor("Mountain.Trip");
  await app.press("Mountain.Trip");

  await app.waitFor("Mountain.Trip");
  await app.waitFor("Direct");
  await app.waitFor("role:button[Resume 01:30]");
  expect(app.count("role:button[Download]")).toBe(1);
  assertNoExplanatoryCopy(app.texts());

  // Custom cover persists under `coverKeyForDirect(directId)`.
  app.onPick(() => [{ name: "cover.jpg", type: "image/jpeg", data: TINY_JPEG_BYTES }]);
  await app.press("role:button[Custom Cover]");
  await app.waitFor("role:button[Reset Cover]");
  expect(covers.saved[0].key).toBe(directCoverKey);

  // Favorite toggle saves synthesized snapshot with derived title and `ntv-cover://` poster!
  await app.press("role:button[Favorite]");
  await app.waitFor("role:button[Remove from favorites]");
  await app.waitUntil(() => {
    const raw = app.storage()["ntv.favorites.v3"];
    if (!raw) return false;
    const favs = JSON.parse(raw) as Array<{ media: { catalog: string; id: string; title: string; poster: string | null } }>;
    return favs.some(
      (f) =>
        f.media.catalog === DIRECT_CATALOG &&
        f.media.id === directId &&
        f.media.title === "Mountain.Trip" &&
        f.media.poster === ntvCoverUri(directCoverKey),
    );
  });

  // Reset cover removes custom override.
  await app.press("role:button[Reset Cover]");
  await app.waitFor("role:button[Reset Cover]", { state: "gone" });
  expect(covers.removed).toContain(directCoverKey);

  // Play launches Player cleanly (leaving MediaDetail's Custom Cover button behind).
  await app.press("role:button[Resume 01:30]");
  await app.waitFor("role:button[Custom Cover]", { state: "gone" });
  await app.waitFor("Mountain.Trip");
});

// ---------------------------------------------------------------- 3. `direct` (`page:`) MediaDetail

test("non-catalog MediaDetail (direct page:): reopens after restart without snapshot, refreshes via inspectDirectLink, toggles Favorite, and plays", async () => {
  const pageUrl = "https://v.share.example/share/42";
  const pageId = directPageId(pageUrl);
  const pageMeta = fakePageMeta({
    pages: {
      [pageUrl]: {
        isHtml: true,
        contentType: "text/html",
        title: "Fresh Web Episode",
        image: "https://img.share.example/ep42.jpg",
      },
    },
  });

  const app = await openApp({
    locale: "en-US",
    storage: {
      ...pasted(RESOLVER_PLUGIN),
      ...historyStorage({
        media: {
          catalog: DIRECT_CATALOG,
          id: pageId,
          // Empty title & null poster prove reopen works cleanly with no route snapshot.
          title: "",
          poster: null,
          backdrop: null,
          year: null,
          rating: null,
        },
        instance: DIRECT_CATALOG,
        itemId: pageId,
        lineName: "示例解析",
        episodeIndex: 0,
        episodeName: "Reopen Web Item",
        position: 0,
        duration: 600,
        updatedAt: 1000,
      }),
    },
    network: {
      ...DOUBAN_NETWORK,
      "POST https://api.share.example/parse": {
        body: { m3u8: "https://cdn.share.example/hls/ep42.m3u8" },
      },
    },
    modules: {
      "ntv-native": pageMeta.module,
    },
  });

  await openMine(app, "Playback history");
  await app.waitFor("Reopen Web Item");
  await app.press("Reopen Web Item");

  // `inspectDirectLink` refreshes fresh title, Web + resolver badges, and playable stream!
  await app.waitFor("Fresh Web Episode");
  await app.waitFor("Web");
  await app.waitFor("示例解析");
  await app.waitFor("role:button[Resume]");
  await app.waitFor("role:button[Favorite]");
  assertNoExplanatoryCopy(app.texts());

  // Toggle Favorite on -> persists synthesized snapshot with fresh title & og:image poster, then toggle off!
  await app.press("role:button[Favorite]");
  await app.waitFor("role:button[Remove from favorites]");
  await app.waitUntil(() => {
    const raw = app.storage()["ntv.favorites.v3"];
    if (!raw) return false;
    const favs = JSON.parse(raw) as Array<{ media: { catalog: string; id: string; title: string; poster: string | null } }>;
    return favs.some(
      (f) =>
        f.media.catalog === DIRECT_CATALOG &&
        f.media.id === pageId &&
        f.media.title === "Fresh Web Episode" &&
        f.media.poster === "https://img.share.example/ep42.jpg",
    );
  });
  await app.press("role:button[Remove from favorites]");
  await app.waitFor("role:button[Favorite]");

  // Resume launches Player cleanly (leaving MediaDetail's Custom Cover button behind).
  await app.press("role:button[Resume]");
  await app.waitFor("role:button[Custom Cover]", { state: "gone" });
  await app.waitFor("Fresh Web Episode");
});

// ---------------------------------------------------------------- 4. `direct` (`torrent:`) MediaDetail after restart

test("non-catalog MediaDetail (direct torrent:): reopens after restart with empty session registry, re-inspects magnet, shows episodes, resumes, and plays", async () => {
  clearDirectTorrentRegistry();
  const torrentId = directTorrentId(HASH_A);
  const inspectedUris: string[] = [];
  const startedReqs: Array<Record<string, unknown>> = [];

  const packInspection: TorrentInspection = {
    infoHash: HASH_A,
    name: "Restart Season Pack",
    sources: ["tracker:udp://tracker.example:1337/announce"],
    files: [
      { idx: 2, name: "Restart.S01E02.mkv", path: "Restart Season Pack/Restart.S01E02.mkv", size: 1_200_000_000, isVideo: true },
      { idx: 1, name: "Restart.S01E01.mkv", path: "Restart Season Pack/Restart.S01E01.mkv", size: 1_100_000_000, isVideo: true },
    ],
    defaultFileIdx: 1,
    isPrivate: false,
  };

  const app = await openApp({
    locale: "en-US",
    network: DOUBAN_NETWORK,
    storage: historyStorage({
      media: {
        catalog: DIRECT_CATALOG,
        id: torrentId,
        title: "Restart Season Pack",
        poster: null,
        backdrop: null,
        year: null,
        rating: null,
      },
      instance: "torrent",
      itemId: HASH_A,
      lineName: "Torrent & P2P",
      episodeIndex: 1,
      episodeName: "Restart.S01E02",
      position: 180,
      duration: 2400,
      updatedAt: 3000,
    }),
    modules: {
      "ntv-torrent": {
        "Torrent.configure": () => {},
        "Torrent.cancel": () => {},
        "Torrent.stats": () => null,
        "Torrent.stop": () => {},
        "Torrent.inspectMagnet": (uri: string): TorrentInspection => {
          inspectedUris.push(uri);
          return packInspection;
        },
        "Torrent.startStream": (req: Record<string, unknown>): StreamHandle => {
          startedReqs.push(req);
          return {
            handleId: "h-restart-1",
            url: `http://127.0.0.1:41999/tok/${req.fileIdx}/ep.mkv`,
            fileIdx: Number(req.fileIdx ?? 0),
            fileName: String(req.filename ?? "ep.mkv"),
            fileSize: 1_200_000_000,
            mode: "embedded",
          };
        },
      },
    },
  });

  await openMine(app, "Playback history");
  await app.waitFor("Restart Season Pack");
  await app.press("Restart Season Pack");

  // Re-inspects torrent metadata after cold restart and lists naturally sorted episodes + Resume button!
  await app.waitFor("Restart.S01E01");
  await app.waitFor("Restart.S01E02");
  await app.waitFor("role:button[Resume Restart.S01E02 03:00]");
  expect(app.count("role:button[Download]")).toBe(0);
  expect(inspectedUris).toHaveLength(1);
  expect(inspectedUris[0]).toContain(`magnet:?xt=urn:btih:${HASH_A}`);
  assertNoExplanatoryCopy(app.texts());

  // Favorite toggle works for direct torrent items too.
  await app.press("role:button[Favorite]");
  await app.waitFor("role:button[Remove from favorites]");

  // Resume launches Player and starts fileIdx 2 (S01E02) via Torrent.startStream!
  await app.press("role:button[Resume Restart.S01E02 03:00]");
  await app.waitUntil(() => startedReqs.length === 1);
  expect(startedReqs[0]).toMatchObject({
    infoHash: HASH_A,
    fileIdx: 2,
    filename: "Restart.S01E02.mkv",
  });
});
