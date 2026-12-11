// Unit tests for lib/direct-link.ts:
// - Input classification (`magnet` | `torrent` | `direct` | `web` | `invalid`)
// - Parallel resolver plugin + `Resolvers.fetchPageMeta` execution
// - Extensionless direct media upgrade (`isHtml: false`), LAN direct fallback, and web preview without resolver
// - Cooperative cancellation (`Resolvers.cancel` + `Plugins.cancel`) on AbortSignal
// - `buildDirectLinkRoute` and `buildDirectPlayRoute` under `catalog: "direct"`
import { expect, test } from "nsh/test";
import { type PageMeta, Plugins, Resolvers, type Resolved } from "ntv-native";
import { addSubscription, removeSubscription } from "../store/subscriptions";
import { RESOLVER_PLUGIN } from "../tests/fixtures";
import {
  buildDirectLinkRoute,
  buildDirectPlayRoute,
  classifyDirectInput,
  deriveDirectTitle,
  inspectDirectLink,
} from "./direct-link";
import { DIRECT_CATALOG, directPageId, directUrlId } from "./non-catalog";

test("direct-link: classifyDirectInput distinguishes magnet, torrent, direct, web, and invalid inputs", () => {
  // Magnet links
  expect(classifyDirectInput("magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10")).toBe("magnet");
  expect(classifyDirectInput("  MAGNET:?xt=urn:btih:abc  ")).toBe("magnet");

  // `.torrent` URLs and local file paths
  expect(classifyDirectInput("https://tracker.example/files/season1.torrent")).toBe("torrent");
  expect(classifyDirectInput("https://tracker.example/dl/pack.TORRENT?token=xyz")).toBe("torrent");
  expect(classifyDirectInput("/storage/emulated/0/Download/movie.torrent")).toBe("torrent");
  expect(classifyDirectInput("C:\\Users\\Demo\\Downloads\\Season Pack.torrent")).toBe("torrent");
  expect(classifyDirectInput("file:///tmp/demo.torrent")).toBe("torrent");
  expect(classifyDirectInput("demo.torrent")).toBe("torrent");

  // Direct video/playlist/audio URLs & stream protocols
  expect(classifyDirectInput("https://cdn.example/videos/movie.mp4")).toBe("direct");
  expect(classifyDirectInput("https://cdn.example/live/master.m3u8?auth=123")).toBe("direct");
  expect(classifyDirectInput("http://192.168.1.10:8080/media/Show.S01E01.mkv")).toBe("direct");
  expect(classifyDirectInput("https://cdn.example/dash/manifest.mpd")).toBe("direct");
  expect(classifyDirectInput("rtsp://192.168.1.50:554/stream1")).toBe("direct");
  expect(classifyDirectInput("rtmp://live.example/app/key")).toBe("direct");
  expect(classifyDirectInput("smb://192.168.1.10/share/clip.mp4")).toBe("direct");

  // Web pages
  expect(classifyDirectInput("https://v.share.example/watch?v=123")).toBe("web");
  expect(classifyDirectInput("https://example.com/article/demo.html")).toBe("web");
  expect(classifyDirectInput("http://example.com")).toBe("web");

  // Invalid inputs
  for (const bad of [
    "",
    "   ",
    "not a url",
    ".torrent",
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "ftp://files.example/video.mp4",
    "https://example.com/path with space.mp4",
    "https://example.com/a\nb",
  ]) {
    expect(classifyDirectInput(bad)).toBe("invalid");
  }

  // Title derivation helper
  expect(deriveDirectTitle("https://cdn.example/movies/Inception.2010.mkv")).toBe("Inception.2010");
  expect(deriveDirectTitle("https://cdn.example/hls/live-channel/index.m3u8")).toBe("live-channel");
  expect(deriveDirectTitle("https://cdn.example/index.m3u8")).toBe("cdn.example");
  expect(deriveDirectTitle("https://cdn.example/%E6%B5%8B%E8%AF%95%E8%A7%86%E9%A2%91.mp4")).toBe("测试视频");
});

