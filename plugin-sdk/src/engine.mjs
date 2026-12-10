// Finding and running the engine (`ntv-plugin`, the `cli` feature of ext/ntv-native): runs plugins
// in the exact sandbox the app uses so `ntvp run`, `record`, and `test` check the real thing.
//
// Resolution order:
//   1. NTV_ENGINE: explicit path to an `ntv-plugin` binary
//   2. inside the NTV repository: incremental cargo build of `ext/ntv-native`
//   3. optional platform package `ntv-plugin-<platform>` installed alongside the SDK (pinned to
//      the SDK's version so the engine's manifest rules and API stay in sync with the SDK mirror)
import { execFile, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { accessSync, chmodSync, constants, existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { CliError, fail, sdkDir } from "./util.mjs";

const run = promisify(execFile);
const exe = process.platform === "win32" ? ".exe" : "";

/** Platforms with a published engine package (`<platform>-<arch>`). */
export const PLATFORMS = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "win32-x64"];

// npm's spam filter rejects unscoped names ending in `win32`, so Windows ships as `windows-x64`
// (while its package.json still declares `os: ["win32"]` for npm platform selection).
const PACKAGE_NAME = { "win32-x64": "windows-x64" };

/** The platform package name for a platform (`ntv-plugin-windows-x64` on Windows). */
export const packageName = (platform = `${process.platform}-${process.arch}`) =>
  `ntv-plugin-${PACKAGE_NAME[platform] ?? platform}`;

/** The binary's name inside a platform package. */
export const binaryName = `ntv-plugin${exe}`;

/** The repository's ext/ntv-native directory above `from`, or null. */
function nativeCrate(from) {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    const crate = path.join(dir, "ext", "ntv-native");
    if (existsSync(path.join(crate, "Cargo.toml"))) return crate;
    if (path.dirname(dir) === dir) return null;
  }
}

/** Builds the engine in the repository with cargo and returns its path. */
function buildInRepository(crate) {
  try {
    execFileSync("cargo", ["build", "-q", "--features", "cli", "--bin", "ntv-plugin"], {
      cwd: crate,
      stdio: ["ignore", "inherit", "inherit"],
    });
  } catch {
    fail(`Building the engine failed (cargo build --features cli --bin ntv-plugin in ${crate})`);
  }
  // Honour CARGO_TARGET_DIR when set; otherwise fall back to the crate's target/
  const target = process.env.CARGO_TARGET_DIR ?? path.join(crate, "target");
  return path.join(target, "debug", binaryName);
}

/**
 * Ensures the binary is executable. npm only chmods `bin` entries (the engine is deliberately not
 * on PATH), and CI artifact round-trips drop mode bits; Windows has no executable bit.
 */
function ensureExecutable(binary) {
  if (process.platform === "win32") return;
  try {
    accessSync(binary, constants.X_OK);
  } catch {
    try {
      chmodSync(binary, 0o755);
    } catch (e) {
      fail(`The engine ${binary} is not executable and cannot be made so (${e.code ?? e.message}): run chmod +x on it`);
    }
  }
}

/** The engine binary from the installed platform package, or null when unavailable. */
export function fromPackage(from = sdkDir) {
  const platform = `${process.platform}-${process.arch}`;
  if (!PLATFORMS.includes(platform)) return null;
  const require = createRequire(path.join(from, "package.json"));
  let dir;
  try {
    dir = path.dirname(require.resolve(`${packageName(platform)}/package.json`));
  } catch {
    return null;
  }
  const binary = path.join(dir, "bin", binaryName);
  if (!existsSync(binary)) return null;
  ensureExecutable(binary);
  return binary;
}

/** Guidance when no engine source succeeded. */
function missing() {
  const platform = `${process.platform}-${process.arch}`;
  if (!PLATFORMS.includes(platform)) {
    return (
      `There is no prebuilt engine for ${platform} (there are: ${PLATFORMS.join(", ")}). ` +
      "Build ntv-plugin from the NTV repository (cargo build --features cli --bin ntv-plugin) and set NTV_ENGINE to it."
    );
  }
  return (
    `The engine package ${packageName()} is not installed. It installs automatically with the SDK; ` +
    "if it was skipped (an offline or --no-optional install), reinstall, or set NTV_ENGINE to an ntv-plugin binary."
  );
}

let resolved;

/** The engine binary's path: NTV_ENGINE, else built in the repository, else the platform package. */
export function engine() {
  if (resolved) return resolved;
  const given = process.env.NTV_ENGINE;
  if (given) {
    // Resolve to an absolute path so a bare name is not looked up on PATH
    const binary = path.resolve(given);
    if (!existsSync(binary)) fail(`NTV_ENGINE names ${given}, which does not exist`);
    return (resolved = binary);
  }
  const crate = nativeCrate(process.cwd()) ?? nativeCrate(sdkDir);
  if (crate) return (resolved = buildInRepository(crate));
  const packaged = fromPackage();
  if (!packaged) fail(missing());
  return (resolved = packaged);
}

/** Builds CLI arguments for `ntv-plugin`, JSON-encoding call args so `"1988"` stays a string. */
function buildArgv(file, name, args = [], options = {}) {
  const argv = [file, name, ...args.map((a) => JSON.stringify(a) ?? "null")];
  for (const [k, v] of Object.entries(options.config ?? {})) argv.push("--config", `${k}=${v}`);
  for (const set of options.fixtures ?? []) argv.push("--fixtures", set);
  for (const [url, f] of Object.entries(options.fixture ?? {})) argv.push("--fixture", `${url}=${f}`);
  for (const flag of ["offline", "raw"]) if (options[flag]) argv.push(`--${flag}`);
  for (const opt of ["record", "storage", "language"]) if (options[opt]) argv.push(`--${opt}`, options[opt]);
  return argv;
}

/** Converts an engine non-zero exit into `{ ok: false, error, log }` for plugin errors (exit 1), or throws. */
function handleError(e, name) {
  const stderr = String(e.stderr ?? "");
  const reason = stderr.split(/\r?\n/).reverse().find((l) => l.startsWith("error: "));
  if ((e.status ?? e.exitCode ?? e.code) === 1 && reason) {
    return { ok: false, error: reason.slice("error: ".length), log: stderr };
  }
  throw new CliError(`The engine failed to run ${name}: ${stderr.trim() || e.message}`);
}

/**
 * Runs one call of a plugin file in the engine asynchronously.
 * @returns {Promise<{ ok: true, value: any, log: string } | { ok: false, error: string, log: string }>}
 */
export async function call(file, name, args = [], options = {}) {
  try {
    const { stdout, stderr } = await run(engine(), buildArgv(file, name, args, options), {
      maxBuffer: 256 * 1024 * 1024,
      encoding: "utf8",
    });
    return { ok: true, value: JSON.parse(stdout), log: stderr };
  } catch (e) {
    return handleError(e, name);
  }
}
