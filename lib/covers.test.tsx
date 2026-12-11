// Unit tests for lib/covers.ts and ntv-cover:// interception in lib/remote-image.ts:
// - Per-source concurrency cap = 2 and cross-source isolation
// - In-flight deduplication and Layer 1 -> Layer 2/3 escalation
// - Disk fast-path (`Covers.has` hit = zero network I/O)
// - Dynamic runtime credentials (WebDAV same-origin Basic auth, SMB Basic auth, Quark `fid:` resolve)
// - Split session negative caches and invalidation via saveCustomCover / resetCustomCover / notifyCoverChanged
// - Reactive `coverRevision` + shared LRU Blob URL cache lifecycle + `lib/remote-image.ts` integration
import { computed, effect, mount, View } from "nsh";
import { expect, test } from "nsh/test";
import { type PluginRef, Plugins, Resolvers, type SourceDetail, Sources } from "ntv-native";
import { Covers, type CoverExtractResult, type CoverFetchResult, type CoverRequest } from "ntv-player";
import { addInstance, allInstances, removeInstance } from "../store/instances";
import type { LibraryEntry } from "../store/library-index";
import { addSubscription, removeSubscription } from "../store/subscriptions";
import { fakeCovers, makePlugin, TINY_JPEG_BASE64 } from "../tests/fixtures";
import {
  cachedCoverBlobUrl,
  clearCoverCache,
  COVER_BLOB_MAX_ENTRIES,
  COVER_SOURCE_CONCURRENCY,
  coverRevision,
  ensureDirectCover,
  ensureEntryCover,
  entryCoverFallbackUri,
  hasCachedOrSidecarCover,
  hasCustomCover,
  notifyCoverChanged,
  resetCoverMemoryState,
  resetCustomCover,
  resolveCoverBlobUrl,
  saveCustomCover,
  tileDisplayPoster,
} from "./covers";
import { coverKeyForDirect, coverKeyForEntry, ntvCoverUri } from "./non-catalog";
import { cachedImageSource, imageSource } from "./remote-image";

function makeEntry(overrides: Partial<LibraryEntry> & { instance: string; itemId: string }): LibraryEntry {
  return {
    title: "Sample Video",
    aliases: [],
    year: null,
    kind: null,
    remarks: null,
    poster: null,
    root: "/",
    addedAt: 1000,
    manual: null,
    ...overrides,
  };
}

function patchCovers(fake: ReturnType<typeof fakeCovers>) {
  const mut = Covers as unknown as Record<string, unknown>;
  const orig = {
    get: Covers.get,
    has: Covers.has,
    saveCustom: Covers.saveCustom,
    removeCustom: Covers.removeCustom,
    fetchImage: Covers.fetchImage,
    extractVideo: Covers.extractVideo,
    clearCache: Covers.clearCache,
  };
  mut.get = async (key: string) => fake.module["Covers.get"](key);
  mut.has = async (key: string) => fake.module["Covers.has"](key);
  mut.saveCustom = async (key: string, b64: string) => fake.module["Covers.saveCustom"](key, b64);
  mut.removeCustom = async (key: string) => fake.module["Covers.removeCustom"](key);
  mut.fetchImage = async (req: CoverRequest) => fake.module["Covers.fetchImage"](req);
  mut.extractVideo = async (req: CoverRequest) => fake.module["Covers.extractVideo"](req);
  mut.clearCache = async () => fake.module["Covers.clearCache"]();
  return () => {
    mut.get = orig.get;
    mut.has = orig.has;
    mut.saveCustom = orig.saveCustom;
    mut.removeCustom = orig.removeCustom;
    mut.fetchImage = orig.fetchImage;
    mut.extractVideo = orig.extractVideo;
    mut.clearCache = orig.clearCache;
  };
}

function patchObjectUrls() {
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  let seq = 0;
  const created: string[] = [];
  const revoked: string[] = [];
  URL.createObjectURL = () => {
    const id = `blob:cover-${++seq}`;
    created.push(id);
    return id;
  };
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };
  return {
    created,
    revoked,
    restore() {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    },
  };
}

