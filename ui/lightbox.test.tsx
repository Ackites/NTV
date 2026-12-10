// Unit tests for lightbox carousel geometry, slide windowing, prefetch ordering, swipe physics and wheel paging.
import { expect, test } from "nsh/test";
import {
  clampIndex,
  clampSpringVelocity,
  createPrefetchTracker,
  createWheelPager,
  jumpStartOffset,
  MAX_SPRING_VELOCITY,
  mountedSlideIndices,
  prefetchIndices,
  resolveSwipeTarget,
  SLIDE_GAP,
  slideStride,
  stageBox,
} from "./lightbox-carousel";

test("lightbox-carousel: stageBox fits mixed aspect ratios inside safe area without distortion", () => {
  const portrait = { width: 390, height: 844 };
  const insets = { top: 44, right: 0, bottom: 34, left: 0 };
  // 16:9 still constrained by portrait width
  expect(stageBox(portrait, insets, 16 / 9)).toEqual({ width: 390, height: 219 });
  // Ultra-wide 2.39:1 still
  expect(stageBox(portrait, insets, 2.39)).toEqual({ width: 390, height: 163 });
  // Tall 2:3 portrait still constrained by height on landscape viewport
  const landscape = { width: 844, height: 390 };
  expect(stageBox(landscape, { top: 0, right: 44, bottom: 20, left: 44 }, 2 / 3)).toEqual({ width: 247, height: 370 });
  // Invalid ratio falls back cleanly to 16:9
  expect(stageBox(portrait, insets, Number.NaN)).toEqual({ width: 390, height: 219 });
});

test("lightbox-carousel: mountedSlideIndices keeps ±1 at rest, retains departing trail, and bounds memory", () => {
  expect(mountedSlideIndices(0, 0, 0)).toEqual([]);
  expect(mountedSlideIndices(0, 0, 1)).toEqual([0]);
  expect(mountedSlideIndices(0, 0, 5)).toEqual([0, 1]);
  expect(mountedSlideIndices(2, 2, 5)).toEqual([1, 2, 3]);
  expect(mountedSlideIndices(4, 4, 5)).toEqual([3, 4]);
  // Mid-flight rapid stepping from 0 -> 3 keeps departing slides visible until settled
  expect(mountedSlideIndices(3, 0, 10)).toEqual([0, 1, 2, 3, 4]);
  // Long rapid travel through 50 images stays strictly O(1) bounded around active
  expect(mountedSlideIndices(20, 0, 50)).toEqual([17, 18, 19, 20, 21]);
  expect(mountedSlideIndices(10, 40, 50)).toEqual([9, 10, 11, 12, 13]);
});

test("lightbox-carousel: prefetchIndices prioritizes travel direction beyond mounted ±1 neighbors", () => {
  expect(prefetchIndices(0, 1, 1)).toEqual([]);
  expect(prefetchIndices(0, 2, 1)).toEqual([]);
  // Moving forward from index 2 in a 10-image gallery: +2, -2, +3
  expect(prefetchIndices(2, 10, 1)).toEqual([4, 0, 5]);
  // Moving backward from index 5: -2, +2, -3
  expect(prefetchIndices(5, 10, -1)).toEqual([3, 7, 2]);
  // Edges never emit out-of-bounds indices
  expect(prefetchIndices(0, 4, 1)).toEqual([2, 3]);
  expect(prefetchIndices(3, 4, -1)).toEqual([1, 0]);
});