test("direct-link: inspectDirectLink runs resolver plugin and fetchPageMeta in parallel and builds direct/web routes", async () => {
  const origFetchPageMeta = Resolvers.fetchPageMeta;
  const origResolve = Resolvers.resolve;
  const origCancel = Resolvers.cancel;

  const events: string[] = [];
  let releaseMeta!: () => void;
  let releaseResolve!: () => void;
  const metaGate = new Promise<void>((r) => {
    releaseMeta = r;
  });
  const resolveGate = new Promise<void>((r) => {
    releaseResolve = r;
  });

  const resolversMut = Resolvers as unknown as Record<string, unknown>;
  resolversMut.fetchPageMeta = async (url: string): Promise<PageMeta> => {
    events.push("meta:start");
    await metaGate;
    events.push("meta:end");
    return {
      url,
      finalUrl: "https://v.share.example/share/1?clean=1",
      isHtml: true,
      contentType: "text/html",
      title: "Shared Film Title",
      image: "https://img.share.example/poster.jpg",
    };
  };
  resolversMut.resolve = async (_ref: unknown, _url: string): Promise<Resolved | null> => {
    events.push("resolve:start");
    await resolveGate;
    events.push("resolve:end");
    return {
      url: "https://cdn.share.example/hls/master.m3u8",
      headers: { Referer: "https://v.share.example/" },
      connections: 2,
      expiresAt: 1_900_000_000_000,
      subtitles: [],
    };
  };
  resolversMut.cancel = () => {};

  addSubscription({
    url: null,
    source: RESOLVER_PLUGIN,
    manifest: Plugins.manifest(RESOLVER_PLUGIN, "en"),
  });

  try {
    const pageUrl = "https://v.share.example/share/1";
    const promise = inspectDirectLink(pageUrl);

    // Wait a microtask so both parallel calls have started before either settles.
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual(["meta:start", "resolve:start"]);

    releaseMeta();
    releaseResolve();
    const inspected = await promise;

    expect(inspected).toMatchObject({
      kind: "web",
      url: pageUrl,
      finalUrl: "https://v.share.example/share/1?clean=1",
      title: "Shared Film Title",
      poster: "https://img.share.example/poster.jpg",
      itemId: directPageId(pageUrl),
      resolverName: "示例解析",
      streams: [
        {
          label: "示例解析",
          url: "https://cdn.share.example/hls/master.m3u8",
          headers: { Referer: "https://v.share.example/" },
          connections: 2,
          expiresAt: 1_900_000_000_000,
        },
      ],
      snapshot: {
        catalog: DIRECT_CATALOG,
        id: directPageId(pageUrl),
        title: "Shared Film Title",
        poster: "https://img.share.example/poster.jpg",
        backdrop: null,
        year: null,
        rating: null,
      },
    });

    // Route builders match MediaDetail and Player contracts.
    const detailRoute = buildDirectLinkRoute(inspected);
    expect(detailRoute).toEqual({
      name: "media",
      catalog: DIRECT_CATALOG,
      id: directPageId(pageUrl),
      title: "Shared Film Title",
      poster: "https://img.share.example/poster.jpg",
      backdrop: null,
      season: null,
    });

    const playRoute = buildDirectPlayRoute(inspected, 0, 42);
    expect(playRoute).toMatchObject({
      name: "player",
      media: inspected.snapshot,
      instance: DIRECT_CATALOG,
      itemId: directPageId(pageUrl),
      line: 0,
      episode: 0,
      start: 42,
    });
    expect(playRoute.lines).toHaveLength(1);
    expect(playRoute.lines[0].episodes[0]).toMatchObject({
      url: "https://cdn.share.example/hls/master.m3u8",
      playable: true,
      resolve: false,
      headers: { Referer: "https://v.share.example/" },
      connections: 2,
    });
  } finally {
    removeSubscription("share-resolver");
    resolversMut.fetchPageMeta = origFetchPageMeta;
    resolversMut.resolve = origResolve;
    resolversMut.cancel = origCancel;
  }
});