function clearAllInstances() {
  for (const inst of [...allInstances()]) {
    removeInstance(inst.id);
  }
}

test("covers: per-source concurrency cap = 2, cross-source independence, and in-flight deduplication", async () => {
  resetCoverMemoryState();
  clearAllInstances();

  let activeA = 0;
  let peakA = 0;
  let activeB = 0;
  let peakBoth = 0;

  const fake = fakeCovers({
    onFetchImage: async (req): Promise<CoverFetchResult> => {
      const isA = req.url.includes("/src-a/");
      if (isA) {
        activeA += 1;
        peakA = Math.max(peakA, activeA);
      } else {
        activeB += 1;
      }
      peakBoth = Math.max(peakBoth, activeA + activeB);
      await new Promise((r) => setTimeout(r, 20));
      if (isA) activeA -= 1;
      else activeB -= 1;
      return { ok: true, bytes: 120 };
    },
  });
  const restoreCovers = patchCovers(fake);
  const urls = patchObjectUrls();

  try {
    expect(COVER_SOURCE_CONCURRENCY).toBe(2);

    const aEntries = Array.from({ length: 5 }, (_, i) =>
      makeEntry({ instance: "src-a", itemId: `item-${i}`, poster: `https://cdn.example/src-a/${i}.jpg` }),
    );
    const bEntries = Array.from({ length: 2 }, (_, i) =>
      makeEntry({ instance: "src-b", itemId: `item-${i}`, poster: `https://cdn.example/src-b/${i}.jpg` }),
    );

    // Duplicate concurrent requests for aEntries[0] must collapse into a single fetchImage call.
    const dupA0 = [ensureEntryCover(aEntries[0]), ensureEntryCover(aEntries[0]), ensureEntryCover(aEntries[0])];
    const results = await Promise.all([
      ...dupA0,
      ...aEntries.slice(1).map((e) => ensureEntryCover(e)),
      ...bEntries.map((e) => ensureEntryCover(e)),
    ]);

    expect(peakA).toBe(2);
    // Source B runs concurrently with Source A (total active > 2).
    expect(peakBoth).toBeGreaterThan(2);
    // 5 unique items on src-a + 2 on src-b = 7 total fetches despite 3x duplicate calls on item-0.
    expect(fake.fetched).toHaveLength(7);
    const expectedKey0 = coverKeyForEntry("src-a", "item-0");
    expect(results[0]).toBe(ntvCoverUri(expectedKey0));
    expect(results[1]).toBe(ntvCoverUri(expectedKey0));
    expect(results[2]).toBe(ntvCoverUri(expectedKey0));

    // Disk fast-path: re-calling ensureEntryCover on an already-cached item performs zero network I/O.
    const cachedAgain = await ensureEntryCover(aEntries[0], { allowVideoExtract: true });
    expect(cachedAgain).toBe(ntvCoverUri(expectedKey0));
    expect(fake.fetched).toHaveLength(7);
    expect(fake.extracted).toHaveLength(0);
  } finally {
    restoreCovers();
    urls.restore();
    resetCoverMemoryState();
    clearAllInstances();
  }
});

