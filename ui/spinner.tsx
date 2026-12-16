// The spinner, progress ring and skeletons showing a load in progress.
// Which to use (and when to show nothing): a skeleton where the layout of what is coming is known (a poster grid, a grouped list, a row of cards),
// so the page keeps its shape and the content lands in place; a spinner for a short action or where nothing about the shape is known;
// and, for a centered spinner, `pending` (ui/pending) so a load faster than 300 ms shows nothing at all.
// Spinner and ProgressRing draw arcs on a Canvas (Android borders colored per side cannot be drawn as a ring).
import { Canvas, type CanvasRenderingContext2D, reduceMotion, Text, token, View, type ViewStyle } from "nsh";
import { t } from "../lib/i18n";
import { FORM } from "./layout";
import { GAP, LAYOUT_SPACE, PAD_X, PAD_Y } from "./spacing";
import { DividedList } from "./surface";

export type SpinnerSize = "sm" | "md" | "lg";
export type SpinnerTone = "foreground" | "muted" | "on-primary" | "on-scrim";

const SPIN_ANIM: ViewStyle = {
  pointerEvents: "none",
  animationName: "spin",
  animationDuration: 800,
  animationTimingFunction: "linear",
  animationIterationCount: "infinite",
};

function spinSpec(diameter: number, stroke: number) {
  const box: ViewStyle = { width: diameter, height: diameter };
  return { stroke, box, canvas: { ...box, ...SPIN_ANIM } as ViewStyle };
}

const SIZE: Record<SpinnerSize, ReturnType<typeof spinSpec>> = {
  sm: spinSpec(16, 2),
  md: spinSpec(24, 2.5),
  lg: spinSpec(36, 3),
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

/** Draws a faint full ring with an optional solid foreground arc starting at 12 o'clock. */
function drawRing(
  cx: CanvasRenderingContext2D,
  width: number,
  stroke: number,
  trackColor: string,
  trackAlpha: number,
  arcColor: string,
  sweep: number,
) {
  const r = (width - stroke) / 2;
  const c = width / 2;
  cx.lineWidth = stroke;
  cx.lineCap = "round";
  cx.strokeStyle = trackColor;
  cx.globalAlpha = trackAlpha;
  cx.beginPath();
  cx.arc(c, c, r, 0, Math.PI * 2);
  cx.stroke();
  if (sweep <= 0) return;
  cx.globalAlpha = 1;
  cx.strokeStyle = arcColor;
  cx.beginPath();
  cx.arc(c, c, r, -Math.PI / 2, -Math.PI / 2 + sweep);
  cx.stroke();
}

/** The spinning loader: a faint ring with a solid quarter arc over it. */
export function Spinner(props: { size?: SpinnerSize; tone?: SpinnerTone }) {
  const size = () => SIZE[props.size ?? "md"];
  return (
    <View accessibilityLabel={t("common.loading")} style={size().box}>
      <Canvas
        style={reduceMotion() ? size().box : size().canvas}
        draw={(cx, { width }) => {
          // Tokens are read in draw, so switching light and dark redraws automatically
          const color = token(TONE_TOKEN[props.tone ?? "foreground"]);
          drawRing(cx, width, size().stroke, color, 0.25, color, Math.PI / 2);
        }}
      />
    </View>
  );
}

/**
 * A progress ring filling its parent (`absolute inset-0`, the parent being square). Purely decorative, taking no taps.
 * Goes around the play button of a "continue watching" card and at the corner of a poster, growing clockwise from 12 o'clock.
 */
export function ProgressRing(props: { value: number; stroke?: number }) {
  return (
    <Canvas
      class="absolute inset-0"
      style={{ pointerEvents: "none" }}
      draw={(cx, { width }) => {
        const value = Math.min(1, Math.max(0, props.value));
        drawRing(cx, width, props.stroke ?? 3, token("foreground"), 0.3, token("highlight"), value * Math.PI * 2);
      }}
    />
  );
}

/** A skeleton block holding a place before its content loads; `inset` contrasts inside a card. */
export function Skeleton(props: { class?: string; round?: boolean; inset?: boolean; style?: ViewStyle }) {
  return (
    <View
      class={`${reduceMotion() ? "" : "animate-pulse"} ${props.inset ? "bg-secondary" : "bg-card"} ${props.round ? "rounded-full" : "rounded-(--radius)"} ${props.class ?? ""}`}
      style={props.style}
      accessibilityElementsHidden
    />
  );
}

/** Match BackdropTile's two text lines even at a non-default system font scale. */
export function BackdropSkeleton() {
  return (
    <View class={GAP.compact} accessibilityElementsHidden>
      <Skeleton style={{ aspectRatio: 16 / 9 }} />
      <View class={LAYOUT_SPACE.titleLockup}>
        <View class="justify-center">
          <Text class="text-[15px] line-clamp-1">{" "}</Text>
          <Skeleton class="absolute left-0 h-3.5 w-1/2" round />
        </View>
        <View class="justify-center">
          <Text class="text-[13px] line-clamp-1">{" "}</Text>
          <Skeleton class="absolute left-0 h-2.5 w-1/4" round />
        </View>
      </View>
    </View>
  );
}

/** The skeleton of one poster cell (a 2:3 image and one title line under it) so the grid never reflows. */
export function PosterSkeleton(props: { class?: string }) {
  return (
    <View class={`${GAP.compact} ${props.class ?? ""}`} accessibilityElementsHidden>
      <Skeleton class="rounded-(--radius-artwork)" style={POSTER_RATIO} />
      <View class="h-5 justify-center">
        <Skeleton class="h-3 w-3/4" round />
      </View>
    </View>
  );
}

/**
 * The skeleton of a grouped list (`ListSection` with `ListItem`s): a card of `rows` rows at the rows' own height,
 * each with a tile and two lines when `leading` (rows with an icon tile or a logo) and one line otherwise.
 * Widths vary by row so the block reads as text rather than a grid of bars.
 */
export function ListSkeleton(props: { rows: number; leading?: boolean; title?: boolean }) {
  const desktop = FORM === "desktop";
  const rowClass = desktop
    ? `min-h-11 flex-row items-center ${LAYOUT_SPACE.rowColumns} ${PAD_X.container} ${PAD_Y.compact}`
    : `min-h-[52px] flex-row items-center ${LAYOUT_SPACE.rowColumns} ${PAD_X.container} ${PAD_Y.compact}`;
  return (
    <View class={LAYOUT_SPACE.labelToBody} accessibilityLabel={t("common.loading")}>
      <If when={props.title}>
        <View class="h-5 justify-center px-1">
          <Skeleton class="h-3 w-24" round />
        </View>
      </If>
      <View class="overflow-hidden rounded-(--radius) bg-card">
        <DividedList each={Array.from({ length: props.rows }, (_, i) => i)} inset={props.leading}>
          {(i) => (
            <View class={rowClass}>
              <If when={props.leading}>
                <Skeleton inset class="size-7 rounded-[8px]" />
              </If>
              <View class={`flex-1 ${GAP.compact}`}>
                <Skeleton inset round class="h-3.5" style={TITLE_WIDTHS[i() % 4]} />
                <If when={props.leading}>
                  <Skeleton inset round class="h-2.5" style={SUB_WIDTHS[i() % 4]} />
                </If>
              </View>
            </View>
          )}
        </DividedList>
      </View>
    </View>
  );
}
