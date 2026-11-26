// Generates the Android adaptive icons by rendering the SVG sources in assets/icon/ into PNGs of the same name (864×864, 108dp × 8).
// - foreground.svg → foreground.png: the play button and a stack of green cards (on a transparent background with the subject inside the central 66dp safe circle);
// - background.svg → background.png: a diagonal gradient from bright to dark green;
// - monochrome.svg → monochrome.png: the themed icon's silhouette (Android 13+ taking only its transparency and tinting it).
//
// Rendering uses Microsoft Edge's headless mode (bundled with Windows, drawing SVG gradients, filters and masks to the browser standards) with no npm dependency.
// Without Edge, NTV_EDGE names the path of msedge.exe (or any Chromium based browser).
// Usage: node tools/gen-icon.mjs
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ICON_DIR = join(ROOT, "assets/icon");
const WORK_DIR = join(ROOT, ".nsh/icon");
/** The output's side length (pixels). */
const SIZE = 864;
const LAYERS = ["foreground", "background", "monochrome"];

/** Finding Edge: the environment variable first and then Windows' two default install locations. */
function findBrowser() {
  const candidates = [
    process.env.NTV_EDGE,
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  ].filter(Boolean);
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error("找不到 Microsoft Edge：请用环境变量 NTV_EDGE 指定浏览器路径");
  return found;
}

const BROWSER = findBrowser();

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Waits for `path` to appear and stop growing, since msedge.exe returns at once and the child writes the screenshot later. */
function waitForFile(path, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastSize = -1;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const size = statSync(path).size;
      if (size > 0 && size === lastSize) return true;
      lastSize = size;
    }
    sleep(200);
  }
  return false;
}

/** Renders a piece of HTML to a PNG with the headless browser (transparent background, the window being the canvas). */
function screenshot(name, html, width, height, out) {
  const page = join(WORK_DIR, `${name}.html`);
  writeFileSync(page, html);
  rmSync(out, { force: true });
  const result = spawnSync(
    BROWSER,
    [
      "--headless=new",
      // A separate user directory, so the profile is not contended with a running browser (which would take the task over and exit at once)
      `--user-data-dir=${join(WORK_DIR, "profile")}`,
      "--no-first-run",
      "--disable-gpu",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      "--default-background-color=00000000",
      `--window-size=${width},${height}`,
      `--screenshot=${out}`,
      pathToFileURL(page).href,
    ],
    { stdio: "pipe", timeout: 60_000 },
  );
  if (result.status !== 0 || !waitForFile(out, 30_000)) {
    throw new Error(`渲染 ${name} 失败（退出码 ${result.status}）：${result.stderr?.toString() || result.error || ""}`);
  }
}

const PAGE_STYLE = "<style>html,body{margin:0;background:transparent;overflow:hidden}img{display:block}</style>";
const fileUrl = (path) => pathToFileURL(path).href;

mkdirSync(WORK_DIR, { recursive: true });

// The three layers
for (const layer of LAYERS) {
  const svg = join(ICON_DIR, `${layer}.svg`);
  if (!existsSync(svg)) throw new Error(`缺少 ${svg}`);
  const out = join(ICON_DIR, `${layer}.png`);
  screenshot(layer, `<!doctype html>${PAGE_STYLE}<img src="${fileUrl(svg)}" width="${SIZE}" height="${SIZE}">`, SIZE, SIZE, out);
  console.log(`assets/icon/${layer}.png（${SIZE}×${SIZE}）`);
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
const preview = join(ROOT, ".nsh/icon-preview.png");
screenshot("preview", previewHtml, TILE * 3 + 160, TILE + 80, preview);
console.log(".nsh/icon-preview.png（预览）");