test("covers: Layer 1 resolves dynamic credentials (WebDAV same-origin only, SMB Basic, Quark fid) without persisting secrets", async () => {
  resetCoverMemoryState();
  clearAllInstances();

  const fake = fakeCovers();
  const restoreCovers = patchCovers(fake);
  const urls = patchObjectUrls();

  const origResolve = Sources.resolve;
  const resolveCalls: Array<{ ref: PluginRef; url: string }> = [];
  (Sources as unknown as Record<string, unknown>).resolve = async (ref: PluginRef, url: string) => {
    resolveCalls.push({ ref, url });
    if (url === "fid:poster-42") {
      return {
        url: "https://dl.quark.example/signed/poster-42.jpg?sig=abc",
        headers: { Cookie: "k=v", Referer: "https://pan.quark.cn/", "User-Agent": "QuarkUA" },
        connections: 1,
        expiresAt: null,
        subtitles: [],
      };
    }
    return null;
  };

  const cloudPluginSrc = makePlugin({
    id: "cloud-test",
    name: "Cloud Test",
    provides: "source",
    body: "export const source = { search() { return { items: [], hasMore: false }; }, detail() { return null; } };",
  });
  addSubscription({
    url: null,
    source: cloudPluginSrc,
    manifest: Plugins.manifest(cloudPluginSrc, "en"),
  });

  try {
    const davInst = addInstance("webdav", "Home NAS", {
      url: "https://dav.nas.example/movies/",
      username: "alice",
      password: "secret",
    });
    const smbInst = addInstance("smb", "LAN SMB", {
      url: "smb://192.168.1.10/media/",
      username: "bob",
      password: "pw",
    });
    const cloudInst = addInstance("cloud-test", "Cloud Drive", {});

    // 1. WebDAV same-origin sidecar gets runtime Basic auth header.
    const davSameOrigin = makeEntry({
      instance: davInst.id,
      itemId: "dav-1",
      poster: "https://dav.nas.example/movies/clip-poster.jpg",
    });
    expect(await ensureEntryCover(davSameOrigin)).toBe(ntvCoverUri(coverKeyForEntry(davInst.id, "dav-1")));
    expect(fake.fetched[0].headers).toEqual({
      Authorization: `Basic ${Buffer.from("alice:secret", "utf8").toString("base64")}`,
    });

    // 2. WebDAV cross-origin poster must NOT leak Basic auth credentials.
    const davExternal = makeEntry({
      instance: davInst.id,
      itemId: "dav-ext",
      poster: "https://cdn.other.example/public.jpg",
    });
    expect(await ensureEntryCover(davExternal)).toBe(ntvCoverUri(coverKeyForEntry(davInst.id, "dav-ext")));
    expect(fake.fetched[1].headers).toBeUndefined();

    // 3. SMB sidecar gets runtime Basic auth header.
    const smbEntry = makeEntry({
      instance: smbInst.id,
      itemId: "smb-1",
      poster: "smb://192.168.1.10/media/home-video.jpg",
    });
    expect(await ensureEntryCover(smbEntry)).toBe(ntvCoverUri(coverKeyForEntry(smbInst.id, "smb-1")));
    expect(fake.fetched[2].headers).toEqual({
      Authorization: `Basic ${Buffer.from("bob:pw", "utf8").toString("base64")}`,
    });

    // 4. Cloud drive `fid:` sidecar resolves via `Sources.resolve` and forwards resolved URL & headers.
    const cloudEntry = makeEntry({
      instance: cloudInst.id,
      itemId: "cloud-1",
      poster: "fid:poster-42",
    });
    expect(await ensureEntryCover(cloudEntry)).toBe(ntvCoverUri(coverKeyForEntry(cloudInst.id, "cloud-1")));
    expect(resolveCalls).toHaveLength(1);
    expect(resolveCalls[0].url).toBe("fid:poster-42");
    expect(fake.fetched[3]).toMatchObject({
      url: "https://dl.quark.example/signed/poster-42.jpg?sig=abc",
      headers: { Cookie: "k=v", Referer: "https://pan.quark.cn/", "User-Agent": "QuarkUA" },
    });
  } finally {
    (Sources as unknown as Record<string, unknown>).resolve = origResolve;
    removeSubscription("cloud-test");
    restoreCovers();
    urls.restore();
    resetCoverMemoryState();
    clearAllInstances();
  }
});

