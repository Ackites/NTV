// Full-screen image lightbox with shared-bounds open/close continuity and a UI-thread horizontal carousel:
// tapping a thumbnail lifts its exact frame and corner radius smoothly to the center of the screen over a fading black scrim,
// swiping or stepping glides continuously across pre-mounted, pre-decoded neighbor slides on the native UI thread with critically damped spring physics,
// and closing (tap backdrop, close button, Escape or Android back) flies the currently viewed image straight back into its visible thumbnail slot unclipped.
//
// Pairing lifecycle:
// - Idle: every thumbnail carries `sharedBounds={key}`.
// - Open #0: thumbnail #0 unmounts with its key while active slide #0 mounts centered with the same key -> exact pair; other thumbnails clear their key.
// - Switch #0 -> #2 inside the lightbox: thumbnails mount/unmount keyless (O(1) via createSelector) and the active slot reveals itself quietly behind the scrim,
//   while mounted slides translate continuously via UI-thread AnimatedNodes -> no spurious shared-bounds jump and zero remount flicker.
// - Close from #2: active slide #2 unmounts with key #2 while thumbnail #2 remounts with key #2 -> exact pair back to visible slot #2.
import {
  type AnimatedNode,
  cleanup,
  computed,
  createAnimatedValue,
  createMotion,
  type Edges,
  effect,
  Image,
  keymap,
  Overlay,
  type PanEvent,
  type PressEvent,
  reduceMotion,
  safeArea,
  signal,
  type Size,
  Text,
  untracked,
  View,
  type ViewRef,
  type WheelEvent,
  windowSize,
} from "nsh";
import { t } from "../lib/i18n";
import { cachedImageSource, imageSource } from "../lib/remote-image";
import { Artwork } from "./artwork";
import { IconButton } from "./button";
import { Icon } from "./icon";
import { Pressable } from "./interaction";
import { FORM } from "./layout";
import {
  clampIndex,
  clampSpringVelocity,
  createPrefetchTracker,
  createWheelPager,
  EDGE_RESISTANCE,
  jumpStartOffset,
  mountedSlideIndices,
  prefetchIndices,
  resolveSwipeTarget,
  slideStride,
  stageBox,
  TAP_SLOP,
} from "./lightbox-carousel";
import { ENTER, EXIT, SPRING } from "./motion";
import { pending } from "./pending";
import { createSelector } from "./selector";
import { PAD_X, PAD_Y } from "./spacing";
import { Spinner } from "./spinner";
import { TABULAR } from "./typography";

/** Critically damped spring (no overshoot for a full-screen media surface, ui/motion). */
const SHARED_TRANSITION = { type: "spring", ...SPRING.reflow } as const;
const POINTER_NONE = { pointerEvents: "none" } as const;
const POINTER_BOX_NONE = { pointerEvents: "box-none" } as const;

/** Corner radius styles supported by `LightboxImage` (placed on the `sharedBounds` view so corners morph smoothly). */
const RADIUS_CLASS = {
  artwork: "rounded-(--radius-artwork)",
  card: "rounded-(--radius)",
} as const;

interface LightboxSession {
  id: number;
  images: readonly string[];
  index: number;
  referer: string | null;
  sharedPrefix: string;
  ratio: number;
}

let nextSessionId = 0;
const session = signal<LightboxSession | null>(null);
const lightboxOpen = computed(() => session() !== null);
const lightboxKey = computed<string | null>(() => {
  const s = session();
  return s ? `${s.sharedPrefix}:${s.index}` : null;
});
/** O(1) active-key subscription so switching images inside the lightbox only notifies the departing and arriving thumbnails. */
const isLightboxKey = createSelector(lightboxKey);

/** Key of the thumbnail currently being tapped open so its reveal effect skips touching scroll during the opening shared-bounds snapshot. */
let openingKey: string | null = null;

/** Natural aspect ratios (width / height) observed on image load so non-16:9 stills fill edge-to-edge without black pillarboxes. */
const ratios = new Map<string, number>();
const ratioTick = signal(0);