test("lightbox-carousel: resolveSwipeTarget handles slow drags, fast flicks, reversals, edges, and mid-spring catches", () => {
  const stride = slideStride(390);
  expect(stride).toBe(390 + SLIDE_GAP);

  // Single image always stays at 0
  expect(
    resolveSwipeTarget({ translationX: -180, velocityX: -900, activeIndex: 0, stride, total: 1, cancelled: false }),
  ).toBe(0);

  // Cancelled gesture snaps back to activeIndex
  expect(
    resolveSwipeTarget({ translationX: -200, velocityX: -800, activeIndex: 1, stride, total: 5, cancelled: true }),
  ).toBe(1);

  // Small slow drag stays on current slide
  expect(
    resolveSwipeTarget({ translationX: -35, velocityX: 0, activeIndex: 1, stride, total: 5, cancelled: false }),
  ).toBe(1);

  // Slow drag past distance threshold (~90pt) advances one slide
  expect(
    resolveSwipeTarget({ translationX: -110, velocityX: 0, activeIndex: 1, stride, total: 5, cancelled: false }),
  ).toBe(2);

  // Short fast flick left advances one slide
  expect(
    resolveSwipeTarget({ translationX: -24, velocityX: -650, activeIndex: 1, stride, total: 5, cancelled: false }),
  ).toBe(2);

  // Dragging partway toward next (-100pt) then flicking back right (+900 or +1800 pt/s) cancels cleanly onto activeIndex without overshooting backward
  expect(
    resolveSwipeTarget({ translationX: -100, velocityX: 900, activeIndex: 1, stride, total: 5, cancelled: false }),
  ).toBe(1);
  expect(
    resolveSwipeTarget({ translationX: -100, velocityX: 1800, activeIndex: 1, stride, total: 5, cancelled: false }),
  ).toBe(1);

  // Dragging past left/right boundaries clamps cleanly
  expect(
    resolveSwipeTarget({ translationX: 140, velocityX: 800, activeIndex: 0, stride, total: 3, cancelled: false }),
  ).toBe(0);
  expect(
    resolveSwipeTarget({ translationX: -140, velocityX: -800, activeIndex: 2, stride, total: 3, cancelled: false }),
  ).toBe(2);

  // Rapid consecutive swipe caught mid-spring (activeIndex already 1): second left flick advances to 2 instead of being swallowed by spring lag
  expect(
    resolveSwipeTarget({ translationX: -80, velocityX: -700, activeIndex: 1, stride, total: 6, cancelled: false }),
  ).toBe(2);

  // Tiny forward brush caught mid-spring finishes landing on activeIndex (1) instead of snapping backward to 0
  expect(
    resolveSwipeTarget({ translationX: -10, velocityX: 0, activeIndex: 1, stride, total: 6, cancelled: false }),
  ).toBe(1);

  // Firm opposite-direction pull mid-spring retreats cleanly from activeIndex (1 -> 0)
  expect(
    resolveSwipeTarget({ translationX: 120, velocityX: 400, activeIndex: 1, stride, total: 6, cancelled: false }),
  ).toBe(0);

  // Long drag across multiple slides lands on the dragged slide count, while a sharp opposite flick cancels back to activeIndex
  expect(
    resolveSwipeTarget({ translationX: -2.6 * stride, velocityX: -100, activeIndex: 0, stride, total: 5, cancelled: false }),
  ).toBe(3);
  expect(
    resolveSwipeTarget({ translationX: -0.6 * stride, velocityX: 2000, activeIndex: 1, stride, total: 5, cancelled: false }),
  ).toBe(1);
  // Narrow viewport: dragging past 0.5 * stride then flicking hard in the opposite direction cancels cleanly instead of advancing
  const narrowStride = slideStride(320);
  expect(
    resolveSwipeTarget({ translationX: -175, velocityX: 2200, activeIndex: 1, stride: narrowStride, total: 5, cancelled: false }),
  ).toBe(1);
  expect(
    resolveSwipeTarget({ translationX: 175, velocityX: -2200, activeIndex: 1, stride: narrowStride, total: 5, cancelled: false }),
  ).toBe(1);
});

test("lightbox-carousel: jumpStartOffset, clampIndex, and clampSpringVelocity bound extreme inputs", () => {
  expect(clampIndex(-5, 4)).toBe(0);
  expect(clampIndex(99, 4)).toBe(3);
  expect(clampIndex(1, 0)).toBe(0);

  expect(clampSpringVelocity(Number.NaN)).toBe(0);
  expect(clampSpringVelocity(9999)).toBe(MAX_SPRING_VELOCITY);
  expect(clampSpringVelocity(-9999)).toBe(-MAX_SPRING_VELOCITY);

  // Adjacent / 2-step moves animate continuously from live track position
  expect(jumpStartOffset(0, 1, 400)).toBeNull();
  expect(jumpStartOffset(0, 2, 400)).toBeNull();
  // Long Home/End jumps reposition one slide away so the target glides in without blank gaps
  expect(jumpStartOffset(0, 10, 400)).toBe(-9 * 400);
  expect(jumpStartOffset(10, 0, 400)).toBe(-1 * 400);
});

