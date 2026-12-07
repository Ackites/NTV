// Generates the Android adaptive icons by rendering the SVG sources in assets/icon/ into PNGs of the same name (864×864, 108dp × 8).
// - foreground.svg → foreground.png: the play button and a stack of green cards (on a transparent background with the subject inside the central 66dp safe circle);
// - background.svg → background.png: a diagonal gradient from bright to dark green;
// - monochrome.svg → monochrome.png: the themed icon's silhouette (Android 13+ taking only its transparency and tinting it).
// nsh.json's icon.android references these three PNGs.
// It also writes the launch screen logo assets/launch/logo@3x.png (288×288, that is 96×96dp: the rounded square app icon),
// shown by the app's own launch cover (ui/launch-cover) while the system splash screen carries no logo (see launch-cover's notes),
// and a composite preview .nsh/icon-preview.png (masked as a rounded square and as a circle) which is not committed.
//
// Rendering uses a Chromium based browser in headless mode (drawing SVG gradients, filters and masks to the browser standards) with no npm
// dependency (tools/lib/browser.mjs): Edge or Chrome in their usual places on Windows and macOS or on the PATH (Linux); NTV_BROWSER names another one.
// Usage: node tools/gen-icon.mjs
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRenderer } from "./lib/browser.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ICON_DIR = join(ROOT, "assets/icon");
const WORK_DIR = join(ROOT, ".nsh/icon");
/** The output's side length (pixels). */
const SIZE = 864;
const LAYERS = ["foreground", "background", "monochrome"];
/** The launch logo's side length (pixels), shown by nsh at 3x, that is 96×96dp. */
const LAUNCH_SIZE = 288;
/** The launch logo's corner radius (a share of its side), close to the rounded square icon on the launcher. */
const LAUNCH_RADIUS = "23%";

/** Renders HTML to a PNG at one device pixel per CSS pixel (tools/lib/browser.mjs). */
const screenshot = createRenderer(WORK_DIR);

const PAGE_STYLE = "<style>html,body{margin:0;background:transparent;overflow:hidden}img{display:block}</style>";
const fileUrl = (path) => pathToFileURL(path).href;

// The three layers
for (const layer of LAYERS) {
  const svg = join(ICON_DIR, `${layer}.svg`);
  if (!existsSync(svg)) throw new Error(`missing ${svg}`);
  const out = join(ICON_DIR, `${layer}.png`);
  screenshot(layer, `<!doctype html>${PAGE_STYLE}<img src="${fileUrl(svg)}" width="${SIZE}" height="${SIZE}">`, SIZE, SIZE, out);
  console.log(`assets/icon/${layer}.png (${SIZE}×${SIZE})`);
}

// The preview: the launcher only shows the central 72dp (2/3), masked once as a rounded square and once as a circle, with the themed icon beside them
const TILE = 320;
const layer = (name) =>
  `<img src="${fileUrl(join(ICON_DIR, `${name}.png`))}" style="position:absolute;width:${TILE * 1.5}px;height:${TILE * 1.5}px;left:${-TILE / 4}px;top:${-TILE / 4}px">`;
const tile = (radius, layers, bg = "") =>
  `<div style="position:relative;width:${TILE}px;height:${TILE}px;border-radius:${radius};overflow:hidden;${bg}">${layers}</div>`;
/** The themed icon, which the system tints by the silhouette's transparency and which shows as a white silhouette on the dark background of the preview. */
const themed = layer("monochrome");
const previewHtml = `<!doctype html>${PAGE_STYLE}
<div style="display:flex;gap:40px;padding:40px;background:#2b2f3a">
  ${tile("24%", layer("background") + layer("foreground"))}
  ${tile("50%", layer("background") + layer("foreground"))}
  ${tile("50%", `<div style="position:absolute;inset:0;background:#3a4256"></div>${themed}`)}
</div>`;
// The launch logo: the background and foreground layers taking only the central 72dp the launcher shows, masked as a rounded square
const launchTile = (size) => {
  const img = (name) =>
    `<img src="${fileUrl(join(ICON_DIR, `${name}.png`))}" style="position:absolute;width:${size * 1.5}px;height:${size * 1.5}px;left:${-size / 4}px;top:${-size / 4}px">`;
  return `<div style="position:relative;width:${size}px;height:${size}px;border-radius:${LAUNCH_RADIUS};overflow:hidden">${img("background")}${img("foreground")}</div>`;
};
mkdirSync(join(ROOT, "assets/launch"), { recursive: true });
screenshot("launch", `<!doctype html>${PAGE_STYLE}${launchTile(LAUNCH_SIZE)}`, LAUNCH_SIZE, LAUNCH_SIZE, join(ROOT, "assets/launch/logo@3x.png"));
console.log(`assets/launch/logo@3x.png (${LAUNCH_SIZE}×${LAUNCH_SIZE})`);

const preview = join(ROOT, ".nsh/icon-preview.png");
screenshot("preview", previewHtml, TILE * 3 + 160, TILE + 80, preview);
console.log(".nsh/icon-preview.png (preview)");
