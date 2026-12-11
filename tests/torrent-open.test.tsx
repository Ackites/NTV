// Unit and headless UI tests for unified Open Link (`pages/TorrentOpen.tsx` + `pages/mine/entries.ts`):
// - Natural episode sorting and clean episode title disambiguation
// - `ntv-torrent://` URL codec, bounded LRU session registry, and `buildDirectTorrentRoute` (`catalog: "direct"`)
// - `lib/playability.ts` resolution + cancellation + private-torrent-under-external-mode guard
// - `TorrentSettings` & `Mine` -> `TorrentOpen` magnet/.torrent flows (0 / 1 / 2+ videos)
// - `.torrent` file picker (`Picker.pickFiles` + real native `Torrent.inspectTorrentBytes` + >16 MiB guard)
// - Direct video URL inspection + preview + Play + Open details + 1-tap Favorite
// - HTML web page inspection (`og:title`/`og:image` + resolver streams + error/unresolvable state + 1-tap Favorite)
// - Unmount cancellation during slow `Torrent.inspectMagnet` / `inspectDirectLink` and zero-explanatory-copy compliance
import { mount, View } from "nsh";
import { setLocale } from "nsh/i18n";
import { expect, open, type OpenOptions, test } from "nsh/test";
import { type Episode, type PageMeta, Resolvers } from "ntv-native";
import {
  type StreamHandle,
  Torrent,
  type TorrentFileItem,
  type TorrentInspection,
  type TorrentStats,
} from "ntv-torrent";
import {
  buildDirectTorrentRoute,
  bytesToBase64,
  clearDirectTorrentRegistry,
  compareNatural,
  DIRECT_TORRENT_SCHEME,
  formatDirectTorrentUrl,
  formatTorrentEpisodeTitle,
  formatTorrentFileCaption,
  getDirectTorrent,
  isDirectTorrentUrl,
  isMagnetUri,
  MAX_DIRECT_TORRENT_SESSIONS,
  MAX_TORRENT_FILE_BYTES,
  parseDirectTorrentUrl,
  registerDirectTorrent,
  resolveDirectTorrentUrl,
  sortTorrentVideoFiles,
} from "../lib/direct-torrent";
import { DIRECT_CATALOG, directPageId, directTorrentId, directUrlId } from "../lib/non-catalog";
import { canPlay, lineCanPlay, playUrlOf } from "../lib/playability";
import { nav, type Route } from "../nav";
import { TorrentOpen } from "../pages/TorrentOpen";
import {
  activeTorrentHandle,
  resetTorrentSettings,
  setActiveTorrentHandle,
  updateTorrentSettings,
} from "../store/torrent";
import { DOUBAN_NETWORK, fakePageMeta, makePlugin, openApp, openMine, RESOLVER_PLUGIN } from "./fixtures";
import { TORRENT_TEST_ROUTE_KEY } from "./torrent-open-harness";

const HASH_A = "08ada5a7a6183aae1e09d831df6748d566095a10";
const HASH_B = "18ada5a7a6183aae1e09d831df6748d566095a11";

function openScreen(route: Route | Route[], options: OpenOptions = {}) {
  return open("./torrent-open-harness.tsx", {
    locale: "en-US",
    ...options,
    storage: {
      [TORRENT_TEST_ROUTE_KEY]: JSON.stringify(route),
      ...(options.storage ?? {}),
    },
  });
}

function makeFile(overrides: Partial<TorrentFileItem> & { idx: number; name: string }): TorrentFileItem {
  return {
    path: overrides.path ?? overrides.name,
    size: overrides.size ?? 1_000_000_000,
    isVideo: overrides.isVideo ?? true,
    ...overrides,
  };
}

function makeInspection(overrides: Partial<TorrentInspection> = {}): TorrentInspection {
  return {
    infoHash: HASH_A,
    name: "Sample Show S01",
    sources: ["tracker:udp://tracker.example:1337/announce"],
    files: [
      makeFile({ idx: 0, name: "Show.S01E01.1080p.mkv", path: "Sample Show S01/Show.S01E01.1080p.mkv" }),
    ],
    defaultFileIdx: 0,
    isPrivate: false,
    ...overrides,
  };
}

/** Asserts that no rendered UI text violates the strict zero-explanatory-copy rule. */
function assertNoExplanatoryCopy(texts: readonly string[]) {
  const forbidden = [
    /\byou can\b/i,
    /\btap to\b/i,
    /\bclick here\b/i,
    /\benter a\b/i,
    /\benter your\b/i,
    /\bpaste a\b/i,
    /\bselect a\b/i,
    /\ballows you\b/i,
    /\bused to\b/i,
    /你可以/,
    /点击此处/,
    /请粘贴/,
    /请选择/,
    /用于播放/,
    /在这里可以/,
  ];
  for (const text of texts) {
    for (const pattern of forbidden) {
      expect(pattern.test(text)).toBe(false);
    }
    expect(text.length).toBeLessThan(120);
  }
}