test("covers: Layer 2/3 requires allowVideoExtract, falls back after Layer 1 miss, and respects split negative cache", async () => {
  resetCoverMemoryState();
  clearAllInstances();

  let allowExtractSucceed = true;
  const fake = fakeCovers({
    onFetchImage: async (): Promise<CoverFetchResult> => ({ ok: false, error: "404" }),
    onExtractVideo: async (): Promise<CoverExtractResult> =>
      allowExtractSucceed
        ? { ok: true, layer: "frame", durationMs: 90_000 }
        : { ok: false, error: "unsupported container" },
  });
  const restoreCovers = patchCovers(fake);
  const urls = patchObjectUrls();

  const origDetail = Sources.detail;
  const origResolve = Sources.resolve;
  const origResolverResolve = Resolvers.resolve;
  let detailCalls = 0;

  (Sources as unknown as Record<string, unknown>).detail = async (_ref: PluginRef, id: string): Promise<SourceDetail | null> => {
    detailCalls += 1;
    if (id === "clip-with-sidecar") {
      return {
        item: { id, title: "Clip", aliases: [], ids: {}, people: [] },
        lines: [
          {
            name: "SMB",
            playable: true,
            episodes: [
              {
                name: "Clip.mp4",
                url: "smb://192.168.1.10/videos/Clip.mp4",
                playable: true,
                resolve: false,
                headers: { Authorization: "Basic dGVzdDp0ZXN0" },
                connections: 1,
                subtitles: [],
              },
            ],
          },
        ],
      };
    }
    return {
      item: { id, title: "Cloud Clip", aliases: [], ids: {}, people: [] },
      lines: [
        {
          name: "Original",
          playable: true,
          episodes: [
            {
              name: "Video.mkv",
              url: "fid:vid-1",
              playable: false,
              resolve: true,
              headers: {},
              connections: 4,
              subtitles: [],
            },
          ],
        },
      ],
    };
  };
  (Sources as unknown as Record<string, unknown>).resolve = async (_ref: PluginRef, url: string) => {
    if (url === "fid:vid-1") {
      return {
        url: "https://dl.cloud.example/vid-1.mkv",
        headers: { Cookie: "sid=1" },
        connections: 4,
        expiresAt: null,
        subtitles: [],
      };
    }
    return null;
  };

  try {
    const inst = addInstance("smb", "NAS", { url: "smb://192.168.1.10/videos/" });

    // 1. Entry with broken sidecar: Layer 1 fails under allowVideoExtract=false without calling detail/extractVideo.
    const entry1 = makeEntry({
      instance: inst.id,
      itemId: "clip-with-sidecar",
      poster: "smb://192.168.1.10/videos/missing.jpg",
    });
    expect(await ensureEntryCover(entry1)).toBeNull();
    expect(fake.fetched).toHaveLength(1);
    expect(detailCalls).toBe(0);
    expect(fake.extracted).toHaveLength(0);

    // Second Layer-1-only call hits sidecar negative cache (0 extra fetchImage calls).
    expect(await ensureEntryCover(entry1, { allowVideoExtract: false })).toBeNull();
    expect(fake.fetched).toHaveLength(1);

    // Escalating to allowVideoExtract=true skips failed sidecar and runs Layer 2/3 cleanly!
    const extractedUri = await ensureEntryCover(entry1, { allowVideoExtract: true });
    expect(extractedUri).toBe(ntvCoverUri(coverKeyForEntry(inst.id, "clip-with-sidecar")));
    expect(fake.fetched).toHaveLength(1);
    expect(detailCalls).toBe(1);
    expect(fake.extracted).toHaveLength(1);
    expect(fake.extracted[0]).toMatchObject({
      url: "smb://192.168.1.10/videos/Clip.mp4",
      headers: { Authorization: "Basic dGVzdDp0ZXN0" },
    });

    // 2. Unextractable video enters session negative cache and is invalidated by notifyCoverChanged.
    allowExtractSucceed = false;
    const entry2 = makeEntry({ instance: inst.id, itemId: "rmvb-video", poster: null });
    const key2 = coverKeyForEntry(inst.id, "rmvb-video");
    expect(await ensureEntryCover(entry2, { allowVideoExtract: true })).toBeNull();
    expect(fake.extracted).toHaveLength(2);
    expect(fake.extracted[1]).toMatchObject({
      url: "https://dl.cloud.example/vid-1.mkv",
      headers: { Cookie: "sid=1" },
    });

    // Negative cache blocks repeated extraction attempts in the same session.
    expect(await ensureEntryCover(entry2, { allowVideoExtract: true })).toBeNull();
    expect(fake.extracted).toHaveLength(2);

    // Invalidating via notifyCoverChanged clears negative cache so extraction retries when fixed.
    allowExtractSucceed = true;
    notifyCoverChanged(key2);
    expect(await ensureEntryCover(entry2, { allowVideoExtract: true })).toBe(ntvCoverUri(key2));
    expect(fake.extracted).toHaveLength(3);
  } finally {
    (Sources as unknown as Record<string, unknown>).detail = origDetail;
    (Sources as unknown as Record<string, unknown>).resolve = origResolve;
    (Resolvers as unknown as Record<string, unknown>).resolve = origResolverResolve;
    restoreCovers();
    urls.restore();
    resetCoverMemoryState();
    clearAllInstances();
  }
});

