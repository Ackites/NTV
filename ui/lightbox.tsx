// Full-screen image lightbox with shared-bounds continuity (nsh 0.9.0 sharedBounds):
// tapping a thumbnail lifts its exact frame and corner radius smoothly to the center of the screen over a fading black scrim,
// and closing (tap backdrop, close button, Escape or Android back) flies the currently viewed image straight back into its thumbnail slot unclipped.
//
// Pairing lifecycle (why thumbnails drop their sharedBounds key while another image is open):
// - Idle: every thumbnail carries `sharedBounds={key}`.
// - Open #0: thumbnail #0 unmounts with its key while the lightbox mounts with the same key → exact pair.
//   All other thumbnails clear their key (no leaving/entering events).
// - Switch #0 → #2 inside the lightbox: thumbnail #0 remounts without a key, thumbnail #2 unmounts without a key,
//   and the lightbox updates its key to #2 with `leaving` empty → no spurious jump from thumbnail #2.
// - Close from #2: lightbox unmounts with key #2 while thumbnail #2 remounts with key #2 → exact pair back to slot #2.
//
// LightboxHost is mounted once at the app's root (App.tsx, beside ToastHost), so its Overlay sits above every navigation bar and tab bar,
// its core parent sits at window origin (0, 0) for accurate shared-bounds coordinates, and the leaving lightbox image flies back unclipped above all pages.
import { cleanup, computed, createMotion, effect, keymap, Overlay, PanResponder, safeArea, signal, Text, untracked, View, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "../lib/i18n";
import { Artwork } from "./artwork";
import { Icon, type IconName } from "./icon";
import { ENTER, EXIT, SPRING } from "./motion";
import { pending } from "./pending";
import { PRESS_TRANSITION, pressSink, touchSlop } from "./press";
import { Pressable } from "./pressable";
import { Spinner } from "./spinner";
import { TABULAR } from "./typography";

/** Critically damped spring (no overshoot for a full-screen media surface, ui/motion). */
const SHARED_TRANSITION = { type: "spring", ...SPRING.reflow } as const;
const POINTER_NONE = { pointerEvents: "none" } as const;

/** Movement below this many points counts as a tap rather than a swipe. */
const SWIPE_SLOP = 12;

/** Horizontal drag distance (points) or release velocity (points/ms) that switches to the previous or next image. */
const SWIPE_DISTANCE = 48;
const SWIPE_VELOCITY = 0.4;

/** Rubber-band damping factor when dragging past the first or last image. */
const EDGE_RESISTANCE = 0.25;

/** Corner radius styles supported by `LightboxImage` (placed on the `sharedBounds` view so corners morph smoothly). */
const RADIUS_CLASS = {
  artwork: "rounded-(--radius-artwork)",
  card: "rounded-(--radius)",
} as const;

export interface LightboxOptions {
  /** The ordered image URLs in this gallery. */
  images: readonly string[];
  /** Index of the image to open on (clamped to valid bounds). */
  index: number;
  /** The Referer the images load with (plugin manifest's @imageReferer). */
  referer?: string | null;
  /** Prefix for `sharedBounds` keys (`${sharedPrefix}:${index}`), shared with the source `LightboxImage` thumbnails. */
  sharedPrefix: string;
  /** Aspect ratio of the shared frame (16 / 9 by default). */
  ratio?: number;
}

interface LightboxSession {
  images: readonly string[];
  index: number;
  referer: string | null;
  sharedPrefix: string;
  ratio: number;
}

const session = signal<LightboxSession | null>(null);

/** Natural aspect ratios (width / height) observed on image load so non-16:9 stills (such as 3:2 DSLR stills) fill edge-to-edge without black pillarboxes. */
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

/** Opens the full-screen lightbox on `options.images[options.index]`. */
export function openLightbox(options: LightboxOptions) {
  if (options.images.length === 0) return;
  const index = Math.min(Math.max(0, Math.trunc(options.index)), options.images.length - 1);
  session.set({
    images: options.images,
    index,
    referer: options.referer ?? null,
    sharedPrefix: options.sharedPrefix,
    ratio: options.ratio ?? 16 / 9,
  });
}

/** Closes the lightbox (flying the current image back into its thumbnail slot if visible). */
export function closeLightbox() {
  if (session() !== null) session.set(null);
}

/** Whether the lightbox is currently open. */
export const lightboxOpen = () => session() !== null;

/** The `sharedBounds` key of the image currently shown in the lightbox, or null when closed. */
export const lightboxKey = (): string | null => {
  const s = session();
  return s ? `${s.sharedPrefix}:${s.index}` : null;
};

/** Moves to an adjacent image in the open gallery, clamped at both ends. */
function stepLightbox(delta: number) {
  const s = untracked(session);
  if (!s) return;
  const next = Math.min(Math.max(0, s.index + delta), s.images.length - 1);
  if (next !== s.index) session.set({ ...s, index: next });
}

let nextGalleryId = 0;

/** Allocates a unique `sharedPrefix` per gallery instance so galleries on stacked pages never share keys. */
export function createLightboxPrefix(): string {
  return `lb-${++nextGalleryId}`;
}

/**
 * A thumbnail bound to the shared-bounds lightbox: keeps its slot size stable while previewed
 * and morphs smoothly into and back out of `LightboxHost`. `class` only sets layout (width, flex, margins).
 */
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
  // First load fades in normally; once opened or swiped through in the lightbox, returning disables the native fade to avoid double-fading over sharedBounds
  let seen = false;
  effect(() => {
    if (lightboxKey() === key()) seen = true;
  });
  const open = () => {
    seen = true;
    openLightbox({
      images: props.images,
      index: props.index,
      referer: props.referer,
      sharedPrefix: props.prefix,
      ratio: ratio(),
    });
  };
  return (
    <View class={props.class} style={{ aspectRatio: ratio() }}>
      <If when={lightboxKey() !== key()}>
        <View
          sharedBounds={lightboxOpen() && lightboxKey() !== key() ? undefined : key()}
          sharedTransition={SHARED_TRANSITION}
          class={`size-full overflow-hidden ${RADIUS_CLASS[props.radius ?? "artwork"]}`}
        >
          <Pressable accessibilityLabel={props.accessibilityLabel} class="size-full" onPress={open}>
            <Artwork src={src()} referer={props.referer} fade={!seen} onLoad={(size) => recordRatio(src(), size)} class="size-full" />
          </Pressable>
        </View>
      </If>
    </View>
  );
}