/** Builds a valid canonical bencoded multi-file `.torrent` binary for real offline Rust inspection. */
function buildSyntheticMultiFileTorrent(opts: {
  name: string;
  files: Array<{ path: string[]; length: number }>;
  announce?: string;
  isPrivate?: boolean;
}): Uint8Array {
  const chunks: Uint8Array[] = [];
  const pushStr = (s: string) => chunks.push(Buffer.from(s, "utf8"));
  const pushBytes = (b: Uint8Array) => {
    pushStr(`${b.byteLength}:`);
    chunks.push(b);
  };
  const pushBStr = (s: string) => pushBytes(Buffer.from(s, "utf8"));
  const pushInt = (n: number) => pushStr(`i${n}e`);

  const totalLen = opts.files.reduce((sum, f) => sum + f.length, 0);
  const pieceLen = 16 * 1024 * 1024;
  const numPieces = Math.max(1, Math.ceil(totalLen / pieceLen));
  const pieces = new Uint8Array(numPieces * 20).fill(0xab);

  pushStr("d");
  if (opts.announce) {
    pushBStr("announce");
    pushBStr(opts.announce);
  }
  pushBStr("info");
  pushStr("d");
  pushBStr("files");
  pushStr("l");
  for (const f of opts.files) {
    pushStr("d");
    pushBStr("length");
    pushInt(f.length);
    pushBStr("path");
    pushStr("l");
    for (const seg of f.path) pushBStr(seg);
    pushStr("e");
    pushStr("e");
  }
  pushStr("e");
  pushBStr("name");
  pushBStr(opts.name);
  pushBStr("piece length");
  pushInt(pieceLen);
  pushBStr("pieces");
  pushBytes(pieces);
  if (opts.isPrivate) {
    pushBStr("private");
    pushInt(1);
  }
  pushStr("e");
  pushStr("e");

  return new Uint8Array(Buffer.concat(chunks));
}

// ---------------------------------------------------------------- 1. Natural sorting & episode title formatting

test("direct-torrent sorting: orders S01E01/E02/E10, 01/2/10, and multi-season directories naturally while dropping non-videos", () => {
  expect(compareNatural("Show.S01E02.mkv", "Show.S01E10.mkv")).toBeLessThan(0);
  expect(compareNatural("E2", "E10")).toBeLessThan(0);
  expect(compareNatural("01", "10")).toBeLessThan(0);
  expect(compareNatural("Season 2", "Season 10")).toBeLessThan(0);

  const unsorted: TorrentFileItem[] = [
    makeFile({ idx: 0, name: "README.txt", path: "Pack/README.txt", size: 2048, isVideo: false }),
    makeFile({ idx: 1, name: "Show.S01E10.1080p.mkv", path: "Pack/Show.S01E10.1080p.mkv", size: 1_800_000_000 }),
    makeFile({ idx: 2, name: "Show.S01E02.1080p.mkv", path: "Pack/Show.S01E02.1080p.mkv", size: 1_500_000_000 }),
    makeFile({ idx: 3, name: "subtitles.srt", path: "Pack/subtitles.srt", size: 50_000, isVideo: false }),
    makeFile({ idx: 4, name: "Show.S01E01.1080p.mkv", path: "Pack/Show.S01E01.1080p.mkv", size: 1_400_000_000 }),
    makeFile({ idx: 5, name: "Show.S02E01.1080p.mkv", path: "Pack/Show.S02E01.1080p.mkv", size: 1_600_000_000 }),
  ];

  const sorted = sortTorrentVideoFiles(unsorted);
  expect(sorted.map((f) => f.idx)).toEqual([4, 2, 1, 5]);
  expect(sorted.map((f) => formatTorrentEpisodeTitle(f, sorted))).toEqual([
    "Show.S01E01.1080p",
    "Show.S01E02.1080p",
    "Show.S01E10.1080p",
    "Show.S02E01.1080p",
  ]);

  // Multi-season folder pack with identical basenames disambiguates cleanly with parent directory.
  const multiSeason: TorrentFileItem[] = [
    makeFile({ idx: 10, name: "10.mkv", path: "Show/Season 1/10.mkv", size: 900_000_000 }),
    makeFile({ idx: 2, name: "01.mkv", path: "Show/Season 10/01.mkv", size: 950_000_000 }),
    makeFile({ idx: 1, name: "02.mkv", path: "Show/Season 1/02.mkv", size: 850_000_000 }),
    makeFile({ idx: 0, name: "01.mkv", path: "Show/Season 1/01.mkv", size: 800_000_000 }),
    makeFile({ idx: 3, name: "01.mkv", path: "Show/Season 2/01.mkv", size: 820_000_000 }),
  ];
  const sortedSeasons = sortTorrentVideoFiles(multiSeason);
  expect(sortedSeasons.map((f) => f.path)).toEqual([
    "Show/Season 1/01.mkv",
    "Show/Season 1/02.mkv",
    "Show/Season 1/10.mkv",
    "Show/Season 2/01.mkv",
    "Show/Season 10/01.mkv",
  ]);
  expect(formatTorrentEpisodeTitle(sortedSeasons[0], sortedSeasons)).toBe("Season 1 / 01");
  expect(formatTorrentEpisodeTitle(sortedSeasons[3], sortedSeasons)).toBe("Season 2 / 01");
  expect(formatTorrentEpisodeTitle(sortedSeasons[1], sortedSeasons)).toBe("02");
  expect(formatTorrentFileCaption(sortedSeasons[0], "Show")).toBe("Season 1 · 763 MB");
});

// ---------------------------------------------------------------- 2. URL codec, LRU registry, buildDirectTorrentRoute, and lib/playability.ts

