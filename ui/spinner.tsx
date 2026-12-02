// The spinner and the skeletons showing a load in progress.
// The spinner draws an arc on a Canvas and rotates the whole canvas with the built-in spin animation, since an Android border colored per side cannot be drawn as a ring.
import { Canvas, token, View, type ViewStyle } from "nsh";
import { t } from "../lib/i18n";

export type SpinnerSize = "sm" | "md" | "lg";
export type SpinnerTone = "foreground" | "muted" | "on-primary";

/** The diameter and the line width (points). */
const SIZE: Record<SpinnerSize, { diameter: number; stroke: number }> = {
  sm: { diameter: 16, stroke: 2 },
  md: { diameter: 24, stroke: 2.5 },
  lg: { diameter: 36, stroke: 3 },
};

const TONE_TOKEN = {
  foreground: "foreground",
  muted: "muted-foreground",
  "on-primary": "primary-foreground",
} as const;

/** The spinning loader: a faint ring with a solid quarter arc over it. */
export function Spinner(props: { size?: SpinnerSize; tone?: SpinnerTone }) {
  const size = () => SIZE[props.size ?? "md"];
  return (
    <View accessibilityLabel={t("common.loading")} style={{ width: size().diameter, height: size().diameter }}>
      <Canvas
        style={{
          width: size().diameter,
          height: size().diameter,
          pointerEvents: "none",
          animationName: "spin",
          animationDuration: 800,
          animationTimingFunction: "linear",
          animationIterationCount: "infinite",
        }}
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

/** A skeleton block holding a place before its content loads, sized and laid out by the caller's `class` (such as `h-4 w-24`). */
export function Skeleton(props: { class?: string; round?: boolean; style?: ViewStyle }) {
  return (
    <View
      class={`animate-pulse bg-card ${props.round ? "rounded-full" : "rounded-(--radius)"} ${props.class ?? ""}`}
      style={props.style}
    />
  );
}
