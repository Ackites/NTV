// Pure carousel geometry, swipe physics, slide-window virtualization, prefetch ordering and wheel paging for the full-screen lightbox.
// Kept framework-free so every gesture threshold, edge case and memory bound is deterministic and directly unit-testable.
import type { Edges, Size } from "nsh";

/** Horizontal black gutter (points) separating adjacent stills as they glide across the screen. */
export const SLIDE_GAP = 20;

/** Rubber-band resistance factor applied past the first or last image on the native UI thread. */
export const EDGE_RESISTANCE = 0.28;

/** Movement below this many points counts as a tap rather than a swipe. */
export const TAP_SLOP = 12;

/** Release velocity (points/second) that commits a swipe in the flick direction (matches NSH ScrollBox's 300 pt/s threshold). */
export const SWIPE_VELOCITY = 300;

/** Upper bound on release velocity (points/second) fed into the landing spring so extreme flicks land without harsh snap. */
export const MAX_SPRING_VELOCITY = 2200;

/** Maximum slides retained behind `active` during rapid multi-step travel so departing slides stay visible while bounding memory. */
const MAX_TRAIL_SLIDES = 3;

/** Maximum step distance animated continuously across the track; wider jumps (Home/End) reposition one slide away before gliding in. */
export const MAX_CONTINUOUS_JUMP = 2;

/** Fraction of a slide stride that commits a slow drag without flick velocity (capped for wide screens). */
const SWIPE_FRACTION = 0.22;
const SWIPE_MAX_DISTANCE = 110;

/** Velocity projection window (seconds) used to reconcile opposite-direction drag + cancel-flick gestures. */
const FLICK_PROJECTION_SEC = 0.14;

/** Wheel / trackpad thresholds for desktop paging. */
const WHEEL_POINTS_THRESHOLD = 48;
const WHEEL_LINE_COOLDOWN_MS = 120;
const WHEEL_POINTS_COOLDOWN_MS = 220;
const WHEEL_IDLE_RESET_MS = 180;

export function clampIndex(index: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(Math.max(0, Math.trunc(index)), total - 1);
}

/** Distance in points between consecutive slide centers. */
export function slideStride(viewportWidth: number): number {
  return Math.max(1, Math.round(viewportWidth)) + SLIDE_GAP;
}

/** Fits a box of aspect ratio `ratio` inside the safe viewport without distorting the shared-bounds morph. */
export function stageBox(viewport: Size, insets: Edges, ratio: number): Size {
  const safeRatio = Number.isFinite(ratio) && ratio > 0 ? ratio : 16 / 9;
  const availW = Math.max(1, viewport.width - insets.left - insets.right);
  const availH = Math.max(1, viewport.height - insets.top - insets.bottom);
  return availW / availH > safeRatio
    ? { width: Math.round(availH * safeRatio), height: Math.round(availH) }
    : { width: Math.round(availW), height: Math.round(availW / safeRatio) };
}

/**
 * Sorted slide indices that should remain mounted:
 * - Always keeps `[active - 1, active, active + 1]` decoded and ready off-screen for zero-flicker swipes.
 * - While `settled !== active` (mid-slide or rapid stepping), retains the departing span up to `MAX_TRAIL_SLIDES`
 *   on either side of `active` so visible departing slides never unmount mid-flight while memory stays O(1).
 */
export function mountedSlideIndices(active: number, settled: number, total: number): number[] {
  if (total <= 0) return [];
  const a = clampIndex(active, total);
  const s = clampIndex(settled, total);
  const rawLo = Math.min(a, s) - 1;
  const rawHi = Math.max(a, s) + 1;
  const lo = Math.max(0, rawLo, a - MAX_TRAIL_SLIDES);
  const hi = Math.min(total - 1, rawHi, a + MAX_TRAIL_SLIDES);
  const out: number[] = [];
  for (let i = lo; i <= hi; i++) out.push(i);
  return out;
}

/**
 * Lookahead prefetch order around `active`, prioritizing the direction of travel (`direction >= 0` -> forward first).
 * Targets the unmounted ring beyond immediate mounted neighbors (`±2`, plus `±3` in travel direction) so upcoming stills
 * are already in the Referer blob / native image cache before their slide mounts off-screen.
 */
