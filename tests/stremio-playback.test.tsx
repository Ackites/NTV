// Headless integration and unit tests for Wave 2b-3 (`stremio-playback-ui`):
// - Stremio `meta` detail resolution + cross-addon fallback (Cyberflix catalog -> Cinemeta meta)
// - Dual `NTV.Source` + Stremio stream fan-out without blocking each other
// - TMDB `showIds.imdb` + `tmdb:` candidate list & Douban cached IMDb resolution
// - `StreamPicker` progressive grouped rendering, disabled `nzb`/`archive` rows, and zero explanatory copy
// - `externalUrl` / `ytId` dispatch via `openUrl` + strict validation
// - P2P `Torrent.startStream` + live `TorrentHud` pill + unmount `stopActiveTorrent`
// - Live TV `defaultVideoId` 1-tap play + LIVE badge + zero watch-progress history writes
// - `bingeGroup` auto-next episode switching + fallback to in-player `StreamPicker`
// - Runtime Stremio subtitle initial fetch + async `onVideoHash` -> `addSubtitles` deduplicated injection
import { mount, View } from "nsh";
import { expect, test } from "nsh/test";
import type { MediaDetail, StremioManifest, StremioMetaDetail, StremioStream } from "ntv-native";
import type { MediaSubtitle } from "ntv-player";
import { type StreamHandle, Torrent, type TorrentStats } from "ntv-torrent";
import { createPlaybackController } from "../components/playback/controller";
import { formatTorrentHudText, formatTorrentSpeed } from "../components/stremio/TorrentHud";
import { matchTargetOf } from "../lib/match/target";
import {
  buildStremioMediaDetailResult,
  formatStremioVideoLabel,
  nextVideoInMeta,
  videosForSeason,
} from "../lib/stremio-meta";
import {
  launchStremioStream,
  resolveStremioTarget,
  stremioStreamIdentity,
} from "../lib/stremio-playback";
import { createStremioSubtitleLoader } from "../lib/stremio-subtitles";
import { nav, type StremioPlayerContext } from "../nav";
import { clearImdbCache, imdbBridgeKey, setCachedImdbId } from "../store/imdb-cache";
import { clearStremioAddons, type StremioAddonInstance } from "../store/stremio";
import { activeTorrentHandle } from "../store/torrent";
import {
  cmsInstances,
  cmsWith,
  DOUBAN_NETWORK,
  historyEntry,
  historyStorage,
  openApp,
  openShawshank,
  SITE_A,
} from "./fixtures";

function makeAddonInstance(
  instanceId: string,
  transportUrl: string,
  manifestOverrides: Partial<StremioManifest>,
  order = 0,
): StremioAddonInstance {
  const manifest: StremioManifest = {
    id: `test.${instanceId}`,
    version: "1.0.0",
    name: instanceId,
    description: null,
    logo: null,
    background: null,
    types: ["movie", "series"],
    resources: [],
    catalogs: [],
    addonCatalogs: [],
    idPrefixes: ["tt"],
    behaviorHints: { adult: false, p2p: false, configurable: false, configurationRequired: false },
    config: [],
    ...manifestOverrides,
  };
  return {
    instanceId,
    transportUrl,
    redactedUrl: transportUrl,
    configureUrl: null,
    manifest,
    enabled: true,
    order,
    installedAt: 1,
    updatedAt: 1,
  };
}

function stremioStorage(addons: StremioAddonInstance[], extra: Record<string, string> = {}) {
  return {
    "ntv.stremio-addons.v1": JSON.stringify(addons),
    ...extra,
  };
}