test("lightbox-carousel: createWheelPager steps cleanly on wheel notches and coalesces trackpad momentum", () => {
  const steps: number[] = [];
  const wheel = createWheelPager((d) => steps.push(d));

  // Mouse wheel line notches: first steps immediately, rapid duplicate inside cooldown ignored, next after cooldown steps
  expect(wheel.handle({ deltaX: 0, deltaY: 1, deltaMode: "lines", now: 1000 })).toBe(true);
  expect(wheel.handle({ deltaX: 0, deltaY: 1, deltaMode: "lines", now: 1050 })).toBe(false);
  expect(wheel.handle({ deltaX: 0, deltaY: -1, deltaMode: "lines", now: 1150 })).toBe(true);
  expect(steps).toEqual([1, -1]);

  // Trackpad points accumulate across frames, suppress momentum inside cooldown, and reset on reversal
  expect(wheel.handle({ deltaX: 20, deltaY: 0, deltaMode: "points", now: 2000 })).toBe(false);
  expect(wheel.handle({ deltaX: 32, deltaY: 0, deltaMode: "points", now: 2020 })).toBe(true);
  expect(wheel.handle({ deltaX: 80, deltaY: 0, deltaMode: "points", now: 2100 })).toBe(false);
  // Reverse direction after cooldown
  expect(wheel.handle({ deltaX: -25, deltaY: 0, deltaMode: "points", now: 2300 })).toBe(false);
  expect(wheel.handle({ deltaX: 10, deltaY: 0, deltaMode: "points", now: 2320 })).toBe(false);
  expect(wheel.handle({ deltaX: -50, deltaY: 0, deltaMode: "points", now: 2350 })).toBe(true);
  expect(steps).toEqual([1, -1, 1, -1]);
});

test("lightbox-carousel: createPrefetchTracker keeps in-flight downloads alive across 0 -> 1 and aborts only out-of-window URLs", async () => {
  const tracker = createPrefetchTracker();
  const images = Array.from({ length: 6 }, (_, i) => `https://img.test/p${i}.jpg`);
  const started: Array<{ src: string; signal: AbortSignal; resolve: () => void; reject: (err: Error) => void }> = [];

  const runner = {
    isCached: () => false,
    warm: () => {},
    load: (src: string, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        const entry = { src, signal, resolve, reject };
        started.push(entry);
        signal.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
      }),
  };

  const syncStep = (index: number, settled: number, dir: number) => {
    const order = prefetchIndices(index, images.length, dir);
    const keep = new Set<string>();
    for (const i of mountedSlideIndices(index, settled, images.length)) keep.add(images[i]);
    const targets = order.map((i) => {
      keep.add(images[i]);
      return images[i];
    });
    tracker.markSeen(images[index]);
    tracker.sync(keep, targets, runner);
  };

  // At index 0: starts in-flight prefetch for p2 and p3
  syncStep(0, 0, 1);
  expect(started.map((s) => s.src)).toEqual([images[2], images[3]]);
  expect(started[0].signal.aborted).toBe(false);
  expect(started[1].signal.aborted).toBe(false);

  // Step 0 -> 1 while p2 and p3 are STILL downloading:
  // p2 (now mounted as Slide 2) and p3 (still in lookahead) must NOT abort or restart, and p4 must start.
  syncStep(1, 0, 1);
  expect(started.map((s) => s.src)).toEqual([images[2], images[3], images[4]]);
  expect(started[0].signal.aborted).toBe(false);
  expect(started[1].signal.aborted).toBe(false);
  expect(started[2].signal.aborted).toBe(false);

  // Jump 1 -> 5 (End): p2 is now outside keep-set -> aborted & removed synchronously from seen so revisiting can fetch again; p3 stays in lookahead (5 - 2 = 3)
  syncStep(5, 4, 1);
  expect(started[0].signal.aborted).toBe(true);
  expect(started[1].signal.aborted).toBe(false);
  expect(started[2].signal.aborted).toBe(false);

  // Jumping back to 0 immediately (synchronously, before any microtask!) re-fetches p2 cleanly without skipping it
  syncStep(0, 0, 1);
  expect(started.filter((s) => s.src === images[2]).length).toBe(2);
  expect(started[3].signal.aborted).toBe(false);
  expect(started[2].signal.aborted).toBe(true); // p4 now out of window -> aborted

  // Draining the aborted c1 rejection microtask must not clobber seen for live c2 or launch a duplicate c3
  await Promise.resolve();
  syncStep(0, 0, 1);
  expect(started.filter((s) => s.src === images[2]).length).toBe(2);
  expect(started[3].signal.aborted).toBe(false);

  // clear() on unmount aborts all remaining in-flight prefetches
  tracker.clear();
  expect(started.every((s) => s.signal.aborted)).toBe(true);
});
