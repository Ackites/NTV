// Renders HTML to PNG with a Chromium based browser in headless mode, for the scripts that draw artwork
// (tools/gen-icon.mjs: the app icon; tools/gen-promo.mjs: the documentation images). No npm dependency:
// Edge or Chrome in their usual places on Windows and macOS or on the PATH (Linux); NTV_BROWSER names another one.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { which } from "./run.mjs";

/** The browser: NTV_BROWSER first, then Edge and Chrome where Windows and macOS install them, then the usual names on the PATH. */
function findBrowser() {
  const windowsDirs = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  const candidates = [
    process.env.NTV_BROWSER,
    ...windowsDirs.flatMap((dir) => [join(dir, "Microsoft/Edge/Application/msedge.exe"), join(dir, "Google/Chrome/Application/chrome.exe")]),
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ].filter((p) => p && existsSync(p));
  const found = candidates[0] ?? ["microsoft-edge", "google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].map(which).find(Boolean);
  if (!found) throw new Error("no Chromium based browser found: set NTV_BROWSER to one");
  return found;
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Waits for `path` to appear and stop growing, since Edge on Windows returns at once and its child writes the screenshot later. */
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

/**
 * A renderer writing its pages and browser profile under `workDir` (a separate profile, so a running browser does not take the task
 * over and exit at once). The returned function renders `html` into `out`, the window being a `width`×`height` canvas with a
 * transparent background, at `scale` device pixels per CSS pixel.
 */
export function createRenderer(workDir) {
  const browser = findBrowser();
  mkdirSync(workDir, { recursive: true });
  return function render(name, html, width, height, out, scale = 1) {
    const page = join(workDir, `${name}.html`);
    writeFileSync(page, html);
    rmSync(out, { force: true });
    const result = spawnSync(
      browser,
      [
        "--headless=new",
        `--user-data-dir=${join(workDir, "profile")}`,
        "--no-first-run",
        "--disable-gpu",
        "--hide-scrollbars",
        `--force-device-scale-factor=${scale}`,
        "--default-background-color=00000000",
        `--window-size=${width},${height}`,
        `--screenshot=${out}`,
        pathToFileURL(page).href,
      ],
      { stdio: "pipe", timeout: 120_000 },
    );
    if (result.status !== 0 || !waitForFile(out, 60_000)) {
      throw new Error(`rendering ${name} failed (exit ${result.status}): ${result.stderr?.toString() || result.error || ""}`);
    }
  };
}