function makeStream(overrides: Partial<StremioStream> = {}): StremioStream {
  return {
    kind: "url",
    unsupportedReason: null,
    name: "Direct",
    title: "1080p",
    url: "https://cdn.example/video.mp4",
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
    filename: null,
    countryWhitelist: [],
    quality: "1080p",
    sizeLabel: null,
    seeders: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------- 1. Pure domain unit tests

test("stremio-meta & target: maps seasons/videos/inline streams, preserves TMDB showIds.imdb + tmdb:, and resolves Douban cached IMDb", async () => {
  clearImdbCache();
  clearStremioAddons();
  try {
    const rawMeta: StremioMetaDetail = {
      id: "tt0903747",
      type: "series",
      defaultVideoId: null,
      links: [],
      trailers: [],
      trailerStreams: [],
      releaseInfo: "2008-2013",
      website: null,
      cacheMaxAge: 3600,
      videos: [
        {
          id: "tt0903747:1:2",
          title: "Cat's in the Bag...",
          season: 1,
          episode: 2,
          released: "2008-01-27T00:00:00.000Z",
          overview: null,
          thumbnail: null,
          streams: [],
        },
        {
          id: "tt0903747:1:1",
          title: "Pilot",
          season: 1,
          episode: 1,
          released: "2008-01-20T00:00:00.000Z",
          overview: null,
          thumbnail: null,
          streams: [makeStream({ name: "Inline", url: "https://inline.example/s1e1.mp4" })],
        },
        {
          id: "tt0903747:2:1",
          title: "Seven Thirty-Seven",
          season: 2,
          episode: 1,
          released: "2009-03-08T00:00:00.000Z",
          overview: null,
          thumbnail: null,
          streams: [],
        },
        {
          id: "tt0903747:0:1",
          title: "Special",
          season: 0,
          episode: 1,
          released: "2009-02-17T00:00:00.000Z",
          overview: null,
          thumbnail: null,
          streams: [],
        },
      ],
      detail: {
        media: {
          id: "series/tt0903747",
          kind: "tv",
          title: "Breaking Bad",
          originalTitle: null,
          year: "2008",
          rating: 9.5,
          poster: null,
          backdrop: null,
          logo: null,
          subtitle: null,
          overview: "A chemistry teacher turns to making meth.",
        },
        genres: ["Drama"],
        countries: ["USA"],
        runtime: "47 min",
        episodeCount: 4,
        directors: [],
        cast: [],
        backdrops: [],
        aliases: [],
        ids: { imdb: "tt0903747", stremio: "tt0903747" },
        seasons: [],
        sections: [],
      },
    };

    const addon = makeAddonInstance("cinemeta", "https://cinemeta.example/manifest.json", { name: "Cinemeta" });
    const wrapped = buildStremioMediaDetailResult(rawMeta, addon);

    // Derives positive seasons cleanly (dropping season 0 specials) and populates fast lookup maps.
    expect(wrapped.detail.seasons.map((s) => ({ n: s.number, c: s.episodeCount, y: s.year }))).toEqual([
      { n: 1, c: 2, y: "2008" },
      { n: 2, c: 1, y: "2009" },
    ]);
    expect(wrapped.videoBySeasonEpisode.get("1:1")?.id).toBe("tt0903747:1:1");
    expect(wrapped.inlineStreamsByVideoId.get("tt0903747:1:1")?.length).toBe(1);

    // videosForSeason sorts ascending by episode number even if addon returned out-of-order.
    const s1 = videosForSeason(wrapped, 1);
    expect(s1.map((v) => v.id)).toEqual(["tt0903747:1:1", "tt0903747:1:2"]);
    expect(formatStremioVideoLabel(s1[0])).toBe("E1 · Pilot");

    // nextVideoInMeta advances within season and across season boundary, skipping season 0 specials.
    expect(nextVideoInMeta(wrapped, "tt0903747:1:1", 1, 1)?.id).toBe("tt0903747:1:2");
    expect(nextVideoInMeta(wrapped, "tt0903747:1:2", 1, 2)?.id).toBe("tt0903747:2:1");
    expect(nextVideoInMeta(wrapped, "tt0903747:2:1", 2, 1)).toBeNull();

    // Stremio target resolves exact videoId and inline streams.
    const stremioTarget = await resolveStremioTarget("stremio:cinemeta", "series/tt0903747", wrapped, 1, 1);
    expect(stremioTarget).toMatchObject({
      type: "series",
      videoId: "tt0903747:1:1",
      showId: "tt0903747",
      season: 1,
      episode: 1,
    });
    expect(stremioTarget?.inlineStreams?.length).toBe(1);

    // TMDB multi-season MatchTarget clears `ids` for Chinese CMS matching but preserves `showIds.imdb` + `tmdb:`.
    const tmdbDetail: MediaDetail = {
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
      genres: [],
      countries: [],
      runtime: null,
      episodeCount: 73,
      directors: [],
      cast: [],
      backdrops: [],
      aliases: [],
      ids: { imdb: "tt0944947", tmdb: "1399" },
      seasons: [
        { number: 1, title: "S1", year: "2011", episodeCount: 10, poster: null },
        { number: 2, title: "S2", year: "2012", episodeCount: 10, poster: null },
      ],
      sections: [],
    };
    const season2Target = matchTargetOf(tmdbDetail, tmdbDetail.seasons[1]);
    expect(season2Target.ids).toEqual({});
    const tmdbResolved = await resolveStremioTarget("tmdb", "tv/1399", season2Target, 2, 4);
    expect(tmdbResolved).toMatchObject({
      type: "series",
      videoId: "tt0944947:2:4",
      showId: "tt0944947",
      candidates: [
        { type: "series", videoId: "tt0944947:2:4" },
        { type: "series", videoId: "tmdb:1399:2:4" },
      ],
    });

    // Douban item resolves via cached IMDb bridge (`resolveCachedImdbId`).
    setCachedImdbId(imdbBridgeKey("douban", "movie/1292052"), "tt0111161");
    const doubanDetail: MediaDetail = {
      ...tmdbDetail,
      media: { ...tmdbDetail.media, id: "movie/1292052", kind: "movie", title: "肖申克的救赎", originalTitle: "The Shawshank Redemption", year: "1994" },
      ids: { douban: "1292052" },
      seasons: [],
    };
    const doubanResolved = await resolveStremioTarget("douban", "movie/1292052", doubanDetail);
    expect(doubanResolved).toMatchObject({
      type: "movie",
      videoId: "tt0111161",
      showId: "tt0111161",
      candidates: [{ type: "movie", videoId: "tt0111161" }],
    });

    // Validation guards on launchStremioStream: rejects invalid ytId, non-HTTP externalUrl, and unsupported streams.
    const dummyMedia = { catalog: "douban", id: "movie/1292052", title: "Shawshank", poster: null, backdrop: null, year: "1994", rating: 9.7 };
    const badYt = await launchStremioStream({
      stream: makeStream({ kind: "youtube", ytId: "../bad?x=1", url: null }),
      target: doubanResolved!,
      media: dummyMedia,
      navigate: "none",
    });
    expect(badYt.action).toBe("error");

    const badExt = await launchStremioStream({
      stream: makeStream({ kind: "external", externalUrl: "javascript:alert(1)", url: null }),
      target: doubanResolved!,
      media: dummyMedia,
      navigate: "none",
    });
    expect(badExt.action).toBe("error");

    const unsupported = await launchStremioStream({
      stream: makeStream({ kind: "unsupported", unsupportedReason: "nzb", url: null }),
      target: doubanResolved!,
      media: dummyMedia,
      navigate: "none",
    });
    expect(unsupported.action).toBe("error");

    const badScheme = await launchStremioStream({
      stream: makeStream({ kind: "url", url: "smb://nas.local/share/movie.mkv" }),
      target: doubanResolved!,
      media: dummyMedia,
      navigate: "none",
    });
    expect(badScheme.action).toBe("error");

    // TorrentHud pure formatters cover all 5 states cleanly with zero prose.
    const baseStats: TorrentStats = {
      state: "streaming",
      progress: 0.42,
      downloadBytesPerSec: Math.round(6.4 * 1024 * 1024),
      uploadBytesPerSec: 0,
      peersLive: 14,
      peersTotal: 30,
      totalBytes: 1_000_000_000,
      downloadedBytes: 420_000_000,
      fileIdx: 0,
      fileName: "movie.mkv",
      error: null,
    };
    expect(formatTorrentSpeed(0)).toBe("0.0 MB/s");
    expect(formatTorrentHudText(baseStats)).toBe("14 · 6.4 MB/s");
    expect(formatTorrentHudText({ ...baseStats, state: "buffering", peersLive: 0, downloadBytesPerSec: 0 })).toBe("42% · 0.0 MB/s");
    expect(formatTorrentHudText({ ...baseStats, state: "paused" })).toContain("42%");
    expect(formatTorrentHudText({ ...baseStats, state: "error", error: "Timeout" })).toBe("Timeout");
    expect(stremioStreamIdentity("a1", makeStream({ kind: "torrent", infoHash: "a".repeat(40), fileIdx: 2 }))).toBe(
      `a1|torrent|${"a".repeat(40)}:2`,
    );
  } finally {
    clearImdbCache();
    clearStremioAddons();
  }
});

// ---------------------------------------------------------------- 2. Async onVideoHash -> addSubtitles injection + dedup

test("stremio-subtitles: initial fetch + async onVideoHash injects deduplicated isolated subtitles and cancels stale episodes", async () => {
  const commands: Array<{ name: string; arg: MediaSubtitle[] }> = [];
  const fakePlayer = {
    command: (name: string, arg?: unknown) => {
      commands.push({ name, arg: arg as MediaSubtitle[] });
    },
  };

  const calls: Array<{ videoId: string; videoHash?: string | null; videoSize?: number | null; filename?: string | null }> = [];
  const releaseBox: { fn: ((subs: MediaSubtitle[]) => void) | null } = { fn: null };

  const loader = createStremioSubtitleLoader(
    () => fakePlayer,
    async (ctx, extras) => {
      calls.push({
        videoId: ctx.videoId,
        videoHash: extras?.videoHash ?? null,
        videoSize: extras?.videoSize ?? null,
        filename: extras?.filename ?? null,
      });
      if (ctx.videoId === "tt-stale") {
        return new Promise<MediaSubtitle[]>((resolve) => {
          releaseBox.fn = resolve;
        });
      }
      if (extras?.videoHash) {
        return [
          // Duplicate URL from initial fetch must be dropped before `addSubtitles`.
          { url: "https://subs.example/en-1.srt", name: null, language: "eng", format: "auto", headers: null, isolateHeaders: true },
          { url: "https://subs.example/zh-hash.srt", name: null, language: "zhs", format: "auto", headers: null, isolateHeaders: true },
        ];
      }
      return [
        { url: "https://subs.example/en-1.srt", name: null, language: "eng", format: "auto", headers: null, isolateHeaders: true },
      ];
    },
  );

  const ctx1: StremioPlayerContext = {
    type: "movie",
    videoId: "tt0111161",
    showId: "tt0111161",
    filename: "Shawshank.1994.1080p.mkv",
    videoSize: 4_200_000_000,
  };

  // Phase 1: initial playback-start fetch uses filename + videoSize before videoHash arrives.
  await loader.start(ctx1);
  expect(calls[0]).toEqual({
    videoId: "tt0111161",
    videoHash: null,
    videoSize: 4_200_000_000,
    filename: "Shawshank.1994.1080p.mkv",
  });
  expect(commands).toHaveLength(1);
  expect(commands[0].name).toBe("addSubtitles");
  expect(commands[0].arg).toEqual([
    { url: "https://subs.example/en-1.srt", name: null, language: "eng", format: "auto", headers: null, isolateHeaders: true },
  ]);

  // Phase 2: async `onVideoHash` fires -> re-queries with hash & size, pushing ONLY the new non-duplicate URL.
  await loader.onVideoHash("8e245d9679d31e12", 4_200_000_128);
  expect(calls[1]).toEqual({
    videoId: "tt0111161",
    videoHash: "8e245d9679d31e12",
    videoSize: 4_200_000_128,
    filename: "Shawshank.1994.1080p.mkv",
  });
  expect(commands).toHaveLength(2);
  expect(commands[1].arg).toEqual([
    { url: "https://subs.example/zh-hash.srt", name: null, language: "zhs", format: "auto", headers: null, isolateHeaders: true },
  ]);

  // Phase 3: switching episodes aborts & drops late responses from the superseded episode.
  const stalePromise = loader.start({ type: "series", videoId: "tt-stale", showId: "tt-stale" });
  await loader.start({ type: "series", videoId: "tt-next", showId: "tt-next" });
  releaseBox.fn?.([{ url: "https://subs.example/stale.srt", name: null, language: "eng", format: "auto", headers: null, isolateHeaders: true }]);
  await stalePromise;
  expect(commands.flatMap((c) => c.arg.map((s) => s.url))).not.toContain("https://subs.example/stale.srt");
  loader.dispose();
});

// ---------------------------------------------------------------- 3. Headless App E2E: Stremio meta cross-addon fallback + EpisodeRows + StreamPicker + P2P TorrentHud + unmount stop + bingeGroup auto-next

test("Stremio meta fallback (Cyberflix -> Cinemeta), StreamPicker badges/disabled/external/ytId, P2P TorrentHud + unmount stop, and bingeGroup auto-next", async () => {
  const cyberflix = makeAddonInstance(
    "cyberflix-1",
    "https://cyberflix.example/manifest.json",
    {
      name: "Cyberflix",
      resources: [{ name: "catalog", types: ["series"], idPrefixes: null }],
    },
    0,
  );
  const cinemeta = makeAddonInstance(
    "cinemeta-1",
    "https://cinemeta.example/manifest.json",
    {
      name: "Cinemeta",
      resources: [{ name: "meta", types: ["movie", "series"], idPrefixes: ["tt"] }],
    },
    1,
  );
  const torrentio = makeAddonInstance(
    "torrentio-1",
    "https://torrentio.example/manifest.json",
    {
      name: "Torrentio",
      resources: [{ name: "stream", types: ["movie", "series"], idPrefixes: ["tt"] }],
      behaviorHints: { adult: false, p2p: true, configurable: false, configurationRequired: false },
    },
    2,
  );
  const opensubs = makeAddonInstance(
    "opensubs-1",
    "https://opensubs.example/manifest.json",
    {
      name: "OpenSubtitles",
      resources: [{ name: "subtitles", types: ["movie", "series"], idPrefixes: ["tt"] }],
    },
    3,
  );

  const infoHash1 = "08ada5a7a6183aae1e09d831df6748d566095a10";
  const startedTorrents: Array<Record<string, unknown>> = [];
  const stoppedTorrents: string[] = [];
  const subtitleRequestUrls: string[] = [];
  let configuredCount = 0;

  const torrentModule = {
    "Torrent.configure": () => {
      configuredCount += 1;
    },
    "Torrent.startStream": (req: Record<string, unknown>): StreamHandle => {
      startedTorrents.push(req);
      return {
        handleId: `handle-${startedTorrents.length}`,
        url: `http://127.0.0.1:41000/tok/0/ep${startedTorrents.length}.mkv`,
        fileIdx: 0,
        fileName: `Breaking.Bad.S01E0${startedTorrents.length}.mkv`,
        fileSize: 1_500_000_000,
        mode: "embedded",
      };
    },
    "Torrent.stats": (handleId: string): TorrentStats | null =>
      stoppedTorrents.includes(handleId)
        ? null
        : {
            state: "streaming",
            progress: 0.42,
            downloadBytesPerSec: Math.round(6.4 * 1024 * 1024),
            uploadBytesPerSec: 128 * 1024,
            peersLive: 14,
            peersTotal: 32,
            totalBytes: 1_500_000_000,
            downloadedBytes: 630_000_000,
            fileIdx: 0,
            fileName: "Breaking.Bad.S01E01.mkv",
            error: null,
          },
    "Torrent.stop": (handleId: string) => {
      stoppedTorrents.push(handleId);
    },
  };

  // Seed history with a Cyberflix catalog item so Home Continue Watching opens `MediaDetail` on `stremio:cyberflix-1` + `series/tt0903747`.
  const storage = stremioStorage(
    [cyberflix, cinemeta, torrentio, opensubs],
    historyStorage(
      historyEntry({
        media: {
          catalog: "stremio:cyberflix-1",
          id: "series/tt0903747",
          title: "Breaking Bad",
          poster: null,
          backdrop: null,
          year: "2008",
          rating: 9.5,
        },
        instance: "stremio:torrentio-1",
        itemId: "tt0903747:1:1",
        lineName: "Torrentio",
        episodeIndex: 0,
        episodeName: "S01E01",
      }),
    ),
  );

  const app = await openApp({
    locale: "en-US",
    storage,
    modules: { "ntv-torrent": torrentModule },
    network: {
      ...DOUBAN_NETWORK,
      "https://cinemeta.example/meta/series/tt0903747.json": {
        body: {
          meta: {
            id: "tt0903747",
            type: "series",
            name: "Breaking Bad",
            releaseInfo: "2008-2013",
            imdbRating: "9.5",
            genres: ["Drama", "Crime"],
            description: "Walter White.",
            videos: [
              { id: "tt0903747:1:1", title: "Pilot", season: 1, episode: 1, released: "2008-01-20T00:00:00Z" },
              { id: "tt0903747:1:2", title: "Cat's in the Bag", season: 1, episode: 2, released: "2008-01-27T00:00:00Z" },
              { id: "tt0903747:1:3", title: "And the Bag's in the River", season: 1, episode: 3, released: "2008-02-10T00:00:00Z" },
            ],
          },
        },
      },
      "https://torrentio.example/stream/series/tt0903747%3A1%3A1.json": {
        body: {
          streams: [
            {
              name: "Torrentio 1080p",
              title: "Breaking.Bad.S01E01.1080p.mkv",
              infoHash: infoHash1,
              fileIdx: 0,
              sources: ["tracker:udp://tracker.example:80"],
              behaviorHints: { bingeGroup: "torrentio-1080p", filename: "Breaking.Bad.S01E01.1080p.mkv", videoSize: 1500000000 },
            },
            {
              name: "Watch on Web",
              title: "External Partner",
              externalUrl: "https://external.example/watch/bb-s1e1",
            },
            {
              name: "Official Trailer",
              title: "YouTube Clip",
              ytId: "dQw4w9WgXcQ",
            },
            {
              name: "Usenet Release",
              title: "NZB 4K",
              nzbUrl: "https://usenet.example/bb.nzb",
            },
            {
              name: "RAR Release",
              title: "Packed Archive",
              rarUrls: [{ url: "https://files.example/bb.rar" }],
            },
          ],
        },
      },
      "https://torrentio.example/stream/series/tt0903747%3A1%3A2.json": {
        body: {
          streams: [
            {
              name: "Torrentio 720p",
              title: "Breaking.Bad.S01E02.720p.mkv",
              url: "https://cdn.example/bb-s1e2-720p.mp4",
              behaviorHints: { bingeGroup: "other-group" },
            },
            {
              name: "Torrentio 1080p",
              title: "Breaking.Bad.S01E02.1080p.mp4",
              url: "https://cdn.example/bb-s1e2-1080p.mp4",
              behaviorHints: { bingeGroup: "torrentio-1080p", filename: "Breaking.Bad.S01E02.1080p.mp4" },
            },
          ],
        },
      },
      "https://torrentio.example/stream/series/tt0903747%3A1%3A3.json": {
        body: {
          streams: [
            {
              name: "Torrentio Fallback",
              title: "Breaking.Bad.S01E03.mp4",
              url: "https://cdn.example/bb-s1e3.mp4",
            },
          ],
        },
      },
      "https://opensubs.example/subtitles/*": (req: { url: string }) => {
        subtitleRequestUrls.push(req.url);
        return {
          body: {
            subtitles: [
              { id: "sub-en", url: "https://subs.example/bb-en.srt", lang: "eng" },
            ],
          },
        };
      },
    },
  });

  // Open Breaking Bad from Continue Watching -> Cyberflix has no `meta`, so MediaDetail falls back cleanly to Cinemeta!
  await app.waitFor("Breaking Bad");
  await app.press("Breaking Bad");
  await app.waitFor("E1 · Pilot");
  await app.waitFor("E2 · Cat's in the Bag");

  // Stremio-only user (0 NTV.Source instances) sees "Play" (NOT "Add playback source") and "Streams".
  expect(app.shows("role:button[Play]")).toBe(true);
  expect(app.count("Add playback source")).toBe(0);

  // Tap E1 chip -> opens StreamPicker showing grouped streams, badges, and disabled unsupported NZB/Archive rows.
  await app.press("E1 · Pilot");
  await app.waitFor("Torrentio 1080p");
  await app.waitFor("P2P");
  await app.waitFor("External");
  await app.waitFor("YouTube");
  await app.waitFor("NZB");
  await app.waitFor("Archive");

  // Unsupported NZB and Archive rows are strictly disabled in the accessibility tree.
  expect(app.enabled("Usenet Release")).toBe(false);
  expect(app.enabled("RAR Release")).toBe(false);

  // Zero explanatory copy audit inside StreamPicker: no instructional sentences.
  const pickerTexts = app.texts();
  for (const line of pickerTexts) {
    expect(line.length).toBeLessThan(120);
    expect(line.toLowerCase()).not.toContain("choose a stream");
    expect(line.toLowerCase()).not.toContain("not supported in this player");
  }

  // External URL & YouTube rows dispatch cleanly to `openUrl`.
  await app.press("Watch on Web");
  await app.waitUntil(() => app.openedUrls().includes("https://external.example/watch/bb-s1e1"));
  await app.press("E1 · Pilot");
  await app.waitFor("Official Trailer");
  await app.press("Official Trailer");
  await app.waitUntil(() => app.openedUrls().includes("https://www.youtube.com/watch?v=dQw4w9WgXcQ"));

  // Selecting the P2P stream configures & starts Torrent (1 startup configure in App.tsx + 1 before startStream), mounts Player, renders live TorrentHud, and fires initial Stremio subtitles.
  expect(configuredCount).toBe(1);
  await app.press("E1 · Pilot");
  await app.waitFor("Torrentio 1080p");
  await app.press("Torrentio 1080p");
  await app.waitFor("14 · 6.4 MB/s");
  expect(configuredCount).toBe(2);
  expect(startedTorrents).toHaveLength(1);
  expect(startedTorrents[0]).toMatchObject({ infoHash: infoHash1, fileIdx: 0, mode: "embedded" });

  // Runtime Stremio subtitles addon was queried automatically on playback start with filename/videoSize.
  await app.waitUntil(() => subtitleRequestUrls.some((u) => u.startsWith("https://opensubs.example/subtitles/series/tt0903747")));
  expect(subtitleRequestUrls[0]).toContain("filename=");
  expect(subtitleRequestUrls[0]).toContain("videoSize=");

  // BingeGroup auto-next: selecting E2 (or advancing from E1 with bingeGroup "torrentio-1080p") auto-selects matching 1080p stream
  // and stops the previous P2P torrent cleanly (switching to direct URL).
  await app.press("E2 · Cat's in the Bag");
  await app.waitFor("Torrentio · S01E02 · Cat's in the Bag · Torrentio 1080p · Breaking.Bad.S01E02.1080p.mp4");
  expect(stoppedTorrents).toContain("handle-1");

  // Episode 3 has NO matching `bingeGroup`: tapping E3 falls back cleanly to opening the in-player StreamPicker!
  await app.press("E3 · And the Bag's in the River");
  await app.waitFor("Switch stream");
  await app.waitFor("Torrentio Fallback");
  await app.press("Torrentio Fallback");
  await app.waitFor("Torrentio · S01E03 · And the Bag's in the River · Torrentio Fallback · Breaking.Bad.S01E03.mp4");
  await app.waitFor("Switch stream", { state: "gone" });

  // Start a P2P stream again from MediaDetail and verify leaving Player (unmount) stops the active torrent handle cleanly!
  await app.back();
  await app.waitFor("role:button[Play]");
  await app.press("E1 · Pilot");
  await app.waitFor("Torrentio 1080p");
  await app.press("Torrentio 1080p");
  await app.waitFor("14 · 6.4 MB/s");
  await app.waitFor("Torrentio 1080p", { state: "gone" });
  expect(startedTorrents).toHaveLength(2);
  await app.back();
  await app.waitFor("role:button[Play]");
  await app.waitUntil(() => stoppedTorrents.includes("handle-2"));
});

// ---------------------------------------------------------------- 4. Headless App E2E: Live TV defaultVideoId 1-tap play + LIVE HUD + zero history writes

test("Stremio Live TV channel: defaultVideoId 1-tap play launches Player with LIVE badge and skips watch-progress history", async () => {
  const iptvAddon = makeAddonInstance(
    "iptv-1",
    "https://iptv.example/manifest.json",
    {
      name: "IPTV Live",
      types: ["tv"],
      resources: [
        { name: "meta", types: ["tv"], idPrefixes: ["ch:"] },
        { name: "stream", types: ["tv"], idPrefixes: ["ch:"] },
      ],
      idPrefixes: ["ch:"],
    },
    0,
  );

  // Seed Favorites with the live channel so we can open MediaDetail cleanly without touching history!
  const storage = stremioStorage([iptvAddon], {
    "ntv.favorites.v3": JSON.stringify([
      {
        media: {
          catalog: "stremio:iptv-1",
          id: "tv/ch:news1",
          title: "World News Live",
          poster: null,
          backdrop: null,
          year: null,
          rating: null,
        },
        addedAt: 1,
      },
    ]),
  });

  const app = await openApp({
    locale: "en-US",
    storage,
    network: {
      ...DOUBAN_NETWORK,
      "https://iptv.example/meta/tv/ch%3Anews1.json": {
        body: {
          meta: {
            id: "ch:news1",
            type: "tv",
            name: "World News Live",
            behaviorHints: { defaultVideoId: "ch:news1:main" },
            videos: [
              {
                id: "ch:news1:main",
                title: "Main Feed",
                streams: [
                  {
                    name: "HLS Live",
                    title: "1080p Live",
                    url: "https://live.example/news1/stream",
                  },
                ],
              },
            ],
          },
        },
      },
    },
  });

  await app.press("role:tab[Mine]");
  await app.press("Favorites");
  await app.waitFor("World News Live");
  await app.press("World News Live");
  await app.waitFor("role:button[Play]");

  // 1-tap Play launches directly into Player via `defaultVideoId` inline stream!
  await app.press("role:button[Play]");
  await app.waitFor("LIVE");
  expect(app.count("role:button[Download]")).toBe(0);
  expect(app.count("role:button[Back 10 seconds]")).toBe(0);

  // Leaving Player leaves `ntv.history.v3` completely untouched (live streams never write watch progress).
  await app.back();
  expect(app.storage()["ntv.history.v3"]).toBeUndefined();
});

// ---------------------------------------------------------------- 5. Headless App E2E: Dual NTV.Source + Stremio stream fan-out on Douban (cached IMDb bridge)

test("Dual pipeline (Douban + NTV.Source + Stremio): NTV.Source and Stremio addons run in parallel without blocking each other", async () => {
  const imdbAddon = makeAddonInstance(
    "imdb-stream",
    "https://imdb-streams.example/manifest.json",
    {
      name: "IMDb Streams",
      resources: [{ name: "stream", types: ["movie"], idPrefixes: ["tt"] }],
      idPrefixes: ["tt"],
    },
    0,
  );
  const directAddon = makeAddonInstance(
    "direct-stream",
    "https://direct-streams.example/manifest.json",
    {
      name: "Direct HD",
      resources: [{ name: "stream", types: ["movie"], idPrefixes: ["tt"] }],
      idPrefixes: ["tt"],
    },
    1,
  );

  const base = cmsWith("肖申克的救赎", "1994");
  const storage = stremioStorage([imdbAddon, directAddon], {
    ...base.storage,
    ...cmsInstances(["a", "甲站", SITE_A]),
    // Pre-populate IMDb bridge cache for Douban Shawshank so Stremio fan-out resolves deterministically.
    "ntv.imdb-bridge.v1": JSON.stringify({
      "douban:movie/1292052": { imdbId: "tt0111161", expiresAt: Date.now() + 86_400_000 },
    }),
  });

  const app = await openApp({
    locale: "en-US",
    storage,
    network: {
      ...base.network,
      "https://imdb-streams.example/stream/movie/tt0111161.json": {
        body: {
          streams: [
            { name: "IMDb 4K", title: "Shawshank 2160p", url: "https://cdn1.example/shawshank-4k.mkv" },
          ],
        },
      },
      "https://direct-streams.example/stream/movie/tt0111161.json": {
        body: {
          streams: [
            { name: "Direct 1080p", title: "Shawshank 1080p", url: "https://cdn2.example/shawshank-1080p.mp4" },
          ],
        },
      },
    },
  });

  await openShawshank(app);
  await app.waitFor("Streams");

  // User can open Stremio StreamPicker directly without triggering or waiting on NTV.Source!
  await app.press("role:button[Streams]");
  await app.waitFor("IMDb Streams");
  await app.waitFor("Direct HD");
  await app.waitFor("IMDb 4K");
  await app.waitFor("Direct 1080p");
  await app.press("Direct 1080p");
  await app.waitFor("Direct HD · 肖申克的救赎 · Direct 1080p · Shawshank 1080p");

  // Going back, tapping primary Play STILL runs NTV.Source cleanly!
  await app.back();
  await app.press("role:button[Play]");
  await app.waitFor("甲站 · 第01集");
});

// ---------------------------------------------------------------- 6. Headless App E2E: TMDB multi-season show -> IMDb + TMDB-prefixed fan-out + retry on failed addon

test("TMDB multi-season TV: fans out concurrently to IMDb-prefixed and TMDB-prefixed stream addons and retries failed addon", async () => {
  const imdbAddon = makeAddonInstance(
    "imdb-only",
    "https://imdb-addon.example/manifest.json",
    {
      name: "IMDb Addon",
      resources: [{ name: "stream", types: ["series"], idPrefixes: ["tt"] }],
      idPrefixes: ["tt"],
    },
    0,
  );
  const tmdbAddon = makeAddonInstance(
    "tmdb-only",
    "https://tmdb-addon.example/manifest.json",
    {
      name: "TMDB Addon",
      resources: [{ name: "stream", types: ["series"], idPrefixes: ["tmdb:"] }],
      idPrefixes: ["tmdb:"],
    },
    1,
  );

  let tmdbStreamAttempts = 0;

  const storage = stremioStorage([imdbAddon, tmdbAddon], {
    "ntv.plugin-settings.v1": JSON.stringify({ tmdb: { TMDB_TOKEN: "test-tmdb-token" } }),
    "ntv.favorites.v3": JSON.stringify([
      {
        media: {
          catalog: "tmdb",
          id: "tv/1399",
          title: "Game of Thrones",
          poster: null,
          backdrop: null,
          year: "2011",
          rating: 9.4,
        },
        addedAt: 1,
      },
    ]),
  });

  const app = await openApp({
    locale: "en-US",
    storage,
    network: {
      ...DOUBAN_NETWORK,
      "https://api.themoviedb.org/3/tv/1399*": {
        body: {
          id: 1399,
          name: "Game of Thrones",
          original_name: "Game of Thrones",
          first_air_date: "2011-04-17",
          vote_average: 9.4,
          vote_count: 1000,
          overview: "Seven noble families.",
          number_of_episodes: 20,
          number_of_seasons: 2,
          external_ids: { imdb_id: "tt0944947" },
          seasons: [
            { season_number: 1, name: "Season 1", air_date: "2011-04-17", episode_count: 10 },
            { season_number: 2, name: "Season 2", air_date: "2012-04-01", episode_count: 10 },
          ],
          genres: [{ id: 18, name: "Drama" }],
        },
      },
      "https://imdb-addon.example/stream/series/tt0944947%3A2%3A3.json": {
        body: {
          streams: [{ name: "IMDb S2E3", title: "1080p", url: "https://cdn.example/got-imdb-s2e3.mp4" }],
        },
      },
      "https://tmdb-addon.example/stream/series/tmdb%3A1399%3A2%3A3.json": () => {
        tmdbStreamAttempts += 1;
        if (tmdbStreamAttempts === 1) return { status: 500, body: "server error" };
        return {
          body: {
            streams: [{ name: "TMDB S2E3", title: "4K Direct", url: "https://cdn.example/got-tmdb-s2e3.mp4" }],
          },
        };
      },
    },
  });

  await app.press("role:tab[Mine]");
  await app.press("Favorites");
  await app.waitFor("Game of Thrones");
  await app.press("Game of Thrones");
  await app.waitFor("Season 2");

  // Switch to Season 2 -> EpisodeRows shows numbered episode chips for Stremio picking!
  await app.press("Season 2");
  await app.waitFor("E3");
  await app.press("E3");

  // IMDb addon settles with `tt0944947:2:3` while TMDB addon initially fails on `tmdb:1399:2:3` and exposes Retry.
  await app.waitFor("IMDb S2E3");
  await app.waitFor("TMDB Addon");
  await app.waitFor("role:button[Retry]");
  await app.press("role:button[Retry]");
  await app.waitFor("TMDB S2E3");
  expect(tmdbStreamAttempts).toBe(2);
});

// ---------------------------------------------------------------- 7. Regression: same-episode stream switch re-triggers Stremio subtitle load

test("Same-episode stream switch via in-player StreamPicker resets subtitleLoader, re-fetches Stremio subtitles, and stops prior torrent", async () => {
  const cinemeta = makeAddonInstance(
    "cinemeta-1",
    "https://cinemeta.example/manifest.json",
    {
      name: "Cinemeta",
      resources: [{ name: "meta", types: ["series"], idPrefixes: ["tt"] }],
    },
    0,
  );
  const torrentio = makeAddonInstance(
    "torrentio-1",
    "https://torrentio.example/manifest.json",
    {
      name: "Torrentio",
      resources: [{ name: "stream", types: ["series"], idPrefixes: ["tt"] }],
      behaviorHints: { adult: false, p2p: true, configurable: false, configurationRequired: false },
    },
    1,
  );
  const opensubs = makeAddonInstance(
    "opensubs-1",
    "https://opensubs.example/manifest.json",
    {
      name: "OpenSubtitles",
      resources: [{ name: "subtitles", types: ["series"], idPrefixes: ["tt"] }],
    },
    2,
  );

  const infoHash1 = "18ada5a7a6183aae1e09d831df6748d566095a11";
  const subtitleRequestUrls: string[] = [];
  const stoppedTorrents: string[] = [];

  const torrentModule = {
    "Torrent.configure": () => {},
    "Torrent.cancel": () => {},
    "Torrent.startStream": (): StreamHandle => ({
      handleId: "handle-1",
      url: "http://127.0.0.1:41001/tok/0/ep1.mkv",
      fileIdx: 0,
      fileName: "Breaking.Bad.S01E01.1080p.mkv",
      fileSize: 1_500_000_000,
      mode: "embedded",
    }),
    "Torrent.stats": (handleId: string): TorrentStats | null =>
      stoppedTorrents.includes(handleId)
        ? null
        : {
            state: "streaming",
            progress: 0.42,
            downloadBytesPerSec: Math.round(6.4 * 1024 * 1024),
            uploadBytesPerSec: 0,
            peersLive: 14,
            peersTotal: 20,
            totalBytes: 1_500_000_000,
            downloadedBytes: 630_000_000,
            fileIdx: 0,
            fileName: "Breaking.Bad.S01E01.1080p.mkv",
            error: null,
          },
    "Torrent.stop": (handleId: string) => {
      stoppedTorrents.push(handleId);
    },
  };

  const storage = stremioStorage([cinemeta, torrentio, opensubs], {
    "ntv.favorites.v3": JSON.stringify([
      {
        media: {
          catalog: "stremio:cinemeta-1",
          id: "series/tt0903747",
          title: "Breaking Bad",
          poster: null,
          backdrop: null,
          year: "2008",
          rating: 9.5,
        },
        addedAt: 1,
      },
    ]),
  });

  const app = await openApp({
    locale: "en-US",
    storage,
    modules: { "ntv-torrent": torrentModule },
    network: {
      ...DOUBAN_NETWORK,
      "https://cinemeta.example/meta/series/tt0903747.json": {
        body: {
          meta: {
            id: "tt0903747",
            type: "series",
            name: "Breaking Bad",
            videos: [
              { id: "tt0903747:1:1", title: "Pilot", season: 1, episode: 1, released: "2008-01-20T00:00:00Z" },
              { id: "tt0903747:1:2", title: "Cat's in the Bag", season: 1, episode: 2, released: "2008-01-27T00:00:00Z" },
            ],
          },
        },
      },
      "https://torrentio.example/stream/series/tt0903747%3A1%3A1.json": {
        body: {
          streams: [
            {
              name: "Torrentio P2P",
              title: "Breaking.Bad.S01E01.1080p.mkv",
              infoHash: infoHash1,
              fileIdx: 0,
              behaviorHints: { filename: "Breaking.Bad.S01E01.1080p.mkv", videoSize: 1500000000 },
            },
            {
              name: "Torrentio Mirror",
              title: "Breaking.Bad.S01E01.Mirror.mp4",
              url: "https://cdn.example/bb-s1e1-mirror.mp4",
              behaviorHints: { filename: "Breaking.Bad.S01E01.Mirror.mp4", videoSize: 1200000000 },
            },
          ],
        },
      },
      "https://opensubs.example/subtitles/*": (req: { url: string }) => {
        subtitleRequestUrls.push(req.url);
        return {
          body: {
            subtitles: [{ id: "sub-en", url: "https://subs.example/bb-en.srt", lang: "eng" }],
          },
        };
      },
    },
  });

  await app.press("role:tab[Mine]");
  await app.press("Favorites");
  await app.waitFor("Breaking Bad");
  await app.press("Breaking Bad");
  await app.waitFor("E1 · Pilot");

  // Start E1 on P2P stream -> first subtitle fetch uses 1080p filename.
  await app.press("E1 · Pilot");
  await app.waitFor("Torrentio P2P");
  await app.press("Torrentio P2P");
  await app.waitFor("14 · 6.4 MB/s");
  await app.waitUntil(() => subtitleRequestUrls.length === 1);
  expect(subtitleRequestUrls[0]).toContain("Breaking.Bad.S01E01.1080p.mkv");

  // Switch to a different stream of the SAME episode (`tt0903747:1:1`) -> subtitle loader resets & queries again!
  await app.press("role:button[Switch stream]");
  await app.waitFor("Torrentio Mirror");
  await app.press("Torrentio Mirror");
  await app.waitFor("Torrentio · S01E01 · Torrentio Mirror · Breaking.Bad.S01E01.Mirror.mp4");
  await app.waitFor("Torrentio Mirror", { state: "gone" });
  await app.waitUntil(() => subtitleRequestUrls.length === 2);
  expect(subtitleRequestUrls[1]).toContain("Breaking.Bad.S01E01.Mirror.mp4");
  expect(stoppedTorrents).toContain("handle-1");
});

// ---------------------------------------------------------------- 8. Regression: MediaDetail controller unmount race during slow Torrent.startStream

test("MediaDetail controller unmount during slow Torrent.startStream cancels token, stops late-resolving torrent handle, and never pushes Player", async () => {
  const origConfigure = Torrent.configure;
  const origStartStream = Torrent.startStream;
  const origStats = Torrent.stats;
  const origStop = Torrent.stop;
  const origCancel = Torrent.cancel;
  const origPush = nav.push;

  const cancelledTokens: string[] = [];
  const stoppedHandles: Array<{ id: string; del: boolean }> = [];
  const pushedRoutes: unknown[] = [];
  const pendingStart: { resolve: ((handle: StreamHandle) => void) | null } = { resolve: null };

  const torrentMut = Torrent as unknown as Record<string, unknown>;
  const navMut = nav as unknown as Record<string, unknown>;
  torrentMut.configure = async () => {};
  torrentMut.cancel = (token: string) => {
    cancelledTokens.push(token);
  };
  torrentMut.startStream = () =>
    new Promise<StreamHandle>((resolve) => {
      pendingStart.resolve = resolve;
    });
  torrentMut.stats = async () => null;
  torrentMut.stop = async (handleId: string, deleteFiles?: boolean | null) => {
    stoppedHandles.push({ id: handleId, del: !!deleteFiles });
  };
  navMut.push = (route: unknown) => {
    pushedRoutes.push(route);
  };

  try {
    const media = {
      catalog: "stremio:cinemeta-1",
      id: "series/tt0903747",
      title: "Breaking Bad",
      poster: null,
      backdrop: null,
      year: "2008",
      rating: 9.5,
    };
    const infoHash = "38ada5a7a6183aae1e09d831df6748d566095a33";
    const p2pStream = makeStream({
      kind: "torrent",
      name: "Torrentio P2P",
      title: "Breaking.Bad.S01E01.1080p.mkv",
      infoHash,
      fileIdx: 0,
      url: null,
    });
    const group = {
      addonInstanceId: "torrentio-1",
      addonName: "Torrentio",
      addonLogo: null,
      streams: [p2pStream],
      error: null,
    };
    const target = {
      type: "series",
      videoId: "tt0903747:1:1",
      showId: "tt0903747",
      season: 1,
      episode: 1,
      candidates: [{ type: "series", videoId: "tt0903747:1:1" }],
    };

    let controller!: ReturnType<typeof createPlaybackController>;
    const unmount = mount(() => {
      controller = createPlaybackController({
        media: () => media,
        target: () => null,
      });
      return <View />;
    });

    // Trigger slow P2P stream launch, wait for `Torrent.startStream` to be invoked, then unmount before it resolves.
    const launchPromise = controller.selectStremioStream(p2pStream, group, target, {
      season: 1,
      episode: 1,
      videoId: "tt0903747:1:1",
      title: "Pilot",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(pendingStart.resolve).not.toBeNull();

    // Unmount MediaDetail while `Torrent.startStream` is still in flight -> cancels launch token immediately.
    unmount();
    expect(cancelledTokens).toHaveLength(1);
    expect(cancelledTokens[0]).toMatch(/^stremio-launch:/);

    // Now resolve the slow `Torrent.startStream` after unmount -> orphaned handle is stopped cleanly and `nav.push` is NEVER called!
    pendingStart.resolve!({
      handleId: "handle-orphan",
      url: "http://127.0.0.1:41005/tok/0/orphan.mkv",
      fileIdx: 0,
      fileName: "Breaking.Bad.S01E01.1080p.mkv",
      fileSize: 1_500_000_000,
      mode: "embedded",
    });
    await launchPromise;
    await new Promise((r) => setTimeout(r, 20));

    expect(stoppedHandles).toEqual([{ id: "handle-orphan", del: false }]);
    expect(activeTorrentHandle()).toBeNull();
    expect(pushedRoutes).toHaveLength(0);
  } finally {
    torrentMut.configure = origConfigure;
    torrentMut.startStream = origStartStream;
    torrentMut.stats = origStats;
    torrentMut.stop = origStop;
    torrentMut.cancel = origCancel;
    navMut.push = origPush;
  }
});

// ---------------------------------------------------------------- 8. Regression: multi-episode NTV.Source + Stremio P2P override -> advancing clears override & stops torrent

test("Multi-episode NTV.Source overridden with Stremio P2P stream: advancing clears override and stops torrent handle", async () => {
  const torrentio = makeAddonInstance(
    "torrentio-1",
    "https://torrentio.example/manifest.json",
    {
      name: "Torrentio",
      resources: [{ name: "stream", types: ["movie"], idPrefixes: ["tt"] }],
      idPrefixes: ["tt"],
      behaviorHints: { adult: false, p2p: true, configurable: false, configurationRequired: false },
    },
    0,
  );

  const infoHash = "28ada5a7a6183aae1e09d831df6748d566095a22";
  const stoppedTorrents: string[] = [];

  const torrentModule = {
    "Torrent.configure": () => {},
    "Torrent.cancel": () => {},
    "Torrent.startStream": (): StreamHandle => ({
      handleId: "handle-override",
      url: "http://127.0.0.1:41002/tok/0/ep1.mkv",
      fileIdx: 0,
      fileName: "Shawshank.1080p.mkv",
      fileSize: 1_200_000_000,
      mode: "embedded",
    }),
    "Torrent.stats": (handleId: string): TorrentStats | null =>
      stoppedTorrents.includes(handleId)
        ? null
        : {
            state: "streaming",
            progress: 0.5,
            downloadBytesPerSec: Math.round(6.4 * 1024 * 1024),
            uploadBytesPerSec: 0,
            peersLive: 14,
            peersTotal: 24,
            totalBytes: 1_200_000_000,
            downloadedBytes: 600_000_000,
            fileIdx: 0,
            fileName: "Shawshank.1080p.mkv",
            error: null,
          },
    "Torrent.stop": (handleId: string) => {
      stoppedTorrents.push(handleId);
    },
  };

  const base = cmsWith(
    "肖申克的救赎",
    "1994",
    "线路A",
    "第01集$https://a.example/ep1.m3u8#第02集$https://a.example/ep2.m3u8",
  );
  const storage = stremioStorage([torrentio], {
    ...base.storage,
    ...cmsInstances(["a", "甲站", SITE_A]),
    "ntv.imdb-bridge.v1": JSON.stringify({
      "douban:movie/1292052": { imdbId: "tt0111161", expiresAt: Date.now() + 86_400_000 },
    }),
  });

  const app = await openApp({
    locale: "en-US",
    storage,
    modules: { "ntv-torrent": torrentModule },
    network: {
      ...base.network,
      "https://torrentio.example/stream/movie/tt0111161.json": {
        body: {
          streams: [
            {
              name: "Torrentio P2P",
              title: "Shawshank 1080p",
              infoHash,
              fileIdx: 0,
            },
          ],
        },
      },
    },
  });

  await openShawshank(app);
  await app.press("role:button[Play]");
  await app.waitFor("甲站 · 第01集");

  // Override Episode 1 with a Stremio P2P stream via in-player Switch stream.
  await app.press("role:button[Switch stream]");
  await app.waitFor("Torrentio P2P");
  await app.press("Torrentio P2P");
  await app.waitFor("14 · 6.4 MB/s");
  await app.waitFor("Torrentio P2P", { state: "gone" });

  // Advance to the next NTV.Source episode in fullscreen -> clears streamOverride, stops P2P torrent handle, and loads 第02集 cleanly!
  await app.keyboard.press("f");
  await app.waitFor("role:button[Next episode]");
  await app.press("role:button[Next episode]");
  await app.waitFor("甲站 · 第02集");
  await app.waitUntil(() => stoppedTorrents.includes("handle-override"));
  expect(app.count("14 · 6.4 MB/s")).toBe(0);
});
