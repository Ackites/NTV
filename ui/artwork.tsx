// A media image (poster, still, avatar): a dark grey placeholder until it loads, then filling and cropped; an image needing a Referer loads through lib/remote-image.
// The size, ratio and corner radius come from the caller's `class` / `ratio` and `children` stack over the image (the play button, the progress bar, a gradient).
// The box always takes its final size before the image arrives (`ratio` or the caller's `class`), so a poster wall never reflows as pictures land, and the picture
// itself fades in over the placeholder (the platform's own fade, at the app's entrance duration) instead of snapping in: with a screen full of posters,
// snapping reads as the page flickering while they trickle in. The fade is native, so hundreds of images cost no JS.
import { computed, effect, Image, type JSX, reduceMotion, resource, View, type ViewStyle } from "nsh";
import { cachedImageSource, imageSource } from "../lib/remote-image";
import { FORM, isTv } from "./layout";
import { DURATION, transition } from "./motion";

const STYLE_COVER = { objectFit: "cover" } as const;
const STYLE_CONTAIN = { objectFit: "contain" } as const;
const HOVER_ZOOM_TRANSITION: ViewStyle = transition("transform", "enter");
const RATIO_POSTER = { aspectRatio: 2 / 3 } as const;
const RATIO_WIDE = { aspectRatio: 16 / 9 } as const;
const RATIO_SQUARE = { aspectRatio: 1 } as const;

function ratioStyle(ratio: number | undefined) {
  if (!ratio) return undefined;
  if (ratio === 2 / 3) return RATIO_POSTER;
  if (ratio === 16 / 9) return RATIO_WIDE;
  if (ratio === 1) return RATIO_SQUARE;
  return { aspectRatio: ratio };
}

export function Artwork(props: {
  src?: string | null;
  /** The Referer the image loads with (the plugin manifest's @imageReferer). */
  referer?: string | null;
  /** cover fills and crops, showing a dark grey placeholder until loaded (the default); contain shows the whole image on a transparent background (a title logo). */
  fit?: "cover" | "contain";
  /** Where the image sits in its box (CSS object-position, such as "left bottom"); centered by default. */
  position?: string;
  /** The blur radius (points) for use as an ambient backdrop (the playback page), where there is no dark grey placeholder and the box is transparent until loaded. */
  blur?: number;
  /** The aspect ratio, such as 2 / 3 for a poster and 16 / 9 for a still; `class` sets the size without one. */
  ratio?: number;
  /** Whether the image fades in once loaded (true by default; false avoids double-fading during shared-bounds hand-offs). */
  fade?: boolean;
  /** Called with the source image's pixel dimensions once loaded. */
  onLoad?: (size: { width: number; height: number }) => void;
  /** Called if downloading or decoding the image fails. */
  onError?: () => void;
  /** Called once the image finishes decoding or fails to load (used by the lightbox loading indicator). */
  onLoadEnd?: () => void;
  /** Desktop only: subtle cover zoom on enclosing `group/card` hover inside the clipped artwork frame (disabled under `reduceMotion()`). */
  hoverZoom?: boolean;
  children?: JSX.Element;
  /** Only for the layout and the corner radius (such as `w-28 rounded-(--radius)`). */
  class?: string;
}) {
  // Reuse already-resolved blob URLs (and direct URLs without a Referer) synchronously; pass resource AbortSignal to cancel stale queued fetches on scroll/unmount.
  const immediate = computed(() => (props.src ? cachedImageSource(props.src, props.referer) : null));
  const loaded = resource(
    () => (props.src && !immediate() ? { src: props.src, referer: props.referer ?? null } : null),
    async ({ src, referer }, { signal }) => ({ src, referer, url: await imageSource(src, referer, signal) }),
  );
  // A recycled cell may still hold the previous request's blob while the next one loads.
  const url = computed(() => {
    if (!props.src) return null;
    const cached = immediate();
    if (cached) return cached;
    const result = loaded();
    return result?.src === props.src && result.referer === (props.referer ?? null) ? result.url : null;
  });
  // Forward Referer-fetch rejections so callers waiting on onError/onLoadEnd never spin forever when <Image> never mounts.
  // Skip the effect on ordinary poster/avatar cells that pass neither callback.
  if ("onError" in props || "onLoadEnd" in props) {
    effect(() => {
      if (props.src && !immediate() && loaded.state() === "errored") {
        props.onError?.();
        props.onLoadEnd?.();
      }
    });
  }
  const fadeDuration = computed(() => (FORM === "desktop" || isTv() || props.fade === false || reduceMotion() ? 0 : DURATION.enter));
  const desktopZoom = computed(() => FORM === "desktop" && !!props.hoverZoom && !reduceMotion());
  const imageStyle = computed(() => {
    const fit = props.fit ?? "cover";
    const base = !props.position
      ? fit === "contain"
        ? STYLE_CONTAIN
        : STYLE_COVER
      : { objectFit: fit, objectPosition: props.position };
    return desktopZoom() ? [base, HOVER_ZOOM_TRANSITION] : base;
  });
  return (
    <View
      class={`overflow-hidden ${props.fit === "contain" || props.blur ? "" : "bg-card"} ${props.class ?? ""}`}
      style={ratioStyle(props.ratio)}
    >
      <If when={url()}>
        {(src) => (
          <Image
            src={src()}
            blurRadius={props.blur}
            fadeDuration={fadeDuration()}
            onLoad={props.onLoad ? (e) => props.onLoad?.(e.size) : undefined}
            onError={props.onError ? () => props.onError?.() : undefined}
            onLoadEnd={props.onLoadEnd}
            class={desktopZoom() ? "absolute inset-0 size-full group-hover/card:scale-[1.03]" : "absolute inset-0 size-full"}
            style={imageStyle()}
          />
        )}
      </If>
      {props.children}
    </View>
  );
}