test("direct-torrent codec, bounded LRU registry, playability resolution, abort cancellation, and private-external error", async () => {
  setLocale("en-US");
  clearDirectTorrentRegistry();
  resetTorrentSettings();
  setActiveTorrentHandle(null);

  const origConfigure = Torrent.configure;
  const origStartStream = Torrent.startStream;
  const origStats = Torrent.stats;
  const origStop = Torrent.stop;
  const origCancel = Torrent.cancel;

  const startCalls: Array<{ req: Record<string, unknown>; token: string | null | undefined }> = [];
  const stoppedIds: string[] = [];
  const cancelledTokens: string[] = [];
  let configureCalls = 0;

  const torrentMut = Torrent as unknown as Record<string, unknown>;
  torrentMut.configure = async () => {
    configureCalls += 1;
  };
  torrentMut.stats = async () => null;
  torrentMut.stop = async (handleId: string) => {
    stoppedIds.push(handleId);
  };
  torrentMut.cancel = (token: string) => {
    cancelledTokens.push(token);
  };
  torrentMut.startStream = async (req: Record<string, unknown>, token?: string | null): Promise<StreamHandle> => {
    startCalls.push({ req, token });
    return {
      handleId: `h-${startCalls.length}`,
      url: `http://127.0.0.1:41234/tok/${req.fileIdx}/video.mkv`,
      fileIdx: Number(req.fileIdx ?? 0),
      fileName: String(req.filename ?? "video.mkv"),
      fileSize: 1_200_000_000,
      mode: req.mode as "embedded" | "external",
    };
  };

  try {
    // Scheme helpers & strict validation.
    expect(isMagnetUri("MAGNET:?xt=urn:btih:abc")).toBe(true);
    expect(isMagnetUri("https://example.com")).toBe(false);

    const formatted = formatDirectTorrentUrl(HASH_A.toUpperCase(), 3);
    expect(formatted).toBe(`${DIRECT_TORRENT_SCHEME}${HASH_A}/3`);
    expect(isDirectTorrentUrl(formatted)).toBe(true);
    expect(isDirectTorrentUrl("https://cdn.example/video.mp4")).toBe(false);
    expect(parseDirectTorrentUrl(formatted)).toEqual({ infoHash: HASH_A, fileIdx: 3 });

    for (const bad of [
      "",
      "https://example.com/0",
      "ntv-torrent://short/0",
      `ntv-torrent://${HASH_A}`,
      `ntv-torrent://${HASH_A}/-1`,
      `ntv-torrent://${HASH_A}/0/extra`,
      `ntv-torrent://${HASH_A}/abc`,
    ]) {
      expect(parseDirectTorrentUrl(bad)).toBeNull();
    }
    expect(() => formatDirectTorrentUrl("bad-hash", 0)).toThrow();
    expect(() => formatDirectTorrentUrl(HASH_A, -1)).toThrow();

    // Bounded LRU eviction honors capacity and promotes recently read entries.
    for (let i = 0; i < MAX_DIRECT_TORRENT_SESSIONS + 2; i++) {
      const hex = i.toString(16).padStart(40, "0");
      registerDirectTorrent(makeInspection({ infoHash: hex, name: `Pack ${i}` }));
      // Promote entry 0 right before eviction occurs.
      if (i === MAX_DIRECT_TORRENT_SESSIONS - 1) {
        expect(getDirectTorrent("0".repeat(40))?.name).toBe("Pack 0");
      }
    }
    expect(getDirectTorrent("0".repeat(40))?.name).toBe("Pack 0");
    expect(getDirectTorrent((1).toString(16).padStart(40, "0"))).toBeNull();

    // buildDirectTorrentRoute builds a naturally sorted season-pack Player route starting at requested fileIdx.
    clearDirectTorrentRegistry();
    const pack = makeInspection({
      infoHash: HASH_A,
      name: "Season Pack",
      sources: ["tracker:udp://t1.example:80/announce"],
      files: [
        makeFile({ idx: 5, name: "Show.S01E10.mkv" }),
        makeFile({ idx: 1, name: "Show.S01E01.mkv" }),
        makeFile({ idx: 3, name: "Show.S01E02.mkv" }),
        makeFile({ idx: 0, name: "notes.nfo", isVideo: false }),
      ],
      defaultFileIdx: 1,
    });
    const route = buildDirectTorrentRoute(pack, 3, "dGVzdA==");
    expect(route.name).toBe("player");
    expect(route.media.catalog).toBe(DIRECT_CATALOG);
    expect(route.media.id).toBe(directTorrentId(HASH_A));
    expect(route.instance).toBe("torrent");
    expect(route.line).toBe(0);
    expect(route.episode).toBe(1);
    expect(route.lines).toHaveLength(1);
    expect(lineCanPlay(route.lines[0])).toBe(true);
    expect(route.lines[0].episodes.map((e) => ({ name: e.name, url: e.url, resolve: e.resolve }))).toEqual([
      { name: "Show.S01E01", url: `ntv-torrent://${HASH_A}/1`, resolve: true },
      { name: "Show.S01E02", url: `ntv-torrent://${HASH_A}/3`, resolve: true },
      { name: "Show.S01E10", url: `ntv-torrent://${HASH_A}/5`, resolve: true },
    ]);

    // canPlay recognizes valid ntv-torrent:// URLs even if resolve is false, while preserving standard episodes.
    const directEp: Episode = {
      name: "Direct",
      url: `ntv-torrent://${HASH_A}/1`,
      playable: false,
      resolve: false,
      headers: {},
      connections: 1,
      subtitles: [],
    };
    expect(canPlay(directEp)).toBe(true);

    // playUrlOf intercepts ntv-torrent:// and resolves via Torrent.startStream + updates activeTorrentHandle.
    const media1 = await playUrlOf(route.lines[0].episodes[1], "torrent");
    expect(configureCalls).toBe(1);
    expect(media1).toMatchObject({
      url: "http://127.0.0.1:41234/tok/3/video.mkv",
      headers: {},
      key: `torrent:${HASH_A}:3`,
      subtitles: [],
      connections: 1,
      renewable: false,
    });
    expect(activeTorrentHandle()?.handleId).toBe("h-1");
    expect(startCalls[0].req).toMatchObject({
      mode: "embedded",
      infoHash: HASH_A,
      fileIdx: 3,
      sources: ["tracker:udp://t1.example:80/announce"],
      filename: "Show.S01E02.mkv",
      torrentBytesBase64: "dGVzdA==",
    });

    // Switching to another episode in the same pack starts the new handle and revokes the previous handle cleanly.
    const media2 = await playUrlOf(route.lines[0].episodes[2], "torrent");
    expect(media2.key).toBe(`torrent:${HASH_A}:5`);
    expect(activeTorrentHandle()?.handleId).toBe("h-2");
    expect(stoppedIds).toContain("h-1");

    // Standard playable HTTP episodes are untouched by direct-torrent interception.
    const httpEp: Episode = {
      name: "HTTP Ep",
      url: "https://cdn.example/movie.m3u8",
      playable: true,
      resolve: false,
      headers: { Referer: "https://cdn.example" },
      key: "http-key",
      connections: 2,
      subtitles: [],
    };
    const httpMedia = await playUrlOf(httpEp, "cms-a");
    expect(httpMedia).toMatchObject({
      url: "https://cdn.example/movie.m3u8",
      headers: { Referer: "https://cdn.example" },
      key: "http-key",
      connections: 2,
      renewable: false,
    });

    // Private torrent under External mode rejects with localized `torrent.unsupportedExternalPrivate` without calling startStream.
    registerDirectTorrent(
      makeInspection({
        infoHash: HASH_B,
        name: "Private Release",
        isPrivate: true,
        files: [makeFile({ idx: 0, name: "Private.Movie.mkv" })],
      }),
    );
    updateTorrentSettings({ mode: "external", externalServerUrl: "http://127.0.0.1:11470" });
    const countBeforePrivate = startCalls.length;
    let privateErrEn = "";
    try {
      await resolveDirectTorrentUrl(`ntv-torrent://${HASH_B}/0`);
    } catch (err) {
      privateErrEn = err instanceof Error ? err.message : String(err);
    }
    expect(privateErrEn).toBe("Private torrents require embedded mode");
    expect(startCalls.length).toBe(countBeforePrivate);

    setLocale("zh-CN");
    let privateErrZh = "";
    try {
      await resolveDirectTorrentUrl(`ntv-torrent://${HASH_B}/0`);
    } catch (err) {
      privateErrZh = err instanceof Error ? err.message : String(err);
    }
    expect(privateErrZh).toBe("私有种子需使用内置模式");
    setLocale("en-US");

    // Private torrent under Embedded mode works cleanly.
    updateTorrentSettings({ mode: "embedded" });
    const privateEmbedded = await resolveDirectTorrentUrl(`ntv-torrent://${HASH_B}/0`, "custom-tok");
    expect(privateEmbedded.key).toBe(`torrent:${HASH_B}:0`);
    expect(startCalls[startCalls.length - 1].token).toBe("custom-tok");

    // AbortSignal cancels in-flight Torrent.startStream and stops any late-resolving orphaned handle.
    let resolveDelayed!: (handle: StreamHandle) => void;
    torrentMut.startStream = () =>
      new Promise<StreamHandle>((resolve) => {
        resolveDelayed = resolve;
      });
    const controller = new AbortController();
    const pending = playUrlOf(route.lines[0].episodes[0], "torrent", controller.signal);
    await new Promise((r) => setTimeout(r, 10));
    controller.abort();
    expect(cancelledTokens.length).toBe(1);
    expect(cancelledTokens[0]).toMatch(/^direct-torrent:/);

    resolveDelayed({
      handleId: "h-orphan",
      url: "http://127.0.0.1:41234/tok/1/orphan.mkv",
      fileIdx: 1,
      fileName: "Show.S01E01.mkv",
      fileSize: 1_000_000,
      mode: "embedded",
    });
    let abortErr = "";
    try {
      await pending;
    } catch (err) {
      abortErr = err instanceof Error ? err.message : String(err);
    }
    expect(abortErr).toBe("Torrent operation was cancelled");
    expect(stoppedIds).toContain("h-orphan");
    expect(activeTorrentHandle()?.handleId).not.toBe("h-orphan");
  } finally {
    torrentMut.configure = origConfigure;
    torrentMut.startStream = origStartStream;
    torrentMut.stats = origStats;
    torrentMut.stop = origStop;
    torrentMut.cancel = origCancel;
    setActiveTorrentHandle(null);
    resetTorrentSettings();
    clearDirectTorrentRegistry();
  }
});

