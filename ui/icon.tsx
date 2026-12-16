// Icons: 24 × 24 monochrome vector glyphs drawn on a Canvas using cached Path2D SVG paths across all platforms.
import { Canvas, type CanvasRenderingContext2D, Path2D, token } from "nsh";

type Glyph = string | readonly [stroke: string | null, fill: string] | ((cx: CanvasRenderingContext2D) => void);

const pathCache = new Map<string, Path2D>();
function pathOf(d: string): Path2D {
  let p = pathCache.get(d);
  if (!p) {
    p = new Path2D(d);
    pathCache.set(d, p);
  }
  return p;
}

const circle = (x: number, y: number, r: number) =>
  `M${x - r} ${y}a${r} ${r} 0 1 0 ${r * 2} 0a${r} ${r} 0 1 0 ${-r * 2} 0`;

/** Rounded rectangle path helper matching CanvasRenderingContext2D.roundRect(x, y, w, h, r). */
const rr = (x: number, y: number, w: number, h: number, r: number) =>
  `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}` +
  `V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}` +
  `H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}` +
  `V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`;

/** Eight evenly spaced radial strokes around (12, 12), used by sun. */
const rays = (r1: number, r2: number) =>
  Array.from({ length: 8 }, (_, i) => {
    const a = (i * Math.PI) / 4;
    const [c, s] = [Math.cos(a), Math.sin(a)];
    return `M${(12 + r1 * c).toFixed(2)} ${(12 + r1 * s).toFixed(2)}L${(12 + r2 * c).toFixed(2)} ${(12 + r2 * s).toFixed(2)}`;
  }).join("");

/** Sculpted 6-tooth C1-tangent rounded cog silhouette around (12, 12), average radius 8.5 matching circular icons. */
const GEAR_OUTER =
  "M9.67 4.13A2.34 2.34 0 0 1 14.33 4.13A2.34 2.34 0 0 0 17.65 6.05A2.34 2.34 0 0 1 19.98 10.09" +
  "A2.34 2.34 0 0 0 19.98 13.91A2.34 2.34 0 0 1 17.65 17.95A2.34 2.34 0 0 0 14.33 19.87" +
  "A2.34 2.34 0 0 1 9.67 19.87A2.34 2.34 0 0 0 6.35 17.95A2.34 2.34 0 0 1 4.02 13.91" +
  "A2.34 2.34 0 0 0 4.02 10.09A2.34 2.34 0 0 1 6.35 6.05A2.34 2.34 0 0 0 9.67 4.13Z";

/** Five-pointed star (filled version also strokes so outline weight matches hollow star). */
const STAR =
  "M12 1.9L14.88 8.94L22.46 9.5L16.66 14.41L18.47 21.8L12 17.8L5.53 21.8L7.34 14.41L1.54 9.5L9.12 8.94Z";

const SKIP_ARC = "M9.37 4.92A8.5 8.5 0 1 1 5.99 6.99M12.5 1.8L9.5 4.5L12.5 7.2";

/** A 10 second skip: arc + arrow mirrored horizontally for forward while keeping the digits unmirrored. */
function skip(cx: CanvasRenderingContext2D, back: boolean) {
  cx.save();
  if (!back) {
    cx.translate(24, 0);
    cx.scale(-1, 1);
  }
  cx.stroke(pathOf(SKIP_ARC));
  cx.restore();
  cx.font = "bold 7.5px sans-serif";
  cx.textAlign = "center";
  cx.textBaseline = "middle";
  cx.fillText("10", 12, 13.5);
}