export function prefetchIndices(active: number, total: number, direction: number): number[] {
  if (total <= 2) return [];
  const a = clampIndex(active, total);
  const dir = direction < 0 ? -1 : 1;
  const candidates = [a + dir * 2, a - dir * 2, a + dir * 3];
  const out: number[] = [];
  for (const idx of candidates) {
    if (idx >= 0 && idx < total && Math.abs(idx - a) > 1 && !out.includes(idx)) out.push(idx);
  }
  return out;
}

export interface SwipeTargetInput {
  /** Horizontal translation of this drag gesture (`e.translation.x`). */
  translationX: number;
  /** Horizontal release velocity in points/second (`e.velocity.x`). */
  velocityX: number;
  /** Currently selected index before this release. */
  activeIndex: number;
  /** Distance between consecutive slide centers (`slideStride`). */
  stride: number;
  /** Total image count. */
  total: number;
  /** True when the OS cancelled the gesture rather than the user releasing cleanly. */
  cancelled: boolean;
}

/**
 * Decides the destination slide index when a horizontal pan ends.
 * Anchors the gesture's own translation and release velocity directly to `activeIndex` so that:
 * - Cancelled gestures return cleanly to `activeIndex`.
 * - Rapid consecutive flicks caught mid-spring advance smoothly from `activeIndex` without being penalized by spring lag.
 * - A tiny forward brush mid-spring finishes landing on `activeIndex` rather than snapping backward.
 * - Dragging partway in one direction and flicking sharply back in the opposite direction cancels cleanly onto `activeIndex`.
 * - Long drags crossing half a slide or more step by the dragged page count, clamped to `[0, total - 1]`.
 */
export function resolveSwipeTarget(input: SwipeTargetInput): number {
  const { translationX, velocityX, activeIndex, stride, total, cancelled } = input;
  if (total <= 1) return 0;
  const clampedActive = clampIndex(activeIndex, total);
  if (cancelled || stride <= 0) return clampedActive;

  const clampedVelocity = clampSpringVelocity(velocityX);
  const gestureProjected = translationX + clampedVelocity * FLICK_PROJECTION_SEC;

  // Long drag crossing half a slide or more: step by dragged pages unless a strong opposite flick pulled projection back past origin.
  if (Math.abs(translationX) >= stride * 0.5) {
    if (Math.sign(gestureProjected) !== Math.sign(translationX)) {
      return clampedActive;
    }
    const steps = Math.max(1, Math.round(Math.abs(translationX) / stride));
    return clampIndex(clampedActive + (translationX < 0 ? steps : -steps), total);
  }

  const distanceThreshold = Math.min(stride * SWIPE_FRACTION, SWIPE_MAX_DISTANCE);

  // Moving left (negative translation / velocity) advances from activeIndex; moving right retreats.
  // Requiring translation not to oppose the flick past TAP_SLOP guarantees a drag-then-reverse-flick cancels instead of overshooting backward.
  if (gestureProjected <= -distanceThreshold && (translationX < -TAP_SLOP || (velocityX < -SWIPE_VELOCITY && translationX <= TAP_SLOP))) {
    return clampIndex(clampedActive + 1, total);
  }
  if (gestureProjected >= distanceThreshold && (translationX > TAP_SLOP || (velocityX > SWIPE_VELOCITY && translationX >= -TAP_SLOP))) {
    return clampIndex(clampedActive - 1, total);
  }

  return clampedActive;
}

/** Clamps a gesture release velocity (points/second) for smooth critically damped spring landings. */
export function clampSpringVelocity(velocityX: number): number {
  if (!Number.isFinite(velocityX)) return 0;
  return Math.max(-MAX_SPRING_VELOCITY, Math.min(MAX_SPRING_VELOCITY, velocityX));
}

/**
 * Starting track coordinate when jumping programmatically from `fromIndex` to `toIndex`.
 * Returns `null` when the jump is within `MAX_CONTINUOUS_JUMP` (continue seamlessly from the live spring position),
 * or a repositioned coordinate one slide adjacent to `toIndex` for long jumps (Home/End) so the target glides in without crossing blank pages.
 */
export function jumpStartOffset(fromIndex: number, toIndex: number, stride: number): number | null {
  const delta = toIndex - fromIndex;
  if (Math.abs(delta) <= MAX_CONTINUOUS_JUMP) return null;
  const adjacent = toIndex - Math.sign(delta);
  return -adjacent * stride;
}