// ---------------------------------------------------------------- 3. TorrentSettings entry -> TorrentOpen invalid source & 0-video Empty state

test("TorrentSettings opens TorrentOpen, validates invalid sources, renders Empty on 0 videos, and complies with zero-explanatory-copy in EN and ZH", async () => {
  const emptyMagnet = `magnet:?xt=urn:btih:${HASH_A}&dn=DocsOnly`;
  const app = await openScreen(
    { name: "torrent-settings" },
    {
      modules: {
        "ntv-torrent": {
          "Torrent.cacheUsage": () => ({ bytes: 0, limitBytes: 2048 * 1024 * 1024, entries: 0 }),
          "Torrent.inspectMagnet": (): TorrentInspection => ({
            infoHash: HASH_A,
            name: "DocsOnly",
            sources: [],
            files: [
              makeFile({ idx: 0, name: "README.txt", size: 1200, isVideo: false }),
              makeFile({ idx: 1, name: "poster.jpg", size: 48_000, isVideo: false }),
            ],
            defaultFileIdx: null,
            isPrivate: false,
          }),
        },
      },
    },
  );

  await app.waitFor("Torrent & P2P");
  await app.waitFor("Open Magnet / Torrent");
  assertNoExplanatoryCopy(app.texts());

  // Navigate from TorrentSettings to TorrentOpen.
  await app.press("Open Magnet / Torrent");
  await app.waitFor("label:Open Link");
  await app.waitFor("role:button[Pick .torrent]");
  await app.waitFor("role:button[Inspect]");
  assertNoExplanatoryCopy(app.texts());

  // Invalid source shows localized invalidSource error without crashing.
  await app.type("label:Open Link", "not-a-valid-source");
  await app.press("role:button[Inspect]");
  await app.waitFor("Invalid magnet link or torrent file");
  assertNoExplanatoryCopy(app.texts());

  // Valid magnet with 0 video files renders Empty state (`No video files`).
  await app.clear("label:Open Link");
  await app.type("label:Open Link", emptyMagnet);
  await app.press("role:button[Inspect]");
  await app.waitFor("No video files");
  assertNoExplanatoryCopy(app.texts());

  // Chinese locale smoke check: zero explanatory copy in zh-CN too.
  const zhApp = await openScreen({ name: "torrent-open" }, { locale: "zh-CN" });
  await zhApp.waitFor("打开链接");
  await zhApp.waitFor("选择 .torrent 文件");
  await zhApp.waitFor("解析");
  assertNoExplanatoryCopy(zhApp.texts());
});

