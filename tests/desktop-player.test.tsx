// Desktop player UX flow tests: real Window fullscreen synchronization (F, button, double-click, Escape),
// desktop pointer interaction (click-to-pause, double-click fullscreen, mouse-move activity, controls auto-hide),
// extended keyboard shortcuts (Space/K/J/L/M/N/0-9), inline mute & volume slider,
// hidden lock/brightness/Downloads/Cast controls, and windowed desktop title bar.
import { expect, open, test } from "nsh/test";
import type { Chapter } from "../components/VideoPlayer";
import { wheelVolumeDelta } from "../components/player/PlayerPointer";
import { cmsWith, DESKTOP, openApp } from "./fixtures";

async function openDesktopPlayer(extra: Record<string, unknown> = {}) {
  const app = await openApp({
    ...DESKTOP,
    ...cmsWith("肖申克的救赎", "1994"),
    ...extra,
  });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.waitFor("role:button[播放]");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  return app;
}

test("Desktop player: windowed top bar, inline volume & mute, no lock/Downloads/Cast, real Window fullscreen sync", async () => {
  const app = await openDesktopPlayer();

  // Windowed desktop player shows its draggable title bar and inline volume/mute controls; hides Cast, Download, Lock.
  expect(app.shows("id:desktop-player-titlebar")).toBe(true);
  expect(app.count("role:button[静音]")).toBe(1);
  expect(app.count("label:音量")).toBe(1);
  expect(app.count("role:button[下载]")).toBe(0);
  expect(app.count("role:button[投屏]")).toBe(0);
  expect(app.count("role:button[锁屏]")).toBe(0);

  // Press F -> enters real Window fullscreen, hides windowed title bar, keeps lock hidden.
  await app.keyboard.press("f");
  await app.waitUntil(() => app.window("main").state()?.mode === "fullScreen");
  expect(app.shows("id:desktop-player-titlebar")).toBe(false);
  expect(app.count("role:button[锁屏]")).toBe(0);
  await app.waitFor("role:button[退出全屏]");

  // Escape / back exits fullscreen back to normal window mode without popping the player page.
  await app.back();
  await app.waitUntil(() => app.window("main").state()?.mode === "normal");
  expect(app.shows("id:desktop-player-titlebar")).toBe(true);

  // Fullscreen button toggles Window mode cleanly too.
  await app.press("role:button[全屏]");
  await app.waitUntil(() => app.window("main").state()?.mode === "fullScreen");
  await app.press("role:button[退出全屏]");
  await app.waitUntil(() => app.window("main").state()?.mode === "normal");
});

test("Desktop player keyboard shortcuts: Space/K pause & resume, M mute, N next episode, Up/Down volume HUD", async () => {
  const app = await openDesktopPlayer({ clock: {} });

  // While playing, controls auto-hide after 3s; pressing Space pauses and keeps controls visible past 3.5s.
  await app.keyboard.press("Space");
  await app.wait(3500);
  expect(app.shows("role:button[全屏]")).toBe(true);

  // Pressing K resumes playback so controls auto-hide again after 3s.
  await app.keyboard.press("k");
  await app.wait(3200);
  await app.waitUntil(() => !app.shows("role:button[全屏]"));

  // M wakes controls and toggles Mute <-> Unmute button state.
  await app.keyboard.press("m");
  await app.waitFor("role:button[取消静音]");
  await app.keyboard.press("m");
  await app.waitFor("role:button[静音]");

  // ArrowUp adjusts volume and shows the volume HUD (never brightness).
  await app.keyboard.press("ArrowUp");
  await app.waitFor("label:音量 60%");

  // N advances directly to episode 2.
  await app.keyboard.press("n");
  await app.waitFor("甲站 · 第02集");
});

test("Desktop player pointer: single click pauses, double click toggles fullscreen, auto-hide & mouse hover restore controls", async () => {
  const app = await openDesktopPlayer({ clock: {} });
  expect(app.shows("role:button[暂停]")).toBe(true);

  // Single click on video pointer surface pauses playback (keeping controls visible past 3.5s).
  await app.press("id:player-pointer");
  await app.wait(300);
  expect(app.shows("role:button[播放]")).toBe(true);
  await app.wait(3200);
  expect(app.shows("role:button[全屏]")).toBe(true);

  // Second single click resumes playback.
  await app.press("id:player-pointer");
  await app.wait(300);
  expect(app.shows("role:button[暂停]")).toBe(true);

  // Double-click enters fullscreen (two rapid presses within 250ms).
  await app.press("id:player-pointer");
  await app.wait(50);
  await app.press("id:player-pointer");
  await app.waitUntil(() => app.window("main").state()?.mode === "fullScreen");

  // After 3s of idle playback in fullscreen, controls auto-hide (and cursor switches to "none").
  await app.wait(3200);
  await app.waitUntil(() => !app.shows("role:button[退出全屏]"));

  // Moving/hovering pointer over the video wakes controls back up and restores the default cursor.
  await app.hover("id:player-pointer");
  await app.waitFor("role:button[退出全屏]");

  // Leaving player exits fullscreen and restores normal window mode cleanly.
  await app.back();
  await app.waitUntil(() => app.window("main").state()?.mode === "normal");
  await app.back();
  await app.waitFor("role:button[播放]");
});