function recordRatio(src: string | null | undefined, size: { width: number; height: number }) {
  if (!src || size.width <= 0 || size.height <= 0) return;
  const r = size.width / size.height;
  if (!Number.isFinite(r) || r <= 0 || ratios.get(src) === r) return;
  if (ratios.size >= 300) ratios.delete(ratios.keys().next().value as string);
  ratios.set(src, r);
  ratioTick.set(untracked(ratioTick) + 1);
}

function naturalRatio(src: string | null | undefined, fallback: number): number {
  ratioTick();
  return (src && ratios.get(src)) || fallback;
}

function openLightbox(options: { images: readonly string[]; index: number; referer?: string | null; sharedPrefix: string; ratio?: number }) {
  if (options.images.length === 0) return;
  const index = clampIndex(options.index, options.images.length);
  session.set({
    id: ++nextSessionId,
    images: options.images,
    index,
    referer: options.referer ?? null,
    sharedPrefix: options.sharedPrefix,
    ratio: options.ratio ?? 16 / 9,
  });
}

function closeLightbox() {
  openingKey = null;
  if (untracked(session) !== null) session.set(null);
}

let nextGalleryId = 0;

/** Allocates a unique `sharedPrefix` per gallery instance so galleries on stacked pages never share keys. */
export function createLightboxPrefix(): string {
  return `lb-${++nextGalleryId}`;
}

/** A thumbnail bound to the shared-bounds lightbox: keeps its slot size stable while previewed and morphs into and out of `LightboxHost`. */
export function LightboxImage(props: {
  images: readonly string[];
  index: number;
  referer?: string | null;
  prefix: string;
  ratio?: number;
  radius?: keyof typeof RADIUS_CLASS;
  accessibilityLabel: string;
  class?: string;
}) {
  const ratio = () => props.ratio ?? 16 / 9;
  const key = () => `${props.prefix}:${props.index}`;
  const src = () => props.images[props.index] ?? null;
  const active = () => isLightboxKey(key());
  let slotRef: ViewRef | undefined;
  // Once opened or swiped through in the lightbox, returning disables the native fade to avoid double-fading over sharedBounds.
  let seen = false;
  effect(() => {
    const k = key();
    if (!isLightboxKey(k)) return;
    seen = true;
    if (openingKey === k) {
      openingKey = null;
      return;
    }
    // Keep the currently viewed still's thumbnail scrolled inside its horizontal row behind the opaque scrim so close always flies back on screen.
    slotRef?.reveal({ horizontal: "nearest", vertical: "nearest", animated: false });
  });
  const open = () => {
    seen = true;
    openingKey = key();
    openLightbox({ images: props.images, index: props.index, referer: props.referer, sharedPrefix: props.prefix, ratio: ratio() });
  };
  const desktop = FORM === "desktop";
  const radiusCls = () => RADIUS_CLASS[props.radius ?? "artwork"];
  return (
    <View ref={(node) => (slotRef = node)} class={props.class} style={{ aspectRatio: ratio() }}>
      <If when={!active()}>
        <View
          sharedBounds={desktop || lightboxOpen() ? undefined : key()}
          sharedTransition={desktop ? undefined : SHARED_TRANSITION}
          class={`size-full overflow-hidden ${radiusCls()}`}
        >
          <Pressable accessibilityLabel={props.accessibilityLabel} class="size-full" onPress={open}>
            <Artwork src={src()} referer={props.referer} fade={!seen} onLoad={(size) => recordRatio(src(), size)} class="size-full" />
          </Pressable>
        </View>
      </If>
    </View>
  );
}

