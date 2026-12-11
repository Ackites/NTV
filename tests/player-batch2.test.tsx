// Batch 2 Wave 2A player tests:
// - Deterministic cover key computation (`playerCoverKey`) across source, unscraped `source:<id>`, direct, and Stremio sessions
// - `PlayerSettings` "Set Frame as Cover" visibility (local vs casting, supported vs unsupported, ZH & EN locales, zero explanatory copy)
// - End-to-end `captureCover` command dispatch -> `onCoverCaptured` -> `notifyCoverChanged` + live cover cache invalidation + success/failure toast
import { computed, effect, mount, View } from "nsh";
import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { Covers } from "ntv-player";
import { PlayerSettings } from "../components/player/PlayerSettings";
import { coverRevision, resetCoverMemoryState } from "../lib/covers";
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
import { cachedImageSource, imageSource } from "../lib/remote-image";
import { createCoverCapture, playerCoverKey } from "../pages/Player";
import { cmsWith, fakeCovers, openApp, openShawshank, playShawshank, TINY_JPEG_BASE64 } from "./fixtures";

function patchCoversModule(fake: ReturnType<typeof fakeCovers>) {
  const mut = Covers as unknown as Record<string, unknown>;
  const orig = {
    get: Covers.get,
    has: Covers.has,
    saveCustom: Covers.saveCustom,
    removeCustom: Covers.removeCustom,
  };
  mut.get = async (key: string) => fake.module["Covers.get"](key);
  mut.has = async (key: string) => fake.module["Covers.has"](key);
  mut.saveCustom = async (key: string, b64: string) => fake.module["Covers.saveCustom"](key, b64);
  mut.removeCustom = async (key: string) => fake.module["Covers.removeCustom"](key);
  return () => {
    mut.get = orig.get;
    mut.has = orig.has;
    mut.saveCustom = orig.saveCustom;
    mut.removeCustom = orig.removeCustom;
  };
}