// ---------------------------------------------------------------- 4. Single-video auto-launch via deep link (uri) and filePath

test("TorrentOpen: single-video magnet deep link auto-replaces into Player cleanly without back-looping", async () => {
  const started: Array<Record<string, unknown>> = [];
  const singleMagnet = `magnet:?xt=urn:btih:${HASH_A}&dn=SoloMovie`;

  const app = await openScreen(
    [
      { name: "torrent-settings" },
      { name: "torrent-open", uri: singleMagnet },
    ],
    {
      modules: {
        "ntv-torrent": {
          "Torrent.cacheUsage": () => ({ bytes: 0, limitBytes: 2048 * 1024 * 1024, entries: 0 }),
          "Torrent.configure": () => {},
          "Torrent.inspectMagnet": (): TorrentInspection => ({
            infoHash: HASH_A,
            name: "Solo Movie 2025",
            sources: ["tracker:udp://t.example:1337/announce"],
            files: [
              makeFile({ idx: 0, name: "poster.jpg", size: 40_000, isVideo: false }),
              makeFile({ idx: 1, name: "Solo.Movie.2025.2160p.mkv", size: 4_500_000_000, isVideo: true }),
            ],
            defaultFileIdx: 1,
            isPrivate: false,
          }),
          "Torrent.startStream": (req: Record<string, unknown>): StreamHandle => {
            started.push(req);
            return {
              handleId: "h-solo",
              url: "http://127.0.0.1:41001/tok/1/solo.mkv",
              fileIdx: 1,
              fileName: "Solo.Movie.2025.2160p.mkv",
              fileSize: 4_500_000_000,
              mode: "embedded",
            };
          },
          "Torrent.stats": (): TorrentStats => ({
            state: "streaming",
            progress: 0.2,
            downloadBytesPerSec: 2 * 1024 * 1024,
            uploadBytesPerSec: 0,
            peersLive: 8,
            peersTotal: 20,
            totalBytes: 4_500_000_000,
            downloadedBytes: 900_000_000,
            fileIdx: 1,
            fileName: "Solo.Movie.2025.2160p.mkv",
            error: null,
          }),
          "Torrent.stop": () => {},
        },
      },
    },
  );

  // Auto-launches directly into Player via nav.replace and starts fileIdx 1!
  await app.waitFor("Solo Movie 2025");
  await app.waitFor("Solo.Movie.2025.2160p");
  await app.waitUntil(() => started.length === 1);
  expect(started[0]).toMatchObject({
    mode: "embedded",
    infoHash: HASH_A,
    fileIdx: 1,
    filename: "Solo.Movie.2025.2160p.mkv",
  });

  // Back pops straight to TorrentSettings (proving nav.replace removed TorrentOpen from the stack).
  await app.back();
  await app.waitFor("Torrent & P2P");
});

// ---------------------------------------------------------------- 5. Multi-file season pack picker & episode handoff in Player