/** One pre-mounted slide in the horizontal carousel: owns its fitted box, UI-thread offset, load/error status and retry control. */
function LightboxSlide(props: {
  index: number;
  src: string | null;
  referer: string | null;
  fallbackRatio: number;
  active: boolean;
  sharedKey: string | undefined;
  track: AnimatedNode;
  stride: number;
  insets: Edges;
  viewport: Size;
}) {
  const status = signal<"loading" | "loaded" | "error">(untracked(() => (props.src ? "loading" : "error")));
  const attempt = signal(0);
  // Only the active slide runs a delayed spinner so off-screen pre-decoded slides never animate idle Canvas frames.
  const showSpinner = pending(() => props.active && status() === "loading");
  const isError = () => props.active && status() === "error";
  const box = computed(() => stageBox(props.viewport, props.insets, naturalRatio(props.src, props.fallbackRatio)));
  // Derived natively on the UI thread: `dampedTrackX + index * stride` never runs JS per frame during drags or springs.
  const slideX = computed(() => props.track.add(props.index * props.stride));
  const layerStyle = computed(() => ({
    pointerEvents: isError() ? ("box-none" as const) : ("none" as const),
    paddingTop: props.insets.top,
    paddingBottom: props.insets.bottom,
    paddingLeft: props.insets.left,
    paddingRight: props.insets.right,
    transform: [{ translateX: slideX() }],
  }));
  const frameStyle = computed(() => ({
    pointerEvents: isError() ? ("box-none" as const) : ("none" as const),
    width: box().width,
    height: box().height,
  }));
  const retry = () => {
    status.set("loading");
    attempt.update((n) => n + 1);
  };

  return (
    <View class="absolute inset-0 items-center justify-center" style={layerStyle()}>
      <View
        sharedBounds={FORM !== "desktop" && props.active ? props.sharedKey : undefined}
        sharedTransition={FORM === "desktop" ? undefined : SHARED_TRANSITION}
        class="overflow-hidden rounded-none"
        style={frameStyle()}
      >
        <Each of={[attempt()]} key={(n) => n}>
          {() => (
            <View class="size-full" style={POINTER_NONE}>
              <Artwork
                src={props.src}
                referer={props.referer}
                fit="contain"
                fade={false}
                onLoad={(size) => {
                  recordRatio(props.src, size);
                  status.set("loaded");
                }}
                onError={() => status.set("error")}
                onLoadEnd={() => {
                  if (untracked(status) === "loading") status.set("loaded");
                }}
                class="size-full"
              />
            </View>
          )}
        </Each>
        <If when={showSpinner() && status() === "loading"}>
          <View class="absolute inset-0 items-center justify-center" style={POINTER_NONE}>
            <Spinner size="lg" tone="on-scrim" />
          </View>
        </If>
        <If when={isError()}>
          <View class="absolute inset-0 items-center justify-center gap-3" style={POINTER_BOX_NONE}>
            <Icon name="alert" size="lg" tone="on-scrim" />
            <IconButton icon="refresh" label={t("common.retry")} variant="scrim" tone="on-scrim" onPress={retry} />
          </View>
        </If>
      </View>
    </View>
  );
}

