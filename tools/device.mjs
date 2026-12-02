// adb helpers for checking the app on an emulator or a phone (docs/testing.md). adb picks the device as usual: the only one connected,
// else ANDROID_SERIAL or --serial. Screenshots go to .nsh/shots/.
//
// Usage: node tools/device.mjs [--serial <device>] <command> [argument]
//   shot <name>     screenshot to .nsh/shots/<name>.png
//   labels          the texts and screen reader labels on screen, with their centers (uiautomator)
//   tap <label>     taps the element whose text or screen reader label is <label>
//   restart         force-stops the app and launches it again
//   crashes         the app's lines in the crash log
//   rotation        the display's rotation (0 to 3)
// Anything else goes to adb directly: `adb shell ...` works as well.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { adb } from "./lib/java.mjs";
import { main, repo } from "./lib/run.mjs";

const { values, positionals } = parseArgs({ options: { serial: { type: "string" } }, allowPositionals: true });
const app = JSON.parse(readFileSync(path.join(repo, "nsh.json"), "utf8")).id;

/** Runs adb on the device and returns its standard output (a Buffer when `binary`). */
function A(args, { binary = false } = {}) {
  const result = spawnSync(adb(), [...(values.serial ? ["-s", values.serial] : []), ...args], {
    encoding: binary ? "buffer" : "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`adb ${args.join(" ")} exited with ${result.status}`);
  return result.stdout;
}

/** The on-screen elements with a text or a screen reader label: `{ label, x, y }` at their centers. */
function elements() {
  const xml = A(["exec-out", "uiautomator", "dump", "/dev/tty"]);
  const entity = (s) =>
    s.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (_, e) =>
      ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[e] ?? String.fromCodePoint(Number(e.startsWith("#x") ? `0x${e.slice(2)}` : e.slice(1))),
    );
  const found = [];
  for (const [node] of xml.matchAll(/<node [^>]*>/g)) {
    const attr = (name) => entity(node.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1] ?? "");
    const bounds = attr("bounds").match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    const label = attr("content-desc") || attr("text");
    if (!label || !bounds) continue;
    const [x1, y1, x2, y2] = bounds.slice(1).map(Number);
    found.push({ label, x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) });
  }
  return found;
}

main(() => {
  const [command, argument] = positionals;
  switch (command) {
    case "shot": {
      const dir = path.join(repo, ".nsh", "shots");
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${argument ?? "screen"}.png`);
      writeFileSync(file, A(["exec-out", "screencap", "-p"], { binary: true }));
      console.log(`saved ${path.relative(repo, file)}`);
      return;
    }
    case "labels":
      for (const e of elements()) console.log(`${String(e.x).padStart(5)} ${String(e.y).padStart(5)}  ${e.label}`);
      return;
    case "tap": {
      const hit = elements().find((e) => e.label === argument);
      if (!hit) throw new Error(`nothing labelled "${argument}" on screen`);
      A(["shell", "input", "tap", String(hit.x), String(hit.y)]);
      console.log(`tapped ${argument}`);
      return;
    }
    case "restart":
      A(["shell", "am", "force-stop", app]);
      A(["shell", "monkey", "-p", app, "-c", "android.intent.category.LAUNCHER", "1"]);
      return;
    case "crashes":
      for (const line of A(["logcat", "-d", "-b", "crash"]).split(/\r?\n/).filter((l) => l.includes(app)).slice(-20)) console.log(line);
      return;
    case "rotation":
      console.log(A(["shell", "dumpsys", "window", "displays"]).match(/mRotation=(?:ROTATION_)?(\d)/)?.[1] ?? "unknown");
      return;
    default:
      throw new Error("usage: node tools/device.mjs [--serial <device>] shot <name> | labels | tap <label> | restart | crashes | rotation");
  }
});
