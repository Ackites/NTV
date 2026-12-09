// Icons: line icons drawn on a Canvas in a 24 × 24 grid, colored from theme tokens (following light and dark automatically).
import { Canvas, type CanvasRenderingContext2D, token } from "nsh";

type Draw = (cx: CanvasRenderingContext2D) => void;

/** A polyline whose points are [x0, y0, x1, y1, ...]. */
const line = (cx: CanvasRenderingContext2D, points: number[]) => {
  cx.beginPath();
  cx.moveTo(points[0], points[1]);
  for (let i = 2; i < points.length; i += 2) cx.lineTo(points[i], points[i + 1]);
  cx.stroke();
};

const rect = (cx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, fill = false) => {
  cx.beginPath();
  cx.roundRect(x, y, w, h, r);
  if (fill) cx.fill();
  else cx.stroke();
};

const circle = (cx: CanvasRenderingContext2D, x: number, y: number, r: number, fill = false) => {
  cx.beginPath();
  cx.arc(x, y, r, 0, Math.PI * 2);
  if (fill) cx.fill();
  else cx.stroke();
};

/**
 * A five pointed star whose circumscribed radius is close to half the grid so it looks as large as the other icons (a star is hollow between its points and looks small with a smaller radius).
 * The filled star is also stroked with the same line width, so its outline matches the hollow one and its points are as round, keeping favoriting from changing its size.
 */
const star = (cx: CanvasRenderingContext2D, fill: boolean) => {
  cx.beginPath();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? 11 : 4.9;
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const x = 12 + r * Math.cos(a);
    const y = 12.9 + r * Math.sin(a);
    if (i === 0) cx.moveTo(x, y);
    else cx.lineTo(x, y);
  }
  cx.closePath();
  if (fill) cx.fill();
  cx.stroke();
};

/** A 10 second skip: a large arc with its gap at the top left holding an arrow and "10" in the middle. Forward is the horizontal mirror of back (with the digits not mirrored). */
const skip = (cx: CanvasRenderingContext2D, back: boolean) => {
  cx.save();
  if (!back) {
    cx.translate(24, 0);
    cx.scale(-1, 1);
  }
  cx.beginPath();
  cx.arc(12, 13, 8.5, -Math.PI * 0.6, Math.PI * 1.25);
  cx.stroke();
  // The arrow sits at the top of the gap (the arc's start) pointing counterclockwise
  line(cx, [12.5, 1.8, 9.5, 4.5, 12.5, 7.2]);
  cx.restore();
  cx.font = "bold 7.5px sans-serif";
  cx.textAlign = "center";
  cx.textBaseline = "middle";
  cx.fillText("10", 12, 13.5);
};

/** A filled triangle (play). */
const triangle = (cx: CanvasRenderingContext2D, points: number[]) => {
  cx.beginPath();
  cx.moveTo(points[0], points[1]);
  cx.lineTo(points[2], points[3]);
  cx.lineTo(points[4], points[5]);
  cx.closePath();
  cx.fill();
};

