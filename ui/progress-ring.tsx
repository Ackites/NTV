// A progress ring: an accent colored arc over a translucent white ring, growing clockwise from twelve o'clock.
// It goes around the play button of a "continue watching" card and at the corner of a poster, since a horizontal progress bar looks blunt over the picture and a ring suits a round play button better.
import { Canvas, token } from "nsh";

/**
 * A progress ring filling its parent (`absolute inset-0`, the parent being square). Purely decorative, taking no taps.
 * `value` is 0 to 1 and `stroke` the line width (points).
 */
export function ProgressRing(props: { value: number; stroke?: number }) {
  return (
    <Canvas
      class="absolute inset-0"
      style={{ pointerEvents: "none" }}
      draw={(cx, { width }) => {
        // The tokens and props are read in draw, so a theme or progress change redraws it by itself
        const value = Math.min(1, Math.max(0, props.value));
        const stroke = props.stroke ?? 3;
        const r = (width - stroke) / 2;
        const c = width / 2;
        cx.lineWidth = stroke;
        cx.lineCap = "round";
        cx.strokeStyle = token("foreground");
        cx.globalAlpha = 0.3;
        cx.beginPath();
        cx.arc(c, c, r, 0, Math.PI * 2);
        cx.stroke();
        if (value <= 0) return;
        cx.globalAlpha = 1;
        cx.strokeStyle = token("highlight");
        cx.beginPath();
        cx.arc(c, c, r, -Math.PI / 2, -Math.PI / 2 + value * Math.PI * 2);
        cx.stroke();
      }}
    />
  );
}