/** Fits a box of aspect ratio `ratio` inside the safe viewport without distorting the shared-bounds morph. */
function stageBox(ratio: number): { width: number; height: number } {
  const win = windowSize();
  const insets = safeArea();
  const availW = Math.max(1, win.width - insets.left - insets.right);
  const availH = Math.max(1, win.height - insets.top - insets.bottom);
  if (availW / availH > ratio) {
    return { width: Math.round(availH * ratio), height: Math.round(availH) };
  }
  return { width: Math.round(availW), height: Math.round(availW / ratio) };
}

/** A circular dark-scrim icon button that stays white and legible in both light and dark themes. */
function ScrimIconButton(props: { icon: IconName; label: string; disabled?: boolean; onPress: () => void }) {
  return (
    <BaseButton
      disabled={props.disabled}
      accessibilityLabel={props.label}
      hitSlop={touchSlop(44)}
      onPress={() => props.onPress()}
      class="size-11 items-center justify-center rounded-full border border-scrim-foreground/15 bg-scrim-foreground/15 active:bg-scrim-foreground/25 disabled:opacity-35"
      style={PRESS_TRANSITION}
      activeStyle={pressSink()}
    >
      <Icon name={props.icon} size="md" tone="on-scrim" />
    </BaseButton>
  );
}

