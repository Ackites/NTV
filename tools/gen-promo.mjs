// Generates the documentation artwork under docs/images/ from the committed screenshots in docs/images/screens/:
// - banner.png / banner.zh-CN.png: the README header of each language — the app mark, the name, a tagline and three phone mockups;
// - showcase.png: one row of four phone mockups (home, detail, player, plugins), shared by both READMEs.
// The inputs are real screenshots taken on a device or emulator (docs/development.md says how to refresh them).
// Rendering uses the same headless Chromium based browser as tools/gen-icon.mjs, so there is no npm dependency and the
// gradients, shadows and rounded corners come out the way a browser draws them.
// Usage: node tools/gen-promo.mjs
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRenderer } from "./lib/browser.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const IMAGE_DIR = join(ROOT, "docs/images");
const SCREEN_DIR = join(IMAGE_DIR, "screens");
const WORK_DIR = join(ROOT, ".nsh/promo");
/** The screenshots, in the order they appear; every one is a 720×1280 portrait shot of the phone form. */
const SCREENS = ["home", "detail", "player", "plugins"];
/** The three the banner shows, the middle one in front. */
const BANNER_SCREENS = ["detail", "home", "player"];
/** The banner's text per language: the file it is written to, the tagline and the capability pills. */
const BANNERS = [
  {
    out: "banner.png",
    tagline: "A player and a plugin framework for Android phones and tablets.",
    pills: ["Plugins", "Blu-ray &amp; HDR", "NAS / WebDAV / SMB", "Downloads", "Casting", "Tablet"],
  },
  {
    out: "banner.zh-CN.png",
    tagline: "适配 Android 手机与平板的播放器与插件框架。",
    pills: ["插件", "蓝光原盘与 HDR", "NAS / WebDAV / SMB", "下载", "投屏", "平板"],
  },
];

const render = createRenderer(WORK_DIR);

/** A data URL, so the rendered page needs no file access of its own. */
function dataUrl(path, mime) {
  if (!existsSync(path)) throw new Error(`missing ${path}`);
  return `data:${mime};base64,${readFileSync(path).toString("base64")}`;
}

/** Device pixels per CSS pixel for the rendered images. */
const SCALE = 2;

const logo = dataUrl(join(IMAGE_DIR, "logo.svg"), "image/svg+xml");
const screens = Object.fromEntries(SCREENS.map((name) => [name, dataUrl(join(SCREEN_DIR, `${name}.jpg`), "image/jpeg")]));

/** One phone: a dark bezel with the screenshot inside, `width` CSS pixels wide (the screen is 9:16). */
const phone = (src, width, style = "") => `
  <div class="phone" style="width:${width}px;${style}">
    <img src="${src}" alt="">
  </div>`;

const STYLE = `
  html,body{margin:0;background:transparent}
  *{box-sizing:border-box}
  .phone{position:relative;flex:none;aspect-ratio:9/16;padding:0.9%;border-radius:7%/3.9%;
    background:linear-gradient(160deg,#3a3f46,#15171a 45%,#2a2e33);
    box-shadow:0 40px 90px rgba(0,0,0,0.55),0 0 0 1px rgba(255,255,255,0.08) inset;}
  .phone img{display:block;width:100%;height:100%;object-fit:cover;border-radius:6.2%/3.4%;background:#0b0b0d}
  .stage{display:flex;align-items:center;justify-content:center}
`;

// The banner: the mark and the name on the left, three phones on the right, over a dark green glow
const BANNER = { width: 1280, height: 540 };
const bannerHtml = ({ tagline, pills }) => `<!doctype html><meta charset="utf-8"><style>${STYLE}
  body{width:${BANNER.width}px;height:${BANNER.height}px;overflow:hidden;
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Helvetica Neue",Arial,"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif;color:#f5f7f6;
    background:
      radial-gradient(900px 520px at 88% 112%, rgba(3,167,103,0.42), transparent 70%),
      radial-gradient(640px 420px at 8% -12%, rgba(82,238,88,0.20), transparent 70%),
      linear-gradient(135deg,#0c1512 0%,#0a0d10 55%,#070809 100%);}
  .wrap{display:flex;height:100%;align-items:center;gap:8px;padding:0 0 0 64px}
  .copy{flex:none;width:520px}
  .title{display:flex;align-items:center;gap:20px}
  .title img{width:84px;height:84px;filter:drop-shadow(0 12px 28px rgba(3,167,103,0.45))}
  .title h1{margin:0;font-size:76px;letter-spacing:-2px;line-height:1;font-weight:800}
  .tagline{margin:26px 0 0;font-size:25px;line-height:1.45;color:#cdd6d2;font-weight:500}
  .pills{display:flex;flex-wrap:wrap;gap:10px;margin-top:30px}
  .pill{font-size:15px;font-weight:600;padding:7px 14px;border-radius:999px;color:#9ff0c2;
    background:rgba(3,167,103,0.14);border:1px solid rgba(94,227,126,0.32)}
  .shots{position:relative;flex:1;height:100%;display:flex;align-items:center;justify-content:center;gap:-40px}
  .shots .phone:nth-child(1){transform:translate(70px,-26px) rotate(-7deg);z-index:1}
  .shots .phone:nth-child(2){transform:translateY(16px);z-index:3}
  .shots .phone:nth-child(3){transform:translate(-70px,-26px) rotate(7deg);z-index:2}
</style>
<div class="wrap">
  <div class="copy">
    <div class="title"><img src="${logo}" alt=""><h1>NTV</h1></div>
    <p class="tagline">${tagline}</p>
    <div class="pills">${pills.map((p) => `<span class="pill">${p}</span>`).join("")}</div>
  </div>
  <div class="shots">${BANNER_SCREENS.map((name) => phone(screens[name], 236)).join("")}</div>
</div>`;
for (const banner of BANNERS) {
  render(banner.out, bannerHtml(banner), BANNER.width, BANNER.height, join(IMAGE_DIR, banner.out), SCALE);
  console.log(`docs/images/${banner.out} (${BANNER.width * SCALE}×${BANNER.height * SCALE})`);
}

// The showcase: one row of four phones on a transparent background, so it sits on either GitHub theme
const SHOWCASE = { width: 1100, height: 470 };
const showcaseHtml = `<!doctype html><meta charset="utf-8"><style>${STYLE}
  body{width:${SHOWCASE.width}px;height:${SHOWCASE.height}px;overflow:hidden}
  .stage{width:100%;height:100%;gap:26px}
</style>
<div class="stage">${SCREENS.map((name) => phone(screens[name], 232)).join("")}</div>`;
render("showcase", showcaseHtml, SHOWCASE.width, SHOWCASE.height, join(IMAGE_DIR, "showcase.png"), SCALE);
console.log(`docs/images/showcase.png (${SHOWCASE.width * SCALE}×${SHOWCASE.height * SCALE})`);
