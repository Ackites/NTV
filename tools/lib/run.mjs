// Cross-platform process execution and CLI helpers for build scripts (Node 22+ built-ins only).
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const windows = process.platform === "win32";
export const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const isMain = (url) => Boolean(process.argv[1]) && realpathSync(fileURLToPath(url)) === realpathSync(path.resolve(process.argv[1]));
export const exe = (name) => (windows ? `${name}.exe` : name);

/** Runs `command` inheriting stdio; throws if it cannot start or exits non-zero. */
export function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) throw new Error(`${path.basename(command)}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${path.basename(command)} ${args[0] ?? ""} exited with ${result.status ?? result.signal}`);
  }
  return result;
}

/** Runs `command` and returns trimmed stdout. */
export function output(command, args, options = {}) {
  return run(command, args, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", ...options }).stdout.trim();
}

/** Locates an executable `name` on PATH (honoring PATHEXT on Windows), or null. */
export function which(name) {
  const exts = windows && !path.extname(name) ? (process.env.PATHEXT ?? ".EXE").toLowerCase().split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const file = path.join(dir.replace(/^"(.*)"$/, "$1"), name + ext);
      if (existsSync(file)) return file;
    }
  }
  return null;
}

/** Numeric comparator for version strings (`35.0.0`, `36.0.0-rc1`, `27.1.12297006`). */
export function byVersion(a, b) {
  const parts = (v) => v.split(/[^\d]+/).filter(Boolean).map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Runs a script entrypoint, printing errors on one line and exiting with 1 on failure. */
export async function main(fn) {
  try {
    await fn();
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
