// Unit tests for notification bar and lock screen actions reaching the playback page.
import { expect, test } from "nsh/test";
import { applyMediaAction, type MediaTarget } from "./media-actions";

/** Records the calls made on the target. */
function target(position: number, duration: number, hasNext: boolean) {
  const calls: string[] = [];
  const t: MediaTarget = {
    play: () => calls.push("play"),
    pause: () => calls.push("pause"),
    seek: (s) => calls.push(`seek ${s}`),
    position: () => position,
    duration: () => duration,
    hasNext: () => hasNext,
    next: () => calls.push("next"),
  };
  return { t, calls };
}

test("通知操作：播放、暂停、跳转限定在本集范围内", () => {
  const { t, calls } = target(100, 2700, true);
  applyMediaAction({ action: "play" }, t);
  applyMediaAction({ action: "pause" }, t);
  applyMediaAction({ action: "seek", position: 3000 }, t);
  applyMediaAction({ action: "seek", position: -5 }, t);
  applyMediaAction({ action: "skip", delta: 10 }, t);
  applyMediaAction({ action: "skip", delta: -200 }, t);
  expect(calls).toEqual(["play", "pause", "seek 2700", "seek 0", "seek 110", "seek 0"]);
});

test("通知操作：时长未知时不前后跳，没有下一集时不换集", () => {
  const { t, calls } = target(0, 0, false);
  applyMediaAction({ action: "skip", delta: 10 }, t);
  applyMediaAction({ action: "next" }, t);
  applyMediaAction({ action: "seek", position: 30 }, t);
  expect(calls).toEqual(["seek 30"]);
  const withNext = target(0, 0, true);
  applyMediaAction({ action: "next" }, withNext.t);
  expect(withNext.calls).toEqual(["next"]);
});