test("TorrentOpen: multi-file season pack renders naturally sorted list with sizes, launches tapped episode, and switches episodes in Player", async () => {
  const started: Array<Record<string, unknown>> = [];
  const stopped: string[] = [];

  const packInspection: TorrentInspection = {
    infoHash: HASH_A,
    name: "Space Odyssey S01",
    sources: ["tracker:udp://tracker.space.example:6969/announce"],
    files: [
      makeFile({ idx: 0, name: "info.nfo", path: "Space Odyssey S01/info.nfo", size: 2048, isVideo: false }),
      makeFile({ idx: 4, name: "Space.Odyssey.S01E10.mkv", path: "Space Odyssey S01/Space.Odyssey.S01E10.mkv", size: 2_200_000_000 }),
      makeFile({ idx: 2, name: "Space.Odyssey.S01E02.mkv", path: "Space Odyssey S01/Space.Odyssey.S01E02.mkv", size: 1_500_000_000 }),
      makeFile({ idx: 1, name: "Space.Odyssey.S01E01.mkv", path: "Space Odyssey S01/Space.Odyssey.S01E01.mkv", size: 800 * 1024 * 1024 }),
    ],
    defaultFileIdx: 4,
    isPrivate: false,
  };

  const app = await openScreen(
    { name: "torrent-open", filePath: "/tmp/space-odyssey.torrent" },
    {
      modules: {
        "ntv-torrent": {
          "Torrent.configure": () => {},
          "Torrent.inspectTorrentPath": () => packInspection,
          "Torrent.startStream": (req: Record<string, unknown>): StreamHandle => {
            started.push(req);
            return {
              handleId: `pack-h-${started.length}`,
              url: `http://127.0.0.1:41010/tok/${req.fileIdx}/ep.mkv`,
              fileIdx: Number(req.fileIdx ?? 0),
              fileName: String(req.filename ?? "ep.mkv"),
              fileSize: 1_500_000_000,
              mode: "embedded",
            };
          },
          "Torrent.stats": (): TorrentStats | null => null,
          "Torrent.stop": (handleId: string) => {
            stopped.push(handleId);
          },
        },
      },
    },
  );

  await app.waitFor("Space Odyssey S01");
  await app.waitFor("3 videos");
  await app.waitFor("4 files");
  await app.waitFor("800 MB");
  await app.waitFor("1.4 GB");
  await app.waitFor("2.0 GB");
  assertNoExplanatoryCopy(app.texts());

  // Verify natural ordering in the rendered list (E01 before E02 before E10).
  const rendered = app.texts();
  const idxE01 = rendered.indexOf("Space.Odyssey.S01E01");
  const idxE02 = rendered.indexOf("Space.Odyssey.S01E02");
  const idxE10 = rendered.indexOf("Space.Odyssey.S01E10");
  expect(idxE01).toBeGreaterThan(-1);
  expect(idxE02).toBeGreaterThan(idxE01);
  expect(idxE10).toBeGreaterThan(idxE02);

  // Tap E02 -> pushes Player starting at E02 (`fileIdx: 2`).
  await app.press("Space.Odyssey.S01E02");
  await app.waitUntil(() => started.length === 1);
  expect(started[0]).toMatchObject({ infoHash: HASH_A, fileIdx: 2, filename: "Space.Odyssey.S01E02.mkv" });

  // Switch to E10 inside Player's EpisodePanel -> resolves `ntv-torrent://<hash>/4` and revokes `pack-h-1`.
  await app.waitFor("Space.Odyssey.S01E10");
  await app.press("Space.Odyssey.S01E10");
  await app.waitUntil(() => started.length === 2);
  expect(started[1]).toMatchObject({ infoHash: HASH_A, fileIdx: 4, filename: "Space.Odyssey.S01E10.mkv" });
  expect(stopped).toContain("pack-h-1");
});

// ---------------------------------------------------------------- 6. `.torrent` base64 file picking (real native parser!) + Private under External mode + >16 MiB error

test("TorrentOpen: Picker.pickFiles reads .torrent bytes through native inspectTorrentBytes, warns on Private in External mode, and rejects >16 MiB files", async () => {
  const privateTorrentBytes = buildSyntheticMultiFileTorrent({
    name: "Private Season Pack",
    announce: "https://private.tracker.example/announce",
    isPrivate: true,
    files: [
      { path: ["Ep10.mkv"], length: 1_500_000_000 },
      { path: ["Ep02.mkv"], length: 1_200_000_000 },
    ],
  });
  const expectedBase64 = bytesToBase64(privateTorrentBytes);
  expect(expectedBase64.length).toBeGreaterThan(0);

  let startStreamCalls = 0;

  // Uses the REAL native `Torrent.inspectTorrentBytes` (not mocked!) while mocking `Torrent.startStream` to prove it is never invoked for private+external.
  const app = await openScreen(
    { name: "torrent-open" },
    {
      storage: {
        "ntv.torrent-settings.v1": JSON.stringify({
          mode: "external",
          cacheMaxMb: 2048,
          maxUploadKbps: 512,
          dhtEnabled: true,
          utpEnabled: false,
          externalServerUrl: "http://127.0.0.1:11470",
        }),
      },
      modules: {
        "ntv-torrent": {
          "Torrent.configure": () => {},
          "Torrent.startStream": () => {
            startStreamCalls += 1;
            throw new Error("Should not call startStream for private torrent in external mode");
          },
        },
      },
    },
  );

  await app.waitFor("role:button[Pick .torrent]");

  // 1) Pick a valid private multi-file `.torrent` -> verifies Picker options and real native bencode inspection!
  app.onPick(() => [
    {
      name: "private-pack.torrent",
      type: "application/x-bittorrent",
      data: privateTorrentBytes,
    },
  ]);
  await app.press("role:button[Pick .torrent]");

  await app.waitFor("Private Season Pack");
  await app.waitFor("2 videos");
  await app.waitFor("Private");
  await app.waitFor("Private torrents require embedded mode");
  assertNoExplanatoryCopy(app.texts());

  // Verify Picker.pickFiles options strictly enforce BitTorrent `.torrent` filter and 16 MiB cap.
  const pickReqs = app.picks();
  expect(pickReqs).toHaveLength(1);
  expect(pickReqs[0].filters).toEqual([{ name: "BitTorrent", extensions: ["torrent"] }]);
  expect(pickReqs[0].maxSize).toBe(MAX_TORRENT_FILE_BYTES);

  // Verify natural order (Ep02 before Ep10).
  const texts = app.texts();
  expect(texts.indexOf("Ep02")).toBeGreaterThan(-1);
  expect(texts.indexOf("Ep10")).toBeGreaterThan(texts.indexOf("Ep02"));

  // Tapping Ep02 launches Player which rejects via `resolveDirectTorrentUrl` with localized error and zero `startStream` calls!
  await app.press("Ep02");
  await app.waitUntil(() => app.texts().some((line) => line.includes("Private torrents require embedded mode")));
  expect(startStreamCalls).toBe(0);

  // Return to TorrentOpen and pick an oversized (>16 MiB) `.torrent` -> `tooLarge` surfaces `Torrent file exceeds size limit`!
  await app.back();
  await app.waitFor("role:button[Pick .torrent]");
  app.onPick(() => [
    {
      name: "huge.torrent",
      type: "application/x-bittorrent",
      data: new Uint8Array(MAX_TORRENT_FILE_BYTES + 1),
    },
  ]);
  await app.press("role:button[Pick .torrent]");
  await app.waitFor("Torrent file exceeds size limit");
  assertNoExplanatoryCopy(app.texts());
});