test("covers & remote-image: reactive coverRevision, Layer 4 save/reset/clear, shared LRU lifecycle, and ntv-cover:// interception", async () => {
  resetCoverMemoryState();
  const key = coverKeyForDirect("url:https://cdn.example/demo.mp4");
  const uri = ntvCoverUri(key);
  const fake = fakeCovers({ initialCache: { [key]: TINY_JPEG_BASE64 } });
  const restoreCovers = patchCovers(fake);
  const urls = patchObjectUrls();

  try {
    // 1. Track coverRevision + cachedImageSource reactively inside a mounted NSH root.
    const observedImmediate: Array<string | null> = [];
    const unmount = mount(() => {
      const immediateSig = computed(() => cachedImageSource(uri));
      effect(() => {
        observedImmediate.push(immediateSig());
      });
      return <View />;
    });

    // Initially null in memory LRU before first resolve.
    expect(observedImmediate[observedImmediate.length - 1]).toBeNull();

    // 2. imageSource("ntv-cover://...") resolves via shared LRU cache; aborting one caller does NOT revoke the blob URL.
    const revBefore = coverRevision(key);
    const resolved1 = await imageSource(uri);
    expect(resolved1).toBe("blob:cover-1");
    expect(cachedImageSource(uri)).toBe("blob:cover-1");
    expect(observedImmediate[observedImmediate.length - 1]).toBe("blob:cover-1");
    expect(urls.revoked).toHaveLength(0);

    // Re-calling returns the same shared LRU blob URL without allocating a second object URL.
    expect(await imageSource(uri)).toBe("blob:cover-1");
    expect(urls.created).toHaveLength(1);
    expect(await hasCustomCover(key)).toBe(false);

    // 3. saveCustomCover persists Layer 4, revokes previous blob URL, bumps coverRevision, and refreshes observed Artwork immediately.
    expect(await saveCustomCover(key, TINY_JPEG_BASE64)).toBe(true);
    expect(await hasCustomCover(key)).toBe(true);
    expect(coverRevision(key)).toBeGreaterThan(revBefore);
    expect(urls.revoked).toContain("blob:cover-1");

    // Background refresh triggered by notifyCoverChanged populates the new blob URL.
    await new Promise((r) => setTimeout(r, 15));
    const afterCustom = cachedImageSource(uri);
    expect(afterCustom).not.toBeNull();
    expect(afterCustom).not.toBe("blob:cover-1");
    expect(observedImmediate[observedImmediate.length - 1]).toBe(afterCustom);

    // 4. clearCoverCache removes auto cache while keeping persistent Layer 4 custom cover intact.
    const revBeforeClear = coverRevision(key);
    await clearCoverCache();
    expect(coverRevision(key)).toBeGreaterThan(revBeforeClear);
    expect(await hasCustomCover(key)).toBe(true);
    expect(fake.cache.size).toBe(0);
    expect(fake.custom.has(key)).toBe(true);

    // 5. resetCustomCover removes Layer 4 override; with auto cache cleared, cover resolves to null & imageSource rejects cleanly.
    await resetCustomCover(key);
    expect(await hasCustomCover(key)).toBe(false);
    expect(await resolveCoverBlobUrl(key)).toBeNull();
    await expect(imageSource(uri)).rejects.toThrow("Cover not found");

    // 6. Malformed ntv-cover:// URI is rejected safely.
    expect(cachedImageSource("ntv-cover://../evil")).toBeNull();
    await expect(imageSource("ntv-cover://../evil")).rejects.toThrow("Invalid cover URI");

    unmount();

    // 7. Bounded LRU eviction revokes oldest entries once exceeding COVER_BLOB_MAX_ENTRIES.
    resetCoverMemoryState();
    const revokedBeforeLru = urls.revoked.length;
    for (let i = 0; i < COVER_BLOB_MAX_ENTRIES + 5; i++) {
      const k = `lru_item_${i}`;
      fake.cache.set(k, TINY_JPEG_BASE64);
      const b = await resolveCoverBlobUrl(k);
      expect(b).not.toBeNull();
    }
    expect(urls.revoked.length - revokedBeforeLru).toBe(5);
    expect(cachedCoverBlobUrl("lru_item_0")).toBeNull();
    expect(cachedCoverBlobUrl(`lru_item_${COVER_BLOB_MAX_ENTRIES + 4}`)).not.toBeNull();
  } finally {
    restoreCovers();
    urls.restore();
    resetCoverMemoryState();
  }
});