/** The interactive lightbox overlay mounted only while a session is active. */
function LightboxOverlay() {
  const chrome = createMotion({ enter: { keyframes: { opacity: [0, 1] }, ...ENTER } });
  const dragX = signal(0);
  const ready = signal(false);
  const currentSrc = () => {
    const s = session();
    return s ? (s.images[s.index] ?? null) : null;
  };
  const total = () => session()?.images.length ?? 0;
  const index = () => session()?.index ?? 0;

  effect(() => {
    currentSrc();
    ready.set(false);
  });
  const showSpinner = pending(() => !ready());

  // Hardware keyboard left / right navigation while open (Escape and Android back are handled by Overlay.onCancel)
  const unbindKeys = keymap.bind(
    {
      left: () => stepLightbox(-1),
      right: () => stepLightbox(1),
    },
    { when: "notEditing", repeat: true },
  );
  cleanup(() => {
    unbindKeys();
  });

  let swiping = false;
  const pan = PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: () => {
      swiping = false;
    },
    onPanResponderMove: (_, g) => {
      const s = untracked(session);
      if (!s || s.images.length <= 1) return;
      if (!swiping) {
        if (Math.abs(g.dx) < SWIPE_SLOP && Math.abs(g.dy) < SWIPE_SLOP) return;
        if (Math.abs(g.dx) <= Math.abs(g.dy)) return;
        swiping = true;
      }
      const atEdge = (s.index === 0 && g.dx > 0) || (s.index === s.images.length - 1 && g.dx < 0);
      dragX.set(atEdge ? g.dx * EDGE_RESISTANCE : g.dx);
    },
    onPanResponderRelease: (_, g) => {
      const s = untracked(session);
      if (swiping && s && s.images.length > 1) {
        swiping = false;
        dragX.set(0);
        if ((g.dx < -SWIPE_DISTANCE || g.vx < -SWIPE_VELOCITY) && s.index < s.images.length - 1) stepLightbox(1);
        else if ((g.dx > SWIPE_DISTANCE || g.vx > SWIPE_VELOCITY) && s.index > 0) stepLightbox(-1);
        return;
      }
      swiping = false;
      dragX.set(0);
      if (Math.abs(g.dx) < SWIPE_SLOP && Math.abs(g.dy) < SWIPE_SLOP) closeLightbox();
    },
    onPanResponderTerminate: () => {
      swiping = false;
      dragX.set(0);
    },
    onShouldBlockNativeResponder: () => true,
  });

  const insetsStyle = computed(() => {
    const insets = safeArea();
    return {
      pointerEvents: "none" as const,
      paddingTop: insets.top,
      paddingBottom: insets.bottom,
      paddingLeft: insets.left,
      paddingRight: insets.right,
    };
  });
  const box = computed(() => stageBox(naturalRatio(currentSrc(), session()?.ratio ?? 16 / 9)));
  const chromeBarStyle = { ...chrome.style, pointerEvents: "box-none" } as const;

  return (
    <Overlay class="inset-0" onCancel={closeLightbox}>
      {/* Full-screen gesture layer sits outside the sharedBounds subtree so shared-element z-lifting never covers the chrome buttons */}
      <View class="absolute inset-0" {...pan.panHandlers} />

      <View class="absolute inset-0 items-center justify-center" style={insetsStyle()}>
        <View
          sharedBounds={lightboxKey() ?? undefined}
          sharedTransition={SHARED_TRANSITION}
          class="overflow-hidden rounded-none"
          style={{
            pointerEvents: "none",
            width: box().width,
            height: box().height,
            transform: dragX() ? [{ translateX: dragX() }] : undefined,
          }}
        >
          <If when={showSpinner()}>
            <View class="absolute inset-0 items-center justify-center" style={POINTER_NONE}>
              <Spinner size="lg" tone="on-scrim" />
            </View>
          </If>
          <Artwork
            src={currentSrc()}
            referer={session()?.referer ?? null}
            fit="contain"
            fade={false}
            onLoad={(size) => recordRatio(currentSrc(), size)}
            onLoadEnd={() => ready.set(true)}
            class="size-full"
          />
        </View>
      </View>

      {/* Top bar: close button, clear of the status bar and display cutouts */}
      <View
        class="absolute inset-x-0 top-0 flex-row items-center justify-end pt-[calc(env(safe-area-inset-top)+8px)] pl-[calc(env(safe-area-inset-left)+16px)] pr-[calc(env(safe-area-inset-right)+16px)]"
        style={chromeBarStyle}
      >
        <ScrimIconButton icon="close" label={t("common.close")} onPress={closeLightbox} />
      </View>

      {/* Bottom pager (only when there are several images): prev, tabular index counter, next */}
      <If when={total() > 1}>
        <View
          class="absolute inset-x-0 bottom-0 flex-row items-center justify-center gap-4 pb-[calc(env(safe-area-inset-bottom)+16px)] pl-[calc(env(safe-area-inset-left)+16px)] pr-[calc(env(safe-area-inset-right)+16px)]"
          style={chromeBarStyle}
        >
          <ScrimIconButton icon="back" label={t("common.previous")} disabled={index() === 0} onPress={() => stepLightbox(-1)} />
          <View class="min-w-16 items-center justify-center rounded-full border border-scrim-foreground/15 bg-scrim px-3 py-1.5" style={POINTER_NONE}>
            <Text class="text-[15px] font-medium text-scrim-foreground" style={TABULAR}>
              {`${index() + 1} / ${total()}`}
            </Text>
          </View>
          <ScrimIconButton icon="forward" label={t("common.next")} disabled={index() >= total() - 1} onPress={() => stepLightbox(1)} />
        </View>
      </If>
    </Overlay>
  );
}

/** Placed once at the app's root (App.tsx), after NavStack and before ToastHost. */
export function LightboxHost() {
  const scrim = createMotion({ initial: { opacity: 0 } });
  const scrimVisible = signal(false);
  let gen = 0;

  effect(() => {
    const open = session() !== null;
    untracked(() => {
      const id = ++gen;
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
    session.set(null);
  });

  return (
    <>
      <If when={scrimVisible()}>
        <View
          class="absolute inset-0 bg-player"
          style={{ ...scrim.style, pointerEvents: "none" }}
          accessibilityElementsHidden
        />
      </If>
      <If when={session() !== null}>
        <LightboxOverlay />
      </If>
    </>
  );
}