// ---------------------------------------------------------------- 7. Cancellation on unmount during slow `Torrent.inspectMagnet`

test("TorrentOpen: unmounting during slow Torrent.inspectMagnet calls Torrent.cancel and drops late results", async () => {
  const origInspectMagnet = Torrent.inspectMagnet;
  const origCancel = Torrent.cancel;
  const origReplace = nav.replace;
  const origPush = nav.push;

  const cancelled: string[] = [];
  const navigated: Route[] = [];
  let resolveInspect: ((result: TorrentInspection) => void) | null = null;
  let capturedToken: string | null | undefined = null;

  const torrentMut = Torrent as unknown as Record<string, unknown>;
  const navMut = nav as unknown as Record<string, unknown>;
  torrentMut.inspectMagnet = (_uri: string, token?: string | null) => {
    capturedToken = token;
    return new Promise<TorrentInspection>((resolve) => {
      resolveInspect = resolve;
    });
  };
  torrentMut.cancel = (token: string) => {
    cancelled.push(token);
  };
  navMut.replace = (route: Route) => {
    navigated.push(route);
  };
  navMut.push = (route: Route) => {
    navigated.push(route);
  };

  try {
    const unmount = mount(() => (
      <View class="flex-1">
        <TorrentOpen uri={`magnet:?xt=urn:btih:${HASH_A}&dn=SlowPack`} />
      </View>
    ));

    await new Promise((r) => setTimeout(r, 20));
    expect(resolveInspect).not.toBeNull();
    expect(capturedToken).toMatch(/^torrent-open-magnet-/);

    // Unmount while `Torrent.inspectMagnet` is still in flight -> cancels active token immediately!
    unmount();
    expect(cancelled).toEqual([capturedToken]);

    // Late single-video resolution after unmount must be dropped cleanly and NEVER call `nav.replace`!
    resolveInspect!(makeInspection({ name: "Late Single Movie" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(navigated).toHaveLength(0);
  } finally {
    torrentMut.inspectMagnet = origInspectMagnet;
    torrentMut.cancel = origCancel;
    navMut.replace = origReplace;
    navMut.push = origPush;
  }
});

// ---------------------------------------------------------------- 8. Mine -> Open Link + direct video URL inspection, Play, Details, and 1-tap Favorite

test("TorrentOpen: Mine entry opens direct video URL preview, toggles 1-tap Favorite under catalog='direct', plays, and opens MediaDetail", async () => {
  const directUrl = "https://cdn.example/videos/Ocean.2025.m3u8";
  const pageMeta = fakePageMeta();

  const app = await openApp({
    locale: "en-US",
    network: DOUBAN_NETWORK,
    modules: {
      "ntv-native": pageMeta.module,
    },
  });

  await openMine(app, "Open Link");
  await app.waitFor("label:Open Link");
  await app.type("label:Open Link", directUrl);
  await app.press("role:button[Inspect]");

  await app.waitFor("Ocean.2025");
  await app.waitFor("Direct");
  await app.waitFor("role:button[Play]");
  await app.waitFor("role:button[Details]");
  await app.waitFor("role:button[Favorite]");
  expect(app.enabled("role:button[Play]")).toBe(true);
  assertNoExplanatoryCopy(app.texts());

  // 1-tap Favorite saves under catalog="direct" with self-contained `url:` ID.
  await app.press("role:button[Favorite]");
  await app.waitFor("role:button[Favorited]");
  await app.waitUntil(() => {
    const raw = app.storage()["ntv.favorites.v3"];
    if (!raw) return false;
    const list = JSON.parse(raw) as Array<{ media: { catalog: string; id: string; title: string } }>;
    return list.some(
      (f) => f.media.catalog === DIRECT_CATALOG && f.media.id === directUrlId(directUrl) && f.media.title === "Ocean.2025",
    );
  });

  // Play launches Player cleanly and back returns to preview card.
  await app.press("role:button[Play]");
  await app.waitFor("role:button[Details]", { state: "gone" });
  await app.waitFor("Ocean.2025");
  await app.back();
  await app.waitFor("role:button[Details]");

  // Details pushes non-catalog MediaDetail with Favorite already active.
  await app.press("role:button[Details]");
  await app.waitFor("role:button[Remove from favorites]");
  await app.waitFor("Ocean.2025");
  assertNoExplanatoryCopy(app.texts());
});

// ---------------------------------------------------------------- 9. HTML web page inspection (`og:title`/`og:image`, resolver streams, error/unresolvable state, 1-tap Favorite, and unmount cancellation)

const THROWING_RESOLVER = makePlugin({
  id: "broken-resolver",
  name: "Broken Resolver",
  provides: "resolver",
  hosts: "broken.example",
  meta: ["// @match broken.example"],
  body: [
    "export const resolver = {",
    '  resolve() { throw new Error("Resolver HTTP 503"); },',
    "};",
  ],
});

test("TorrentOpen: HTML web page inspection displays og:title/og:image, resolver badge, error/unresolvable states, 1-tap Favorite, and cancels on unmount", async () => {
  const resolvedPageUrl = "https://v.share.example/share/1";
  const unresolvedPageUrl = "https://unknown.example/watch/77";
  const errorPageUrl = "https://broken.example/video/9";

  const pageMeta = fakePageMeta({
    pages: {
      [resolvedPageUrl]: {
        isHtml: true,
        contentType: "text/html",
        title: "Indie Short Film",
        image: "https://img.share.example/cover.jpg",
      },
      [unresolvedPageUrl]: {
        isHtml: true,
        contentType: "text/html",
        title: "Preview Only Page",
        image: "https://img.unknown.example/thumb.jpg",
      },
      [errorPageUrl]: {
        isHtml: true,
        contentType: "text/html",
        title: "Broken Stream Page",
        image: null,
      },
    },
  });

  const app = await openApp({
    locale: "en-US",
    storage: {
      "ntv.plugins.v1": JSON.stringify([
        { url: null, source: RESOLVER_PLUGIN, addedAt: 1, checkedAt: 0, pendingVersion: null },
        { url: null, source: THROWING_RESOLVER, addedAt: 2, checkedAt: 0, pendingVersion: null },
      ]),
    },
    network: {
      ...DOUBAN_NETWORK,
      "POST https://api.share.example/parse": {
        body: { m3u8: "https://cdn.share.example/hls/master.m3u8" },
      },
    },
    modules: {
      "ntv-native": pageMeta.module,
    },
  });

  await openMine(app, "Open Link");
  await app.waitFor("label:Open Link");

  // 1) Resolved HTML web page: shows og:title, Web + resolver badges, enabled Play, and 1-tap Favorite.
  await app.type("label:Open Link", resolvedPageUrl);
  await app.press("role:button[Inspect]");
  await app.waitFor("Indie Short Film");
  await app.waitFor("Web");
  await app.waitFor("示例解析");
  expect(app.enabled("role:button[Play]")).toBe(true);
  assertNoExplanatoryCopy(app.texts());

  await app.press("role:button[Favorite]");
  await app.waitFor("role:button[Favorited]");
  await app.waitUntil(() => {
    const raw = app.storage()["ntv.favorites.v3"];
    if (!raw) return false;
    const list = JSON.parse(raw) as Array<{ media: { catalog: string; id: string; title: string; poster: string | null } }>;
    return list.some(
      (f) =>
        f.media.catalog === DIRECT_CATALOG &&
        f.media.id === directPageId(resolvedPageUrl) &&
        f.media.title === "Indie Short Film" &&
        f.media.poster === "https://img.share.example/cover.jpg",
    );
  });

  // Play launches Player cleanly with resolved stream.
  await app.press("role:button[Play]");
  await app.waitFor("role:button[Details]", { state: "gone" });
  await app.waitFor("Indie Short Film");
  await app.back();
  await app.waitFor("role:button[Details]");

  // 2) HTML web page without any matching resolver: shows preview + no_resolver status, Play disabled, Favorite still enabled.
  await app.clear("label:Open Link");
  await app.type("label:Open Link", unresolvedPageUrl);
  await app.press("role:button[Inspect]");
  await app.waitFor("Preview Only Page");
  await app.waitFor("No plugin can resolve this address");
  expect(app.enabled("role:button[Play]")).toBe(false);
  await app.press("role:button[Favorite]");
  await app.waitFor("role:button[Favorited]");
  assertNoExplanatoryCopy(app.texts());

  // 3) HTML web page whose resolver throws: preserves preview metadata and surfaces resolver error cleanly.
  await app.clear("label:Open Link");
  await app.type("label:Open Link", errorPageUrl);
  await app.press("role:button[Inspect]");
  await app.waitFor("Broken Stream Page");
  await app.waitUntil(() => app.texts().some((line) => line.includes("Resolver HTTP 503")));
  expect(app.enabled("role:button[Play]")).toBe(false);
  assertNoExplanatoryCopy(app.texts());

  // 4) Unmounting during slow direct-link inspection cancels Resolvers.fetchPageMeta cleanly.
  const origFetchPageMeta = Resolvers.fetchPageMeta;
  const origCancel = Resolvers.cancel;
  const cancelledMeta: string[] = [];
  let capturedMetaToken: string | null | undefined = null;
  const resolversMut = Resolvers as unknown as Record<string, unknown>;
  resolversMut.fetchPageMeta = (_url: string, token?: string | null) => {
    capturedMetaToken = token;
    return new Promise<PageMeta>(() => {});
  };
  resolversMut.cancel = (token: string) => {
    cancelledMeta.push(token);
  };
  try {
    const unmount = mount(() => (
      <View class="flex-1">
        <TorrentOpen uri="https://slow.example/watch/1" />
      </View>
    ));
    await new Promise((r) => setTimeout(r, 20));
    expect(capturedMetaToken).toMatch(/^direct-link-/);
    unmount();
    expect(cancelledMeta).toEqual([capturedMetaToken]);
  } finally {
    resolversMut.fetchPageMeta = origFetchPageMeta;
    resolversMut.cancel = origCancel;
  }
});