test("Desktop player controls hover pauses auto-hide and wheelVolumeDelta maps wheel direction & clamping", async () => {
  expect(Math.round(wheelVolumeDelta(-1, "lines") * 100)).toBe(5);
  expect(Math.round(wheelVolumeDelta(2, "lines") * 100)).toBe(-10);
  expect(Math.round(wheelVolumeDelta(-10, "lines") * 100)).toBe(20);
  expect(Math.round(wheelVolumeDelta(120, "points") * 100)).toBe(-5);
  expect(wheelVolumeDelta(0, "lines")).toBe(0);

  const app = await openDesktopPlayer({ clock: {} });

  // Hovering the bottom control bar keeps controls visible well past the 3s auto-hide timeout.
  await app.hover("role:button[全屏]");
  await app.wait(4000);
  expect(app.shows("role:button[全屏]")).toBe(true);

  // Moving pointer away from controls onto the video allows auto-hide after 3s.
  await app.hover("id:player-pointer");
  await app.wait(3200);
  await app.waitUntil(() => !app.shows("role:button[全屏]"));
});

test("Desktop player polish: seamless transparent top bar, suppressed windowed overlay title, 36pt/32pt sizing, and floating right Settings inspector", async () => {
  const app = await openDesktopPlayer();

  // Seamless transparent windowed top bar (no opaque fill) and suppressed redundant overlay title.
  const topBar = app.layout("id:desktop-player-titlebar")!;
  const topBarStyle = app.viewStyle("id:desktop-player-titlebar");
  expect(topBar.height).toBe(44);
  expect(topBarStyle?.backgroundColor ?? null).toBeNull();
  expect(app.count("id:player-overlay-title")).toBe(0);

  // Comfortable 4pt desktop transport (36pt) and Chip (32pt) sizing.
  expect(app.layout("role:button[暂停]")!.height).toBe(36);
  expect(app.layout("role:button[静音]")!.height).toBe(36);
  expect(app.layout("role:button[全屏]")!.height).toBe(36);
  expect(app.layout("role:button[第01集]")!.height).toBe(32);

  // Entering fullscreen reveals the overlay title inside the video canvas.
  await app.keyboard.press("f");
  await app.waitUntil(() => app.window("main").state()?.mode === "fullScreen");
  expect(app.count("id:player-overlay-title")).toBe(1);
  await app.back();
  await app.waitUntil(() => app.window("main").state()?.mode === "normal");
  expect(app.count("id:player-overlay-title")).toBe(0);

  // Opening Player Settings shows a floating right inspector card aligned cleanly below the top caption band.
  await app.press("role:button[播放设置]");
  await app.waitFor("id:desktop-right-panel-card");
  const card = app.layout("id:desktop-right-panel-card")!;
  expect(card.width).toBe(380);
  expect(card.x + card.width).toBeLessThanOrEqual(1280);
  await app.press("role:button[关闭]");
  await app.waitFor("id:desktop-right-panel-card", { state: "gone" });
});

test("Desktop clickable chapter pill opens ChapterPanel and seeks to selected chapter", async () => {
  const chapters: Chapter[] = [
    { time: 0, title: "Opening", kind: "intro" },
    { time: 90, title: "Part 1" },
    { time: 600 },
    { time: 1080, title: "Ending", kind: "outro" },
  ];
  const app = await open("./player-batch1-harness.tsx", {
    ...DESKTOP,
    locale: "zh-CN",
    host: { params: { mode: "chapters", chapters, duration: 1200, time: 10 } },
  });

  await app.waitFor("id:active-chapter-pill");
  await app.press("id:active-chapter-pill");
  await app.waitFor("id:chapter-panel-list");
  expect(app.shows("Opening")).toBe(true);
  expect(app.shows("Part 1")).toBe(true);
  expect(app.shows("01:30")).toBe(true);

  await app.press("Part 1");
  await app.waitFor("id:chapter-panel-list", { state: "gone" });
  await app.waitFor("text:time:90");
});