/** The interactive lightbox overlay mounted only while a session is active. */
function LightboxOverlay() {
  const desktop = FORM === "desktop";
  const chrome = desktop ? null : createMotion({ enter: { keyframes: { opacity: [0, 1] }, ...ENTER } });
  const initialSession = untracked(session);
  const initialIndex = initialSession?.index ?? 0;

  const viewport = computed(() => windowSize());
  const insets = computed(() => safeArea());
  const stride = computed(() => slideStride(viewport().width));
  const total = computed(() => session()?.images.length ?? 0);
  const index = computed(() => session()?.index ?? 0);
  const sessionId = computed(() => session()?.id ?? 0);
  const isActiveSlide = createSelector(index);

  // Continuous horizontal track coordinate in points (index `k` rests at `-k * stride`), driven directly by native pan & springs.
  const trackX = createAnimatedValue(-initialIndex * untracked(stride));
  const settledIndex = signal(initialIndex);
  let animGen = 0;
  let lastDirection = 1;
  let lastSessionId = initialSession?.id ?? 0;
  let pressDown: { x: number; y: number } | null = null;
  let pannedInGesture = false;
  let panResetTimer: ReturnType<typeof setTimeout> | undefined;
  const prefetcher = createPrefetchTracker();

  // Native UI-thread rubber-band damping past the first/last still (1:1 inside bounds, 0.28 outside bounds, zero JS per frame).
  const dampedTrackX = computed<AnimatedNode>(() => {
    const n = total();
    const s = stride();
    if (n <= 1) return trackX;
    const min = -(n - 1) * s;
    return trackX.interpolate({
      inputRange: [min - s, min, 0, s],
      outputRange: [min - s * EDGE_RESISTANCE, min, 0, s * EDGE_RESISTANCE],
      extrapolate: "extend",
    });
  });

  const mountedSlides = computed(() => mountedSlideIndices(index(), settledIndex(), total()));

  const goTo = (rawIndex: number, velocity?: number) => {
    const s = untracked(session);
    if (!s || s.images.length === 0) return;
    const next = clampIndex(rawIndex, s.images.length);
    const prev = s.index;
    // Skip no-op programmatic jumps (e.g. holding Home/End at an edge or on a single-image gallery).
    if (next === prev && velocity === undefined) return;
    const step = untracked(stride);
    const targetX = -next * step;
    const gen = ++animGen;

    if (next !== prev) {
      lastDirection = next > prev ? 1 : -1;
      session.set({ ...s, index: next });
    }

    if (desktop || untracked(reduceMotion)) {
      trackX.set(targetX);
      settledIndex.set(next);
      return;
    }

    // Reposition long programmatic jumps (Home / End) one slide away so the target glides in cleanly without flying across unmounted slots.
    if (velocity === undefined) {
      const jumpStart = jumpStartOffset(prev, next, step);
      if (jumpStart !== null) {
        settledIndex.set(next - Math.sign(next - prev));
        trackX.set(jumpStart);
      }
    }

    const springOpts =
      velocity !== undefined ? { ...SPRING.slide, velocity: clampSpringVelocity(velocity) } : SPRING.slide;
    void trackX.spring(targetX, springOpts).then(({ finished }) => {
      if (finished && animGen === gen) settledIndex.set(next);
    });
  };

  const stepBy = (delta: number) => {
    const s = untracked(session);
    if (!s || s.images.length <= 1) return;
    const next = clampIndex(s.index + delta, s.images.length);
    if (next !== s.index) goTo(next);
  };

  const wheel = createWheelPager((delta) => stepBy(delta));

  // Keep track coordinates aligned when the window resizes or rotates while open.
  let lastStride = untracked(stride);
  effect(() => {
    const nextStride = stride();
    if (nextStride === lastStride) return;
    lastStride = nextStride;
    untracked(() => {
      const idx = session()?.index ?? 0;
      animGen++;
      trackX.set(-idx * nextStride);
      settledIndex.set(idx);
    });
  });

  // Reset track cleanly if another gallery replaces the active session without closing first.
  effect(() => {
    const s = session();
    if (!s || s.id === lastSessionId) return;
    lastSessionId = s.id;
    untracked(() => {
      animGen++;
      lastDirection = 1;
      prefetcher.clear();
      wheel.reset();
      trackX.set(-s.index * stride());
      settledIndex.set(s.index);
    });
  });

  // Proactively warm lookahead slides beyond the mounted ±1 window (both Referer blob cache and native Image prefetch).
  // Per-URL controllers keep still-needed downloads alive across consecutive steps so stepping 0 -> 1 hands img2 to Slide 2 via joinFlight without aborting or restarting.
  effect(() => {
    const s = session();
    if (!s || s.images.length <= 2) {
      prefetcher.abortInflight();
      return;
    }
    const order = prefetchIndices(s.index, s.images.length, lastDirection);
    const keep = new Set<string>();
    for (const i of mountedSlideIndices(s.index, untracked(settledIndex), s.images.length)) {
      const u = s.images[i];
      if (u) keep.add(u);
    }
    const targets: string[] = [];
    for (const i of order) {
      const u = s.images[i];
      if (!u) continue;
      keep.add(u);
      targets.push(u);
    }
    prefetcher.markSeen(s.images[s.index]);
    const referer = s.referer;
    prefetcher.sync(keep, targets, {
      isCached: (src) => !referer || cachedImageSource(src, referer) !== null,
      warm: (src) => {
        const resolved = referer ? cachedImageSource(src, referer) : src;
        if (resolved) void Image.prefetch(resolved).catch(() => {});
      },
      load: async (src, signal) => {
        const blobUrl = await imageSource(src, referer, signal);
        if (!signal.aborted) await Image.prefetch(blobUrl);
      },
    });
  });

  // Hardware keyboard navigation while open (Escape and Android back are handled by Overlay.onCancel).
  const unbindKeys = keymap.bind(
    {
      left: () => stepBy(-1),
      right: () => stepBy(1),
      home: () => goTo(0),
      end: () => goTo(Math.max(0, untracked(total) - 1)),
    },
    { when: "notEditing", repeat: true },
  );
  cleanup(() => {
    animGen++;
    clearTimeout(panResetTimer);
    prefetcher.clear();
    wheel.reset();
    unbindKeys();
  });

  const onPanStart = (e: PanEvent) => {
    const s = untracked(session);
    if (!s || s.images.length <= 1) return;
    clearTimeout(panResetTimer);
    pannedInGesture = true;
    pressDown = null;
    animGen++;
    wheel.reset();
    const step = untracked(stride);
    const pos = e.value?.x ?? -s.index * step;
    // Retain both slides straddling `pos` if the user caught a running spring mid-flight.
    const raw = -pos / step;
    const edge = raw < s.index ? Math.floor(raw) : Math.ceil(raw);
    settledIndex.set(clampIndex(edge, s.images.length));
  };

  const onPanEnd = (e: PanEvent) => {
    const s = untracked(session);
    pressDown = null;
    clearTimeout(panResetTimer);
    // Clear after any same-release press event has been ignored so subsequent synthetic/keyboard presses still work.
    panResetTimer = setTimeout(() => {
      pannedInGesture = false;
    }, 0);
    if (!s || s.images.length <= 1) return;
    const step = untracked(stride);
    const target = resolveSwipeTarget({
      translationX: e.translation.x,
      velocityX: e.velocity.x,
      activeIndex: s.index,
      stride: step,
      total: s.images.length,
      cancelled: e.cancelled,
    });
    goTo(target, e.cancelled ? 0 : e.velocity.x);
  };

  const onPressDown = (e: PressEvent) => {
    clearTimeout(panResetTimer);
    pannedInGesture = false;
    pressDown = e.pagePosition;
  };

  const onPress = (e: PressEvent) => {
    const panned = pannedInGesture;
    const down = pressDown;
    clearTimeout(panResetTimer);
    pannedInGesture = false;
    pressDown = null;
    if (panned) return;
    // Ignore releases after a vertical drag that stayed inside the full-screen backdrop without triggering horizontal pan.
    if (down && e.clickCount > 0 && Math.hypot(e.pagePosition.x - down.x, e.pagePosition.y - down.y) > TAP_SLOP) return;
    closeLightbox();
  };

  const onWheel = (e: WheelEvent) => {
    if (untracked(total) <= 1) return;
    wheel.handle({ deltaX: e.delta.x, deltaY: e.delta.y, deltaMode: e.deltaMode });
  };

  const chromeBarStyle = chrome ? ({ ...chrome.style, pointerEvents: "box-none" } as const) : POINTER_BOX_NONE;

  return (
    <Overlay class="inset-0" onCancel={closeLightbox}>
      {/* Full-screen gesture layer sits outside the sharedBounds subtree so shared-element z-lifting never covers the chrome buttons */}
      <View
        testID="lightbox-stage"
        focusable={false}
        class="absolute inset-0"
        pan={total() > 1 ? { x: trackX } : undefined}
        onPanStart={total() > 1 ? onPanStart : undefined}
        onPanEnd={total() > 1 ? onPanEnd : undefined}
        onPressDown={onPressDown}
        onPress={onPress}
        onWheel={total() > 1 ? onWheel : undefined}
      />

      {/* Pre-mounted sliding stage: each slide owns its fitted frame and translates on the native UI thread */}
      <View class="absolute inset-0 overflow-hidden" style={POINTER_BOX_NONE}>
        <Each of={mountedSlides()} key={(i) => `${sessionId()}:${i}`}>
          {(slideIndex) => (
            <LightboxSlide
              index={slideIndex()}
              src={session()?.images[slideIndex()] ?? null}
              referer={session()?.referer ?? null}
              fallbackRatio={session()?.ratio ?? 16 / 9}
              active={isActiveSlide(slideIndex())}
              sharedKey={lightboxKey() ?? undefined}
              track={dampedTrackX()}
              stride={stride()}
              insets={insets()}
              viewport={viewport()}
            />
          )}
        </Each>
      </View>

      {/* Close button on touch devices (top-right, clear of status bar and cutouts); desktop closes via Esc or backdrop click with no button. */}
      <If when={!desktop}>
        <View
          class="absolute inset-x-0 top-0 flex-row items-center justify-end pt-[calc(env(safe-area-inset-top)+8px)] pl-[calc(env(safe-area-inset-left)+16px)] pr-[calc(env(safe-area-inset-right)+16px)]"
          style={chromeBarStyle}
        >
          <IconButton icon="close" label={t("common.close")} variant="scrim" tone="on-scrim" onPress={closeLightbox} />
        </View>
      </If>

      {/* Bottom pager (only when there are several images): prev, tabular index counter, next */}
      <If when={total() > 1}>
        <View
          class="absolute inset-x-0 bottom-0 flex-row items-center justify-center gap-4 pb-[calc(env(safe-area-inset-bottom)+16px)] pl-[calc(env(safe-area-inset-left)+16px)] pr-[calc(env(safe-area-inset-right)+16px)]"
          style={chromeBarStyle}
        >
          <IconButton
            icon="back"
            label={t("common.previous")}
            variant="scrim"
            tone="on-scrim"
            disabled={index() === 0}
            onPress={() => stepBy(-1)}
          />
          <View
            accessibilityLiveRegion="polite"
            class={`min-w-16 items-center justify-center rounded-full border border-scrim-foreground/15 bg-scrim ${PAD_X.element} ${FORM === "desktop" ? `min-h-8 ${PAD_Y.tight}` : PAD_Y.compact}`}
            style={POINTER_NONE}
          >
            <Text class="text-[15px] font-medium text-scrim-foreground" style={TABULAR}>
              {`${index() + 1} / ${total()}`}
            </Text>
          </View>
          <IconButton
            icon="forward"
            label={t("common.next")}
            variant="scrim"
            tone="on-scrim"
            disabled={index() >= total() - 1}
            onPress={() => stepBy(1)}
          />
        </View>
      </If>
    </Overlay>
  );
}