const GLYPHS = {
  home: "M3 11L12 4L21 11M5.5 9.5V20H18.5V9.5M10 20V14.5H14V20",
  search: `${circle(11, 11, 6.5)}M16 16L20.5 20.5`,
  user: `${circle(12, 8, 4)}M4 21a8 8 0 0 1 16 0`,
  play: [null, "M8 5L19 12L8 19Z"],
  pause: [null, `${rr(7, 5, 3.5, 14, 1)}${rr(13.5, 5, 3.5, 14, 1)}`],
  "skip-back": (cx) => skip(cx, true),
  "skip-forward": (cx) => skip(cx, false),
  back: "M15 5L8 12L15 19",
  forward: "M9 5L16 12L9 19",
  "chevron-up": "M6 15L12 9L18 15",
  "chevron-down": "M6 9L12 15L18 9",
  plus: "M12 5V19M5 12H19",
  close: "M6 6L18 18M18 6L6 18",
  check: "M5 12.5L10 17.5L19 7",
  edit: "M4 20L5.2 15.4L15.8 4.8A2.4 2.4 0 0 1 19.2 8.2L8.6 18.8ZM13.6 7L17 10.4",
  trash: "M4 7H20M9 7V4.5H15V7M6.5 7L7.5 20H16.5L17.5 7",
  star: STAR,
  "star-filled": [STAR, STAR],
  history: `${circle(12, 12, 8.5)}M12 7.5V12L15 14`,
  refresh: "M17.3 6.7A7.5 7.5 0 1 1 12 4.5M9.5 2L12 4.5L9.5 7",
  grid: `${rr(4, 4, 7, 7, 1.5)}${rr(13, 4, 7, 7, 1.5)}${rr(4, 13, 7, 7, 1.5)}${rr(13, 13, 7, 7, 1.5)}`,
  list: ["M9 6H20M9 12H20M9 18H20", `${circle(4.5, 6, 1.2)}${circle(4.5, 12, 1.2)}${circle(4.5, 18, 1.2)}`],
  server: [`${rr(4, 4, 16, 7, 2)}${rr(4, 13, 16, 7, 2)}`, `${circle(8, 7.5, 1.1)}${circle(8, 16.5, 1.1)}`],
  fullscreen: "M4 9V4H9M15 4H20V9M20 15V20H15M9 20H4V15",
  "fullscreen-exit": "M9 4V9H4M15 4V9H20M20 15H15V20M4 15H9V20",
  alert: [`${circle(12, 12, 8.5)}M12 7.5V13`, circle(12, 16.5, 1.1)],
  info: [`${circle(12, 12, 8.5)}M12 11V16.5`, circle(12, 7.8, 1.1)],
  gear: `${GEAR_OUTER}${circle(12, 12, 3)}`,
  tv: `${rr(3, 6, 18, 12, 2.5)}M8 21H16M9 2.5L12 6L15 2.5`,
  sparkles: [null, `M10 3Q11 9 17 10Q11 11 10 17Q9 11 3 10Q9 9 10 3Z${circle(18, 18, 2)}`],
  mic: `${rr(9, 3, 6, 11, 3)}M18.5 11A6.5 6.5 0 0 1 5.5 11M12 17.5V21`,
  film: [rr(3.5, 5, 17, 14, 2.5), "M10 9L15 12L10 15Z"],
  folder: "M3.5 18.5V5.5H9.5L11.5 8H20.5V18.5Z",
  clapper: `${rr(3.5, 10, 17, 10, 2)}M4 10L3.2 6.6L19.2 2.8L20 6.2ZM8.6 5.5L10 8.6M13.6 4.3L15 7.4`,
  heart: "M12 19.5C5 15 3 11.5 3 8.8C3 6.2 5 4.5 7.4 4.5C9.4 4.5 11 5.7 12 7.4C13 5.7 14.6 4.5 16.6 4.5C19 4.5 21 6.2 21 8.8C21 11.5 19 15 12 19.5Z",
  minus: "M5 12H19",
  lock: `${rr(5, 10.5, 14, 10, 2.5)}M8 10.5V7.5A4 4 0 0 1 16 7.5V10.5`,
  unlock: `${rr(5, 10.5, 14, 10, 2.5)}M8 10.5V7.5A4 4 0 0 1 15.56 5.68`,
  volume: "M3.5 9.5H7.5L12 5V19L7.5 14.5H3.5ZM14.75 8.97A3.5 3.5 0 0 1 14.75 15.03M16.75 5.5A7.5 7.5 0 0 1 16.75 18.5",
  "volume-mute": "M3.5 9.5H7.5L12 5V19L7.5 14.5H3.5ZM15 9.5L20 14.5M20 9.5L15 14.5",
  cast: [
    "M2.5 8V6A2 2 0 0 1 4.5 4H19.5A2 2 0 0 1 21.5 6V18A2 2 0 0 1 19.5 20H14M2.5 16A4 4 0 0 1 6.5 20M2.5 12A8 8 0 0 1 10.5 20",
    circle(3, 19.5, 1),
  ],
  download: "M12 3.5V15M7 10L12 15L17 10M4 15.5V20H20V15.5",
  scan: "M4 9V4H9M15 4H20V9M20 15V20H15M9 20H4V15M7 12H17",
  paste: "M8.5 4.5H5.5V20.5H18.5V4.5H15.5M9 2.8H15V6.5H9Z",
  gauge: ["M3.98 18.09A9 9 0 1 1 20.02 18.09M12 14L16.5 9", circle(12, 14, 1.3)],
  sun: `${circle(12, 12, 4)}${rays(7, 9)}`,
  bolt: "M13.5 2.5L5 13.5H11.5L10.5 21.5L19 10.5H12.5Z",
  rocket: `M12 2.5Q17.5 7 15.5 15H8.5Q6.5 7 12 2.5Z${circle(12, 8.5, 1.6)}M7.6 11L5 16L8.7 15.2M16.4 11L19 16L15.3 15.2M10.5 17.5L12 21L13.5 17.5`,
  smile: [`${circle(12, 12, 8.5)}M16.28 14.18A4.8 4.8 0 0 1 7.72 14.18`, `${circle(9, 10, 1.1)}${circle(15, 10, 1.1)}`],
  ghost: ["M5 20V11A7 7 0 0 1 19 11V20L16.7 18L14.3 20L12 18L9.7 20L7.3 18Z", `${circle(9.5, 11, 1.2)}${circle(14.5, 11, 1.2)}`],
  globe: `${circle(12, 12, 8.5)}M3.5 12H20.5M8 12a4 8.5 0 1 0 8 0a4 8.5 0 1 0-8 0`,
  link: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",
} satisfies Record<string, Glyph>;

