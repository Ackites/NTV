// Headless NSH tests for live-stream session transitions, stall debouncing, and live HUD controls/settings.
import { expect, open, test } from "nsh/test";

const HARNESS = "./session-live.harness.tsx";

test("live stream exits initial stall on load/progress, debounces rebuffering, and skips VOD seeks/history", async () => {
  const app = await open(HARNESS, { clock: {}, locale: "en-US" });
  // Initially loading before onLoad: stalled=true, not live yet.
  await app.waitFor("live=false stalled=true rate=1 time=0 dur=0 cmds=0");

  // Live stream finishes initial load with duration=0 -> immediately clears stall and enters live mode.
  await app.press("load-live");
  await app.waitFor("live=true stalled=false rate=1 time=0 dur=0 cmds=0");
  await app.waitFor("LIVE");

  // VOD-only transport & top-bar controls are hidden for live broadcasts.
  expect(app.count("role:button[Back 10 seconds]")).toBe(0);
  expect(app.count("role:button[Forward 10 seconds]")).toBe(0);
  expect(app.count("role:button[Next episode]")).toBe(0);
  expect(app.count("role:button[Download]")).toBe(0);

  // Boost and seek/skip attempts are ignored on live streams.
  await app.press("boost-on");
  await app.press("seek-try");
  await app.press("skip-try");
  await app.waitFor("live=true stalled=false rate=1 time=0 dur=0 cmds=0");

  // Brief rebuffering (<600ms STALL_DELAY) does not flash stalled=true; sustained buffering (>600ms) does.
  await app.press("buf-on");
  await app.wait(300);
  await app.waitFor("live=true stalled=false rate=1 time=0 dur=0 cmds=0");
  await app.wait(400);
  await app.waitFor("live=true stalled=true rate=1 time=0 dur=0 cmds=0");

  // Advancing playback progress clears stuck buffering immediately (no infinite stall spinner).
  await app.press("progress-live-1");
  await app.waitFor("live=true stalled=false rate=1 time=1 dur=0 cmds=0");
  await app.press("buf-on");
  await app.wait(700);
  await app.waitFor("live=true stalled=true rate=1 time=1 dur=0 cmds=0");
  await app.press("progress-live-2");
  await app.waitFor("live=true stalled=false rate=1 time=2 dur=0 cmds=0");

  // Live broadcasts never record watch-progress entries in history storage.
  expect(app.storage()["ntv.history.v3"]).toBeUndefined();
});

test("live stream clears stall even if progress arrives before onLoad, and flips back to VOD on finite duration", async () => {
  const app = await open(HARNESS, { clock: {}, locale: "en-US" });
  await app.waitFor("live=false stalled=true rate=1 time=0 dur=0 cmds=0");

  // Frames render (progress > 0 with duration=0) before onLoad -> clears stall spinner cleanly.
  await app.press("progress-live-1");
  await app.waitFor("live=true stalled=false rate=1 time=1 dur=0 cmds=0");
  await app.waitFor("LIVE");

  // If a finite VOD duration later arrives, live mode turns off and seek/download controls reappear.
  await app.press("progress-vod");
  await app.waitFor("live=false stalled=false rate=1 time=10 dur=3600 cmds=0");
  expect(app.count("LIVE")).toBe(0);
  expect(app.count("role:button[Back 10 seconds]")).toBe(1);
  expect(app.count("role:button[Forward 10 seconds]")).toBe(1);
  expect(app.count("role:button[Download]")).toBe(1);
});

test("PlayerSettings hides speed and intro/outro skip for live streams while keeping aspect and decoder", async () => {
  const app = await open(HARNESS, { clock: {}, locale: "en-US" });
  await app.press("load-vod");
  await app.press("toggle-settings");
  await app.waitFor("Speed");
  await app.waitFor("Skip the intro");
  await app.waitFor("Skip the credits");
  await app.waitFor("Aspect ratio");
  await app.waitFor("Decoder");

  // Switching to explicit live immediately hides Speed and Skip intro/outro.
  await app.press("explicit-live");
  await app.waitUntil(() => app.count("Speed") === 0);
  expect(app.count("Skip the intro")).toBe(0);
  expect(app.count("Skip the credits")).toBe(0);
  expect(app.count("Aspect ratio")).toBe(1);
  expect(app.count("Decoder")).toBe(1);
});