export interface PrefetchRunner {
  /** Returns true when `src` is already cached synchronously (e.g. direct URL or resolved Referer blob). */
  isCached(src: string): boolean;
  /** Starts downloading `src` with `signal` (for Referer-protected images); resolves once cached or rejects on failure/abort. */
  load(src: string, signal: AbortSignal): Promise<void>;
  /** Warms the native image cache for an already-resolved URL without an AbortSignal. */
  warm(src: string): void;
}

/**
 * Per-session lookahead prefetch coordinator with per-URL `AbortController`s.
 * Keeps in-flight downloads alive whenever a step moves a prefetched URL into the mounted window or next lookahead ring
 * (avoiding abort-and-restart races on `0 -> 1`), aborts only truly out-of-window URLs with synchronous dedup cleanup,
 * and avoids re-fetching URLs that already settled or failed in this session.
 */
export function createPrefetchTracker() {
  const seen = new Set<string>();
  const inflight = new Map<string, AbortController>();

  const abortAll = () => {
    for (const [src, controller] of [...inflight]) {
      inflight.delete(src);
      seen.delete(src);
      controller.abort();
    }
  };

  return {
    /** Reconciles active prefetches against `keep` (mounted + lookahead URLs) and initiates missing `targets`. */
    sync(keep: ReadonlySet<string>, targets: readonly string[], runner: PrefetchRunner) {
      for (const [src, controller] of [...inflight]) {
        if (!keep.has(src)) {
          inflight.delete(src);
          seen.delete(src);
          controller.abort();
        }
      }
      for (const src of targets) {
        if (!src || seen.has(src)) continue;
        seen.add(src);
        if (runner.isCached(src)) {
          runner.warm(src);
          continue;
        }
        const controller = new AbortController();
        inflight.set(src, controller);
        void runner
          .load(src, controller.signal)
          .then(
            () => {
              if (inflight.get(src) === controller) inflight.delete(src);
            },
            () => {
              if (inflight.get(src) === controller) inflight.delete(src);
            },
          );
      }
    },
    /** Marks a URL as already active/observed so lookahead will not redundantly prefetch it. */
    markSeen(src: string | null | undefined) {
      if (src) seen.add(src);
    },
    /** Aborts all in-flight prefetches and clears session history (called on session swap or overlay unmount). */
    clear() {
      abortAll();
      seen.clear();
    },
    /** Aborts only in-flight prefetches without clearing settled history. */
    abortInflight: abortAll,
  };
}

export interface WheelPagerEvent {
  deltaX: number;
  deltaY: number;
  deltaMode: "points" | "lines";
  now?: number;
}

/**
 * Converts discrete mouse-wheel notches and smooth trackpad scrolls into clean single-image steps,
 * suppressing trackpad momentum bursts while keeping rapid intentional clicks responsive.
 */
export function createWheelPager(onStep: (delta: -1 | 1) => void) {
  let acc = 0;
  let lastEventAt = 0;
  let lastStepAt = 0;

  return {
    handle(event: WheelPagerEvent): boolean {
      const now = event.now ?? Date.now();
      const raw = Math.abs(event.deltaX) >= Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (!Number.isFinite(raw) || raw === 0) return false;
      const dir: -1 | 1 = raw > 0 ? 1 : -1;

      if (event.deltaMode === "lines") {
        acc = 0;
        lastEventAt = now;
        if (now - lastStepAt < WHEEL_LINE_COOLDOWN_MS) return false;
        lastStepAt = now;
        onStep(dir);
        return true;
      }

      // Reset partial trackpad accumulation after a pause or direction flip.
      if (now - lastEventAt > WHEEL_IDLE_RESET_MS || (acc !== 0 && Math.sign(acc) !== dir)) {
        acc = 0;
      }
      lastEventAt = now;

      if (now - lastStepAt < WHEEL_POINTS_COOLDOWN_MS) return false;

      acc += raw;
      if (Math.abs(acc) < WHEEL_POINTS_THRESHOLD) return false;
      acc = 0;
      lastStepAt = now;
      onStep(dir);
      return true;
    },
    reset() {
      acc = 0;
      lastEventAt = 0;
      lastStepAt = 0;
    },
  };
}