test("covers: ensureDirectCover and UI display helpers (entryCoverFallbackUri, hasCachedOrSidecarCover, tileDisplayPoster)", async () => {
  resetCoverMemoryState();
  const fake = fakeCovers();
  const restoreCovers = patchCovers(fake);
  const urls = patchObjectUrls();

  try {
    const directKey = coverKeyForDirect("page:https://site.example/v/1");
    const directUri = await ensureDirectCover(directKey, "https://img.example/og.jpg", {
      Referer: "https://site.example/",
    });
    expect(directUri).toBe(ntvCoverUri(directKey));
    expect(fake.fetched).toHaveLength(1);
    expect(fake.fetched[0]).toEqual({
      key: directKey,
      url: "https://img.example/og.jpg",
      headers: { Referer: "https://site.example/" },
    });

    // Video mode uses Covers.extractVideo under the "direct" bucket.
    const videoKey = coverKeyForDirect("url:https://cdn.example/clip.mp4");
    const videoUri = await ensureDirectCover(videoKey, "https://cdn.example/clip.mp4", undefined, {
      isVideo: true,
    });
    expect(videoUri).toBe(ntvCoverUri(videoKey));
    expect(fake.extracted).toHaveLength(1);

    // entryCoverFallbackUri never exposes raw smb:// or fid: directly; switches to ntv-cover:// once cached.
    const smbEntry = makeEntry({
      instance: "smb-1",
      itemId: "item-smb",
      poster: "smb://192.168.1.10/share/poster.jpg",
    });
    expect(hasCachedOrSidecarCover(smbEntry)).toBe(true);
    expect(entryCoverFallbackUri(smbEntry)).toBeNull();
    expect(entryCoverFallbackUri(smbEntry, ntvCoverUri(coverKeyForEntry("smb-1", "item-smb")))).toBe(
      ntvCoverUri(coverKeyForEntry("smb-1", "item-smb")),
    );

    const entryKey = coverKeyForEntry("smb-1", "item-smb");
    fake.cache.set(entryKey, TINY_JPEG_BASE64);
    await resolveCoverBlobUrl(entryKey);
    expect(entryCoverFallbackUri(smbEntry)).toBe(ntvCoverUri(entryKey));

    // tileDisplayPoster prefers explicit override -> scraped poster -> entryCoverFallbackUri.
    expect(
      tileDisplayPoster({ poster: "https://img.douban.example/p.jpg", scraped: true, entries: [smbEntry] }),
    ).toBe("https://img.douban.example/p.jpg");
    expect(
      tileDisplayPoster(
        { poster: "https://img.douban.example/p.jpg", scraped: true, entries: [smbEntry] },
        ntvCoverUri(entryKey),
      ),
    ).toBe(ntvCoverUri(entryKey));
    expect(
      tileDisplayPoster({ poster: "smb://192.168.1.10/share/poster.jpg", scraped: false, entries: [smbEntry] }),
    ).toBe(ntvCoverUri(entryKey));
  } finally {
    restoreCovers();
    urls.restore();
    resetCoverMemoryState();
  }
});
