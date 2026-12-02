// Running the external tools the build scripts need, the same way on Windows, macOS and Linux.
// The scripts only use Node's built-in modules (Node 22 or newer), so nothing has to be installed with npm.
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Whether this host is Windows, where executables end in `.exe`. */
export const windows = process.platform === "win32";

/** The repository root. */
export const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Whether the module at `url` is the script Node was started with, so a module can be both imported and run. */
export const isMain = (url) => Boolean(process.argv[1]) && realpathSync(fileURLToPath(url)) === realpathSync(path.resolve(process.argv[1]));

/** The file name of an executable on this host: `name.exe` on Windows. */
export const exe = (name) => (windows ? `${name}.exe` : name);

/**
 * Runs `command` with `args` and the console inherited; throws when it cannot start or exits non-zero.
 * Batch files are never run (Node refuses them without a shell): the Android tools that ship as `.bat` are run from their jars instead.
 */
export function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) throw new Error(`${path.basename(command)}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${path.basename(command)} ${args[0] ?? ""} exited with ${result.status ?? result.signal}`);
  }
  return result;
}

/** Runs `command` and returns its standard output, trimmed; throws like {@link run}. */
export function output(command, args, options = {}) {
  return run(command, args, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", ...options }).stdout.trim();
}

/** The full path of the executable `name` found on the PATH (trying PATHEXT's extensions on Windows), or null. */
export function which(name) {
  const extensions = windows && !path.extname(name) ? (process.env.PATHEXT ?? ".EXE").toLowerCase().split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const file = path.join(dir.replace(/^"(.*)"$/, "$1"), name + ext);
      if (existsSync(file)) return file;
    }
  }
  return null;
}

/** Sorts version directory names (`35.0.0`, `36.0.0-rc1`, `27.1.12297006`) by their numbers, oldest first. */
export function byVersion(a, b) {
  const parts = (v) => v.split(/[^\d]+/).filter(Boolean).map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Runs a script's `main`, printing a failure as one line (no stack trace) and exiting with 1. */
export async function main(fn) {
  try {
    await fn();
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