export type IconName = keyof typeof GLYPHS;
export const ICON_NAMES = Object.keys(GLYPHS) as IconName[];
export type IconTone = "foreground" | "muted" | "highlight" | "on-primary" | "on-highlight" | "on-scrim" | "destructive";
export type IconSize = "sm" | "md" | "lg" | "xl";

const TONE_TOKEN = {
  foreground: "foreground",
  muted: "muted-foreground",
  highlight: "highlight",
  "on-primary": "primary-foreground",
  "on-highlight": "highlight-foreground",
  "on-scrim": "scrim-foreground",
  destructive: "destructive",
} as const;

const SIZE_CLASS: Record<IconSize, string> = { sm: "size-4", md: "size-5", lg: "size-6", xl: "size-8" };
const POINTER_NONE = { pointerEvents: "none" } as const;

/** A line icon. Purely decorative and taking no taps; use `IconButton` for a tappable icon. */
export function Icon(props: { name: IconName; size?: IconSize; tone?: IconTone }) {
  return (
    <Canvas
      class={SIZE_CLASS[props.size ?? "md"]}
      style={POINTER_NONE}
      draw={(cx, { width }) => {
        // Tokens and props are read in draw, so theme or icon changes redraw automatically
        const color = token(TONE_TOKEN[props.tone ?? "foreground"]);
        cx.scale(width / 24, width / 24);
        cx.strokeStyle = color;
        cx.fillStyle = color;
        cx.lineWidth = 2;
        cx.lineCap = "round";
        cx.lineJoin = "round";
        const g: Glyph = GLYPHS[props.name];
        if (typeof g === "string") {
          cx.stroke(pathOf(g));
        } else if (typeof g === "function") {
          g(cx);
        } else {
          if (g[1]) cx.fill(pathOf(g[1]));
          if (g[0]) cx.stroke(pathOf(g[0]));
        }
      }}
    />
  );
}