/** Placed once at the app's root (App.tsx), after NavStack and before ToastHost. */
export function LightboxHost() {
  const desktop = FORM === "desktop";
  const scrim = desktop ? null : createMotion({ initial: { opacity: 0 } });
  const scrimVisible = signal(false);
  let gen = 0;

  effect(() => {
    const open = lightboxOpen();
    untracked(() => {
      const id = ++gen;
      if (desktop || !scrim) {
        scrimVisible.set(open);
        return;
      }
      if (open) {
        const wasVisible = scrimVisible();
        scrimVisible.set(true);
        void scrim.play({ keyframes: { opacity: wasVisible ? [1, 1] : [0, 1] }, ...(wasVisible ? { duration: 0 } : ENTER) });
      } else if (scrimVisible()) {
        void scrim.play({ keyframes: { opacity: [1, 0] }, ...EXIT }).then(() => {
          if (gen === id && !untracked(session)) scrimVisible.set(false);
        });
      }
    });
  });

  cleanup(() => {
    gen++;
    openingKey = null;
    session.set(null);
  });

  return (
    <>
      <If when={scrimVisible()}>
        <View
          class="absolute inset-0 bg-player"
          style={scrim ? { ...scrim.style, pointerEvents: "none" } : POINTER_NONE}
          accessibilityElementsHidden
        />
      </If>
      <If when={lightboxOpen()}>
        <LightboxOverlay />
      </If>
    </>
  );
}