function patchObjectUrls() {
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  let seq = 0;
  const created: string[] = [];
  const revoked: string[] = [];
  URL.createObjectURL = () => {
    const id = `blob:player-cover-${++seq}`;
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

test("playerCoverKey: derives entry keys for source/unscraped items, direct keys for direct catalog, and null for Stremio", () => {
  // Catalog-scraped source item.
  expect(playerCoverKey({ catalog: "douban", id: "movie/1292052" }, "nas", "item-1")).toBe(
    coverKeyForEntry("nas", "item-1"),
  );
  // Unscraped source:<instanceId> item.
  expect(playerCoverKey({ catalog: sourceCatalogKey("webdav-1"), id: "clip-9" }, "webdav-1", "clip-9")).toBe(
    coverKeyForEntry("webdav-1", "clip-9"),
  );
  // Direct URL / web page / torrent items under catalog: "direct".
  const urlId = directUrlId("https://cdn.example/demo.mp4");
  const pageId = directPageId("https://video.example/watch/1");
  const torrentId = directTorrentId("08ada5a7a6183aae1e09d831df6748d566095a10");
  expect(playerCoverKey({ catalog: DIRECT_CATALOG, id: urlId }, DIRECT_CATALOG, urlId)).toBe(coverKeyForDirect(urlId));
  expect(playerCoverKey({ catalog: DIRECT_CATALOG, id: pageId }, DIRECT_CATALOG, pageId)).toBe(
    coverKeyForDirect(pageId),
  );
  expect(
    playerCoverKey({ catalog: DIRECT_CATALOG, id: torrentId }, "torrent", "08ada5a7a6183aae1e09d831df6748d566095a10"),
  ).toBe(coverKeyForDirect(torrentId));

  // Pure Stremio or missing IDs do not expose local cover keys.
  expect(playerCoverKey({ catalog: "stremio:addon-1", id: "tt0111161" }, "stremio:addon-1", "tt0111161")).toBeNull();
  expect(playerCoverKey({ catalog: "douban", id: "movie/1" }, "stremio", "tt0111161")).toBeNull();
  expect(playerCoverKey({ catalog: "douban", id: "movie/1" }, "nas", "")).toBeNull();
});

test("createCoverCapture: dispatches captureCover command, refreshes coverRevision/Artwork on ok, and surfaces localized success/failure toasts", async () => {
  resetCoverMemoryState();
  setLocale("zh-CN");
  const key = coverKeyForEntry("nas", "video-42");
  const uri = ntvCoverUri(key);
  const fake = fakeCovers({ initialCache: { [key]: TINY_JPEG_BASE64 } });
  const restoreCovers = patchCoversModule(fake);
  const urls = patchObjectUrls();

  try {
    const commands: Array<{ name: string; args?: unknown }> = [];
    const toasts: Array<{ message: string; tone: "ok" | "error" }> = [];
    const capturedUris: string[] = [];
    const observedImmediate: Array<string | null> = [];
    let closedSettings = 0;

    let controller!: ReturnType<typeof createCoverCapture>;
    const unmount = mount(() => {
      controller = createCoverCapture({
        key: () => key,
        player: () => ({
          command: (name, args) => {
            commands.push({ name, args });
          },
        }),
        onBeforeCapture: () => {
          closedSettings += 1;
        },
        onCaptured: (nextUri) => {
          capturedUris.push(nextUri);
        },
        onToast: (message, tone) => {
          toasts.push({ message, tone });
        },
      });
      const immediate = computed(() => cachedImageSource(uri));
      effect(() => {
        observedImmediate.push(immediate());
      });
      return (
        <View>
          <PlayerSettings
            skip={{ intro: 0, outro: 0 }}
            time={45}
            duration={1200}
            onSkip={() => {}}
            audio={[]}
            text={[]}
            textOff
            onTrack={() => {}}
            heights={[]}
            info={null}
            subtitleDelay={0}
            onSubtitleDelay={() => {}}
            audioDelay={0}
            onAudioDelay={() => {}}
            onCaptureCover={() => {
              controller.capture();
            }}
          />
        </View>
      );
    });

    // Prime the shared LRU cache so we can prove `notifyCoverChanged` invalidates & reloads live.
    const initialBlob = await imageSource(uri);
    expect(initialBlob).toBe("blob:player-cover-1");
    expect(observedImmediate[observedImmediate.length - 1]).toBe("blob:player-cover-1");
    const revBefore = coverRevision(key);

    // Trigger capture -> closes settings and sends `captureCover` command with exact `{ key }`.
    expect(controller.capture()).toBe(true);
    expect(closedSettings).toBe(1);
    expect(commands).toEqual([{ name: "captureCover", args: { key } }]);

    // Simulate native `onCoverCaptured` success (after native wrote the captured frame into Layer 4 custom storage).
    fake.custom.set(key, TINY_JPEG_BASE64);
    controller.onCoverCaptured({ key, ok: true });

    expect(coverRevision(key)).toBeGreaterThan(revBefore);
    expect(urls.revoked).toContain("blob:player-cover-1");
    expect(capturedUris).toEqual([uri]);
    expect(toasts).toEqual([{ message: "已设为封面", tone: "ok" }]);

    // Background refresh kicked off by `notifyCoverChanged` populates a fresh blob URL for observed `<Artwork>`.
    await new Promise((r) => setTimeout(r, 20));
    const refreshedBlob = cachedImageSource(uri);
    expect(refreshedBlob).not.toBeNull();
    expect(refreshedBlob).not.toBe("blob:player-cover-1");
    expect(observedImmediate[observedImmediate.length - 1]).toBe(refreshedBlob);

    // Simulate native `onCoverCaptured` failure with explicit reason and without reason (ZH + EN).
    const revAfterSuccess = coverRevision(key);
    controller.onCoverCaptured({ key, ok: false, error: "no video frame" });
    expect(coverRevision(key)).toBe(revAfterSuccess);
    expect(toasts[1]).toEqual({ message: "封面设置失败：no video frame", tone: "error" });

    controller.onCoverCaptured({ key, ok: false });
    expect(toasts[2]).toEqual({ message: "封面设置失败：失败", tone: "error" });

    setLocale("en-US");
    controller.onCoverCaptured({ key, ok: true });
    controller.onCoverCaptured({ key, ok: false, error: "encoder failed" });
    expect(toasts[3]).toEqual({ message: "Cover saved", tone: "ok" });
    expect(toasts[4]).toEqual({ message: "Cover failed: encoder failed", tone: "error" });

    // Null key guard: capture() returns false without dispatching commands.
    const noKeyController = createCoverCapture({
      key: () => null,
      player: () => ({
        command: (name, args) => {
          commands.push({ name, args });
        },
      }),
      onToast: () => {},
    });
    expect(noKeyController.capture()).toBe(false);
    expect(commands).toHaveLength(1);

    unmount();
  } finally {
    setLocale("zh-CN");
    restoreCovers();
    urls.restore();
    resetCoverMemoryState();
  }
});

test("PlayerSettings (full app): renders Set Frame as Cover in ZH/EN with zero explanatory copy, closes panel on press, and hides while casting", async () => {
  const cast = {
    "Cast.discover": () => {},
    "Cast.devices": () => ({ searching: false, devices: [{ id: "uuid:tv", name: "客厅电视" }], error: null }),
    "Cast.start": () => {},
    "Cast.status": () => ({
      state: "playing",
      device: "uuid:tv",
      deviceName: "客厅电视",
      position: 30,
      duration: 2400,
      volume: 50,
      speed: 1,
      supportedSpeeds: [1, 1.5],
      subtitle: -1,
      error: null,
    }),
    "Cast.stop": () => {},
    "Cast.play": () => {},
    "Cast.pause": () => {},
    "Cast.seek": () => {},
    "Cast.volume": () => {},
    "Cast.setSpeed": () => {},
    "Cast.setSubtitle": () => {},
  };

  // Chinese locale: visible in local playback settings, zero explanatory copy, closes panel on press.
  const base = cmsWith("肖申克的救赎", "1994");
  const app = await openApp({ ...base, modules: { "ntv-player": cast } });
  await playShawshank(app);
  await app.press("role:button[播放设置]");
  await app.waitFor("当前帧设为封面");

  const panelTexts = app.texts().slice(app.texts().indexOf("播放设置"));
  for (const line of panelTexts) {
    expect(line).not.toMatch(/[。！？]|说明|提示|用于|automatically|when playing/i);
  }

  await app.press("当前帧设为封面");
  await app.waitUntil(() => app.count("当前帧设为封面") === 0);

  // While casting: Set Frame as Cover must be hidden (local mpv frame capture does not apply on TV renderer).
  await app.press("role:button[投屏]");
  await app.press("客厅电视");
  await app.waitFor("客厅电视 · 播放中");
  await app.press("role:button[播放设置]");
  await app.waitFor("跳过片头");
  expect(app.count("当前帧设为封面")).toBe(0);

  // English locale smoke test.
  const enApp = await openApp({ ...base, locale: "en-US" });
  await openShawshank(enApp);
  await enApp.press("role:button[Play]");
  await enApp.waitFor("甲站 · 第01集");
  await enApp.press("role:button[Playback settings]");
  await enApp.waitFor("Set Frame as Cover");
  await enApp.press("Set Frame as Cover");
  await enApp.waitUntil(() => enApp.count("Set Frame as Cover") === 0);
});