test("direct-link: handles extensionless direct media, LAN direct fallback, web preview without resolver, and empty-stream guard", async () => {
  const origFetchPageMeta = Resolvers.fetchPageMeta;
  const origCancel = Resolvers.cancel;
  const resolversMut = Resolvers as unknown as Record<string, unknown>;
  resolversMut.cancel = () => {};

  try {
    // 1. Extensionless URL detected as direct video/mp4 via HEAD `isHtml: false`.
    resolversMut.fetchPageMeta = async (url: string): Promise<PageMeta> => ({
      url,
      finalUrl: "https://edge.cdn.example/clips/Sunset.mp4",
      isHtml: false,
      contentType: "video/mp4",
      title: null,
      image: null,
    });
    const extless = await inspectDirectLink("https://short.example/s/abc");
    expect(extless.kind).toBe("direct");
    expect(extless.itemId).toBe(directUrlId("https://short.example/s/abc"));
    expect(extless.title).toBe("Sunset");
    expect(extless.streams).toEqual([{ url: "https://edge.cdn.example/clips/Sunset.mp4" }]);
    expect(extless.snapshot.catalog).toBe(DIRECT_CATALOG);

    // 2. Direct LAN .m3u8 URL still succeeds even when fetchPageMeta rejects (SSRF private IP block).
    resolversMut.fetchPageMeta = async () => {
      throw new Error("Blocked host: 192.168.1.10");
    };
    const lan = await inspectDirectLink("http://192.168.1.10:8080/cam1/index.m3u8");
    expect(lan.kind).toBe("direct");
    expect(lan.title).toBe("cam1");
    expect(lan.itemId).toBe(directUrlId("http://192.168.1.10:8080/cam1/index.m3u8"));
    expect(lan.streams).toEqual([{ url: "http://192.168.1.10:8080/cam1/index.m3u8" }]);

    // 3. HTML web page without a matching resolver returns preview metadata with empty streams; buildDirectPlayRoute throws.
    resolversMut.fetchPageMeta = async (url: string): Promise<PageMeta> => ({
      url,
      finalUrl: url,
      isHtml: true,
      contentType: "text/html",
      title: "Unresolved Page",
      image: "https://img.example/cover.png",
    });
    const previewOnly = await inspectDirectLink("https://unknown.example/watch/99");
    expect(previewOnly.kind).toBe("web");
    expect(previewOnly.title).toBe("Unresolved Page");
    expect(previewOnly.poster).toBe("https://img.example/cover.png");
    expect(previewOnly.streams).toEqual([]);
    expect(previewOnly.itemId).toBe(directPageId("https://unknown.example/watch/99"));
    expect(() => buildDirectPlayRoute(previewOnly)).toThrow();

    // 4. Non-HTTP direct stream (rtsp://) succeeds without invoking fetchPageMeta.
    let metaCalled = false;
    resolversMut.fetchPageMeta = async () => {
      metaCalled = true;
      throw new Error("should not run");
    };
    const rtsp = await inspectDirectLink("rtsp://192.168.1.50:554/front-door");
    expect(metaCalled).toBe(false);
    expect(rtsp.kind).toBe("direct");
    expect(rtsp.title).toBe("front-door");
    expect(rtsp.streams).toEqual([{ url: "rtsp://192.168.1.50:554/front-door" }]);

    // 5. Invalid/magnet inputs are rejected by inspectDirectLink.
    await expect(inspectDirectLink("magnet:?xt=urn:btih:abc")).rejects.toThrow();
    await expect(inspectDirectLink("not-a-link")).rejects.toThrow();
  } finally {
    resolversMut.fetchPageMeta = origFetchPageMeta;
    resolversMut.cancel = origCancel;
  }
});

test("direct-link: AbortSignal cancels Resolvers.fetchPageMeta and matching resolver plugin immediately", async () => {
  const origFetchPageMeta = Resolvers.fetchPageMeta;
  const origResolve = Resolvers.resolve;
  const origCancel = Resolvers.cancel;
  const origPluginCancel = Plugins.cancel;

  const cancelledMetaTokens: string[] = [];
  const cancelledPluginTickets: number[] = [];
  let seenMetaToken: string | null | undefined = null;
  let seenPluginTicket: number | null | undefined = null;

  const resolversMut = Resolvers as unknown as Record<string, unknown>;
  const pluginsMut = Plugins as unknown as Record<string, unknown>;

  resolversMut.fetchPageMeta = (_url: string, token?: string | null) => {
    seenMetaToken = token;
    return new Promise<PageMeta>(() => {});
  };
  resolversMut.resolve = (ref: { cancel?: number | null }) => {
    seenPluginTicket = ref.cancel;
    return new Promise<Resolved | null>(() => {});
  };
  resolversMut.cancel = (token: string) => {
    cancelledMetaTokens.push(token);
  };
  pluginsMut.cancel = (ticket: number) => {
    cancelledPluginTickets.push(ticket);
  };

  addSubscription({
    url: null,
    source: RESOLVER_PLUGIN,
    manifest: Plugins.manifest(RESOLVER_PLUGIN, "en"),
  });

  try {
    const controller = new AbortController();
    const pending = inspectDirectLink("https://v.share.example/share/slow", { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 15));

    controller.abort();
    await expect(pending).rejects.toThrow("Aborted");

    expect(seenMetaToken).toMatch(/^direct-link-/);
    expect(cancelledMetaTokens).toEqual([seenMetaToken]);
    expect(typeof seenPluginTicket).toBe("number");
    expect(cancelledPluginTickets).toEqual([seenPluginTicket]);
  } finally {
    removeSubscription("share-resolver");
    resolversMut.fetchPageMeta = origFetchPageMeta;
    resolversMut.resolve = origResolve;
    resolversMut.cancel = origCancel;
    pluginsMut.cancel = origPluginCancel;
  }
});
