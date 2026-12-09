// The spinner and the skeletons showing a load in progress.
// Which to use (and when to show nothing): a skeleton where the layout of what is coming is known (a poster grid, a grouped list, a row of cards),
// so the page keeps its shape and the content lands in place; a spinner for a short action or where nothing about the shape is known;
// and, for a centered spinner, `pending` (ui/pending) so a load faster than 300 ms shows nothing at all.
// The spinner draws an arc on a Canvas and rotates the whole canvas with the built-in spin animation, since an Android border colored per side cannot be drawn as a ring.
import { Canvas, token, View, type ViewStyle } from "nsh";
import { t } from "../lib/i18n";

export type SpinnerSize = "sm" | "md" | "lg";
export type SpinnerTone = "foreground" | "muted" | "on-primary" | "on-scrim";

/** The diameter and the line width (points). */
const SIZE: Record<SpinnerSize, { diameter: number; stroke: number; box: ViewStyle; canvas: ViewStyle }> = {
  sm: {
    diameter: 16,
    stroke: 2,
    box: { width: 16, height: 16 },
    canvas: {
      width: 16,
      height: 16,
      pointerEvents: "none",
      animationName: "spin",
      animationDuration: 800,
      animationTimingFunction: "linear",
      animationIterationCount: "infinite",
    },
  },
  md: {
    diameter: 24,
    stroke: 2.5,
    box: { width: 24, height: 24 },
    canvas: {
      width: 24,
      height: 24,
      pointerEvents: "none",
      animationName: "spin",
      animationDuration: 800,
      animationTimingFunction: "linear",
      animationIterationCount: "infinite",
    },
  },
  lg: {
    diameter: 36,
    stroke: 3,
    box: { width: 36, height: 36 },
    canvas: {
      width: 36,
      height: 36,
      pointerEvents: "none",
      animationName: "spin",
      animationDuration: 800,
      animationTimingFunction: "linear",
      animationIterationCount: "infinite",
    },
  },
};

const POSTER_RATIO: ViewStyle = { aspectRatio: 2 / 3 };
const TITLE_WIDTHS: readonly ViewStyle[] = [{ width: "56%" }, { width: "44%" }, { width: "62%" }, { width: "50%" }];
const SUB_WIDTHS: readonly ViewStyle[] = [{ width: "34%" }, { width: "40%" }, { width: "28%" }, { width: "36%" }];

const TONE_TOKEN = {
  foreground: "foreground",
  muted: "muted-foreground",
  "on-primary": "primary-foreground",
  "on-scrim": "scrim-foreground",
} as const;

/** The spinning loader: a faint ring with a solid quarter arc over it. */
export function Spinner(props: { size?: SpinnerSize; tone?: SpinnerTone }) {
  const size = () => SIZE[props.size ?? "md"];
  return (
    <View accessibilityLabel={t("common.loading")} style={size().box}>
      <Canvas
        style={size().canvas}
        draw={(cx, { width }) => {
          // The tokens are read in draw, so switching light and dark redraws it by itself
          const color = token(TONE_TOKEN[props.tone ?? "foreground"]);
          const stroke = size().stroke;
          const r = (width - stroke) / 2;
          const c = width / 2;
          cx.lineWidth = stroke;
          cx.lineCap = "round";
          cx.strokeStyle = color;
          cx.globalAlpha = 0.25;
          cx.beginPath();
          cx.arc(c, c, r, 0, Math.PI * 2);
          cx.stroke();
          cx.globalAlpha = 1;
          cx.beginPath();
          cx.arc(c, c, r, -Math.PI / 2, 0);
          cx.stroke();
        }}
      />
    </View>
  );
}

/**
 * A skeleton block holding a place before its content loads, sized and laid out by the caller's `class` (such as `h-4 w-24`).
 * `inset` is for a skeleton inside a card (a list row's lines), where the card's own color would hide it.
 */
export function Skeleton(props: { class?: string; round?: boolean; inset?: boolean; style?: ViewStyle }) {
  return (
    <View
      class={`animate-pulse ${props.inset ? "bg-secondary" : "bg-card"} ${props.round ? "rounded-full" : "rounded-(--radius)"} ${props.class ?? ""}`}
      style={props.style}
      accessibilityElementsHidden
    />
  );
}

/**
 * The skeleton of one poster cell, the same geometry as a poster tile (a 2:3 image and one title line under it),
 * so the real tiles take its place without the grid moving.
 */
export function PosterSkeleton(props: { class?: string }) {
  return (
    <View class={`gap-1.5 ${props.class ?? ""}`} accessibilityElementsHidden>
      <Skeleton class="rounded-(--radius-artwork)" style={POSTER_RATIO} />
      {/* A 15 point title line is 20 points tall: the bar sits in a box of that height */}
      <View class="h-5 justify-center">
        <Skeleton class="h-3 w-3/4" round />
      </View>
    </View>
  );
}

/**
 * The skeleton of a grouped list (`ListSection` with `ListItem`s): a card of `rows` rows at the rows' own height,
 * each with a tile and two lines when `leading` (rows with an icon tile or a logo) and one line otherwise.
 * A list page shows it on its first load instead of a spinner in an empty page: the page keeps its shape, and the rows land where their placeholders were.
 */
export function ListSkeleton(props: { rows: number; leading?: boolean; title?: boolean }) {
  return (
    <View class="gap-1.5" accessibilityLabel={t("common.loading")}>
      <If when={props.title}>
        {/* The group title's line (15 points, 20 tall) */}
        <View class="h-5 justify-center px-1">
          <Skeleton class="h-3 w-24" round />
        </View>
      </If>
      <View class="overflow-hidden rounded-(--radius) bg-card">
        <Each of={Array.from({ length: props.rows }, (_, i) => i)}>
          {(i) => (
            <View>
              <If when={i() > 0}>
                <View class={`mr-4 h-px bg-border ${props.leading ? "ml-[60px]" : "ml-4"}`} />
              </If>
              <View class="min-h-[52px] flex-row items-center gap-3 px-4 py-2.5">
                <If when={props.leading}>
                  <Skeleton inset class="size-7 rounded-[7px]" />
                </If>
                <View class="flex-1 gap-2">
                  {/* Widths vary by row so the block reads as text, not as a grid of bars */}
                  <Skeleton inset round class="h-3.5" style={TITLE_WIDTHS[i() % 4]} />
                  <If when={props.leading}>
                    <Skeleton inset round class="h-2.5" style={SUB_WIDTHS[i() % 4]} />
                  </If>
                </View>
              </View>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}