const GLYPHS = {
  home: (cx) => {
    line(cx, [3, 11, 12, 4, 21, 11]);
    line(cx, [5.5, 9.5, 5.5, 20, 18.5, 20, 18.5, 9.5]);
    line(cx, [10, 20, 10, 14.5, 14, 14.5, 14, 20]);
  },
  search: (cx) => {
    circle(cx, 11, 11, 6.5);
    line(cx, [16, 16, 20.5, 20.5]);
  },
  user: (cx) => {
    circle(cx, 12, 8, 4);
    cx.beginPath();
    cx.arc(12, 21, 8, Math.PI, Math.PI * 2);
    cx.stroke();
  },
  play: (cx) => triangle(cx, [8, 5, 19, 12, 8, 19]),
  pause: (cx) => {
    rect(cx, 7, 5, 3.5, 14, 1, true);
    rect(cx, 13.5, 5, 3.5, 14, 1, true);
  },
  "skip-back": (cx) => skip(cx, true),
  "skip-forward": (cx) => skip(cx, false),
  back: (cx) => line(cx, [15, 5, 8, 12, 15, 19]),
  forward: (cx) => line(cx, [9, 5, 16, 12, 9, 19]),
  "chevron-down": (cx) => line(cx, [6, 9, 12, 15, 18, 9]),
  plus: (cx) => {
    line(cx, [12, 5, 12, 19]);
    line(cx, [5, 12, 19, 12]);
  },
  close: (cx) => {
    line(cx, [6, 6, 18, 18]);
    line(cx, [18, 6, 6, 18]);
  },
  check: (cx) => line(cx, [5, 12.5, 10, 17.5, 19, 7]),
  trash: (cx) => {
    line(cx, [4, 7, 20, 7]);
    line(cx, [9, 7, 9, 4.5, 15, 4.5, 15, 7]);
    line(cx, [6.5, 7, 7.5, 20, 16.5, 20, 17.5, 7]);
  },
  star: (cx) => star(cx, false),
  "star-filled": (cx) => star(cx, true),
  history: (cx) => {
    circle(cx, 12, 12, 8.5);
    line(cx, [12, 7.5, 12, 12, 15, 14]);
  },
  refresh: (cx) => {
    cx.beginPath();
    cx.arc(12, 12, 7.5, -Math.PI * 0.25, Math.PI * 1.5);
    cx.stroke();
    line(cx, [9.5, 2, 12, 4.5, 9.5, 7]);
  },
  grid: (cx) => {
    rect(cx, 4, 4, 7, 7, 1.5);
    rect(cx, 13, 4, 7, 7, 1.5);
    rect(cx, 4, 13, 7, 7, 1.5);
    rect(cx, 13, 13, 7, 7, 1.5);
  },
  list: (cx) => {
    for (const y of [6, 12, 18]) {
      line(cx, [9, y, 20, y]);
      circle(cx, 4.5, y, 1.2, true);
    }
  },
  server: (cx) => {
    rect(cx, 4, 4, 16, 7, 2);
    rect(cx, 4, 13, 16, 7, 2);
    circle(cx, 8, 7.5, 1.1, true);
    circle(cx, 8, 16.5, 1.1, true);
  },
  fullscreen: (cx) => {
    line(cx, [4, 9, 4, 4, 9, 4]);
    line(cx, [15, 4, 20, 4, 20, 9]);
    line(cx, [20, 15, 20, 20, 15, 20]);
    line(cx, [9, 20, 4, 20, 4, 15]);
  },
  "fullscreen-exit": (cx) => {
    line(cx, [9, 4, 9, 9, 4, 9]);
    line(cx, [15, 4, 15, 9, 20, 9]);
    line(cx, [20, 15, 15, 15, 15, 20]);
    line(cx, [4, 15, 9, 15, 9, 20]);
  },
  alert: (cx) => {
    circle(cx, 12, 12, 8.5);
    line(cx, [12, 7.5, 12, 13]);
    circle(cx, 12, 16.5, 1.1, true);
  },
  info: (cx) => {
    circle(cx, 12, 12, 8.5);
    circle(cx, 12, 7.8, 1.1, true);
    line(cx, [12, 11, 12, 16.5]);
  },
  more: (cx) => {
    for (const x of [6, 12, 18]) circle(cx, x, 12, 1.6, true);
  },
  gear: (cx) => {
    circle(cx, 12, 12, 3);
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      line(cx, [12 + 6 * Math.cos(a), 12 + 6 * Math.sin(a), 12 + 8.5 * Math.cos(a), 12 + 8.5 * Math.sin(a)]);
    }
    circle(cx, 12, 12, 6);
  },
  tv: (cx) => {
    rect(cx, 3, 6, 18, 12, 2.5);
    line(cx, [8, 21, 16, 21]);
    line(cx, [9, 2.5, 12, 6, 15, 2.5]);
  },
  sparkles: (cx) => {
    cx.beginPath();
    cx.moveTo(10, 3);
    cx.quadraticCurveTo(11, 9, 17, 10);
    cx.quadraticCurveTo(11, 11, 10, 17);
    cx.quadraticCurveTo(9, 11, 3, 10);
    cx.quadraticCurveTo(9, 9, 10, 3);
    cx.fill();
    circle(cx, 18, 18, 2, true);
  },
  mic: (cx) => {
    rect(cx, 9, 3, 6, 11, 3);
    cx.beginPath();
    cx.arc(12, 11, 6.5, 0, Math.PI);
    cx.stroke();
    line(cx, [12, 17.5, 12, 21]);
  },
  film: (cx) => {
    rect(cx, 3.5, 5, 17, 14, 2.5);
    triangle(cx, [10, 9, 15, 12, 10, 15]);
  },
  /** A folder (a library directory). */
  folder: (cx) => {
    cx.lineJoin = "round";
    line(cx, [3.5, 18.5, 3.5, 5.5, 9.5, 5.5, 11.5, 8, 20.5, 8, 20.5, 18.5, 3.5, 18.5]);
  },
  // The icons used by the category tiles
  /** A clapperboard. */
  clapper: (cx) => {
    rect(cx, 3.5, 10, 17, 10, 2);
    cx.beginPath();
    cx.moveTo(4, 10);
    cx.lineTo(3.2, 6.6);
    cx.lineTo(19.2, 2.8);
    cx.lineTo(20, 6.2);
    cx.closePath();
    cx.stroke();
    line(cx, [8.6, 5.5, 10, 8.6]);
    line(cx, [13.6, 4.3, 15, 7.4]);
  },
  heart: (cx) => {
    cx.beginPath();
    cx.moveTo(12, 19.5);
    cx.bezierCurveTo(5, 15, 3, 11.5, 3, 8.8);
    cx.bezierCurveTo(3, 6.2, 5, 4.5, 7.4, 4.5);
    cx.bezierCurveTo(9.4, 4.5, 11, 5.7, 12, 7.4);
    cx.bezierCurveTo(13, 5.7, 14.6, 4.5, 16.6, 4.5);
    cx.bezierCurveTo(19, 4.5, 21, 6.2, 21, 8.8);
    cx.bezierCurveTo(21, 11.5, 19, 15, 12, 19.5);
    cx.closePath();
    cx.stroke();
  },
  /** A minus sign (turning the volume down). */
  minus: (cx) => {
    line(cx, [5, 12, 19, 12]);
  },
  /** A lock (the lock screen): a body with the shackle closed. */
  lock: (cx) => {
    rect(cx, 5, 10.5, 14, 10, 2.5);
    cx.beginPath();
    cx.moveTo(8, 10.5);
    cx.lineTo(8, 7.5);
    cx.arc(12, 7.5, 4, Math.PI, 0);
    cx.lineTo(16, 10.5);
    cx.stroke();
  },
  /** Unlocked: the shackle lifted on the right. */
  unlock: (cx) => {
    rect(cx, 5, 10.5, 14, 10, 2.5);
    cx.beginPath();
    cx.moveTo(8, 10.5);
    cx.lineTo(8, 7.5);
    cx.arc(12, 7.5, 4, Math.PI, -Math.PI * 0.15);
    cx.stroke();
  },
  /** The volume: a speaker with two sound waves. */
  volume: (cx) => {
    cx.beginPath();
    cx.moveTo(3.5, 9.5);
    cx.lineTo(7.5, 9.5);
    cx.lineTo(12, 5);
    cx.lineTo(12, 19);
    cx.lineTo(7.5, 14.5);
    cx.lineTo(3.5, 14.5);
    cx.closePath();
    cx.stroke();
    cx.beginPath();
    cx.arc(13, 12, 3.5, -Math.PI / 3, Math.PI / 3);
    cx.stroke();
    cx.beginPath();
    cx.arc(13, 12, 7.5, -Math.PI / 3, Math.PI / 3);
    cx.stroke();
  },
  /** Subtitles: two lines of uneven length in a rounded box. */
  captions: (cx) => {
    rect(cx, 2.5, 5, 19, 14, 3);
    line(cx, [6.5, 11, 11, 11]);
    line(cx, [13.5, 11, 17.5, 11]);
    line(cx, [6.5, 15, 14, 15]);
  },
  /** Casting: a screen with three signal arcs at its bottom left. */
  cast: (cx) => {
    cx.beginPath();
    cx.moveTo(2.5, 8);
    cx.lineTo(2.5, 6);
    cx.arcTo(2.5, 4, 4.5, 4, 2);
    cx.lineTo(19.5, 4);
    cx.arcTo(21.5, 4, 21.5, 6, 2);
    cx.lineTo(21.5, 18);
    cx.arcTo(21.5, 20, 19.5, 20, 2);
    cx.lineTo(14, 20);
    cx.stroke();
    cx.beginPath();
    cx.arc(2.5, 20, 4, -Math.PI / 2, 0);
    cx.stroke();
    cx.beginPath();
    cx.arc(2.5, 20, 8, -Math.PI / 2, 0);
    cx.stroke();
    circle(cx, 3, 19.5, 1, true);
  },
  /** Downloads: an arrow pointing down onto a tray. */
  download: (cx) => {
    line(cx, [12, 3.5, 12, 15]);
    line(cx, [7, 10, 12, 15, 17, 10]);
    line(cx, [4, 15.5, 4, 20, 20, 20, 20, 15.5]);
  },
  /** Scanning: four corner brackets with a scan line between them. */
  scan: (cx) => {
    line(cx, [4, 9, 4, 4, 9, 4]);
    line(cx, [15, 4, 20, 4, 20, 9]);
    line(cx, [20, 15, 20, 20, 15, 20]);
    line(cx, [9, 20, 4, 20, 4, 15]);
    line(cx, [7, 12, 17, 12]);
  },
  /** Paste: a clipboard (a clip holding a board). */
  paste: (cx) => {
    line(cx, [8.5, 4.5, 5.5, 4.5, 5.5, 20.5, 18.5, 20.5, 18.5, 4.5, 15.5, 4.5]);
    line(cx, [9, 2.8, 15, 2.8, 15, 6.5, 9, 6.5, 9, 2.8]);
  },
  /** The speed: a gauge with a needle. */
  gauge: (cx) => {
    cx.beginPath();
    cx.arc(12, 14, 9, Math.PI * 0.85, Math.PI * 2.15);
    cx.stroke();
    line(cx, [12, 14, 16.5, 9]);
    circle(cx, 12, 14, 1.3, true);
  },
  /** The sun: a disc with eight rays. */
  sun: (cx) => {
    circle(cx, 12, 12, 4);
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      line(cx, [12 + 7 * Math.cos(a), 12 + 7 * Math.sin(a), 12 + 9 * Math.cos(a), 12 + 9 * Math.sin(a)]);
    }
  },
  /** A lightning bolt. */
  bolt: (cx) => {
    cx.beginPath();
    cx.moveTo(13.5, 2.5);
    cx.lineTo(5, 13.5);
    cx.lineTo(11.5, 13.5);
    cx.lineTo(10.5, 21.5);
    cx.lineTo(19, 10.5);
    cx.lineTo(12.5, 10.5);
    cx.closePath();
    cx.stroke();
  },
  rocket: (cx) => {
    cx.beginPath();
    cx.moveTo(12, 2.5);
    cx.quadraticCurveTo(17.5, 7, 15.5, 15);
    cx.lineTo(8.5, 15);
    cx.quadraticCurveTo(6.5, 7, 12, 2.5);
    cx.closePath();
    cx.stroke();
    circle(cx, 12, 8.5, 1.6);
    line(cx, [7.6, 11, 5, 16, 8.7, 15.2]);
    line(cx, [16.4, 11, 19, 16, 15.3, 15.2]);
    line(cx, [10.5, 17.5, 12, 21, 13.5, 17.5]);
  },
  /** A smiley face. */
  smile: (cx) => {
    circle(cx, 12, 12, 8.5);
    cx.beginPath();
    cx.arc(12, 12, 4.8, Math.PI * 0.15, Math.PI * 0.85);
    cx.stroke();
    circle(cx, 9, 10, 1.1, true);
    circle(cx, 15, 10, 1.1, true);
  },
  /** A ghost: a dome with a jagged hem and two eyes. */
  ghost: (cx) => {
    cx.beginPath();
    cx.moveTo(5, 20);
    cx.lineTo(5, 11);
    cx.arc(12, 11, 7, Math.PI, 0);
    cx.lineTo(19, 20);
    for (const [x, y] of [[16.7, 18], [14.3, 20], [12, 18], [9.7, 20], [7.3, 18]]) cx.lineTo(x, y);
    cx.closePath();
    cx.stroke();
    circle(cx, 9.5, 11, 1.2, true);
    circle(cx, 14.5, 11, 1.2, true);
  },
  /** A globe: an outline, the equator and one meridian. */
  globe: (cx) => {
    circle(cx, 12, 12, 8.5);
    line(cx, [3.5, 12, 20.5, 12]);
    cx.beginPath();
    cx.ellipse(12, 12, 4, 8.5, 0, 0, Math.PI * 2);
    cx.stroke();
  },
} satisfies Record<string, Draw>;

/** An icon name. */
export type IconName = keyof typeof GLYPHS;

/** Every icon name (for the component gallery page). */
export const ICON_NAMES = Object.keys(GLYPHS) as IconName[];

/** An icon's semantic tone, matching a theme token: highlight is the accent color (the current tab, favorited), on-primary goes on the light primary button, on-highlight on an accent background and on-scrim over a dark scrim in any theme. */
export type IconTone = "foreground" | "muted" | "highlight" | "on-primary" | "on-highlight" | "on-scrim" | "destructive";

const TONE_TOKEN = {
  foreground: "foreground",
  muted: "muted-foreground",
  highlight: "highlight",
  "on-primary": "primary-foreground",
  "on-highlight": "highlight-foreground",
  "on-scrim": "scrim-foreground",
  destructive: "destructive",
} as const;

/** The icon sizes: sm 16, md 20, lg 24 and xl 32 points. */
export type IconSize = "sm" | "md" | "lg" | "xl";

const SIZE_CLASS: Record<IconSize, string> = { sm: "size-4", md: "size-5", lg: "size-6", xl: "size-8" };
const POINTER_NONE = { pointerEvents: "none" } as const;

/** A line icon. Purely decorative and taking no taps; use `IconButton` for a tappable icon. */
export function Icon(props: { name: IconName; size?: IconSize; tone?: IconTone }) {
  return (
    <Canvas
      class={SIZE_CLASS[props.size ?? "md"]}
      style={POINTER_NONE}
      draw={(cx, { width }) => {
        // The tokens and props are read in draw, so a theme or icon change redraws it by itself
        const color = token(TONE_TOKEN[props.tone ?? "foreground"]);
        cx.scale(width / 24, width / 24);
        cx.strokeStyle = color;
        cx.fillStyle = color;
        cx.lineWidth = 2;
        cx.lineCap = "round";
        cx.lineJoin = "round";
        GLYPHS[props.name](cx);
      }}
    />
  );
}
