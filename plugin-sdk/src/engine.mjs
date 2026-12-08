// Finding and running the engine: the host's command line plugin runner (`ntv-plugin`, the
// `cli` feature of ext/ntv-native). It runs a plugin in the very sandbox the app uses and returns
// what the host normalized, so `ntvp run`, `record` and `test` check the real thing, not a mock.
//
// Where the engine comes from, in order:
//   1. NTV_ENGINE: the path of an ntv-plugin binary;
//   2. inside the NTV repository: built with cargo (incremental, so a no-op when nothing changed);
//   3. the platform package ntv-plugin-<platform> of the SDK's version, installed as an optional
//      dependency (the one for the running platform installs, the rest are skipped), the way esbuild
//      and biome ship their binaries. The package of the SDK's own version carries the engine whose
//      manifest rules and API the SDK mirrors, so the two never drift apart.
import { execFile, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { accessSync, chmodSync, constants, existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { CliError, fail, sdkDir } from "./util.mjs";

const run = promisify(execFile);
const exe = process.platform === "win32" ? ".exe" : "";

/** The platforms a platform package is published for (`<platform>-<arch>`, as Node names them). */
export const PLATFORMS = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "win32-x64"];

/**
 * The platform suffixes whose package name is not the platform name: npm's spam filter rejects a new unscoped name
 * ending in `win32` (`403 Package name triggered spam detection`, which it does not do for the other four), so the
 * Windows engine ships as `ntv-plugin-windows-x64`. Only the name differs: its manifest still declares `os: win32`,
 * which is what npm installs by, and code asks for it through [`packageName`].
 */
const PACKAGE_NAME = { "win32-x64": "windows-x64" };

/** The platform package name for a platform: `ntv-plugin-linux-x64` (`ntv-plugin-windows-x64` for Windows). */
export function packageName(platform = `${process.platform}-${process.arch}`) {
  return `ntv-plugin-${PACKAGE_NAME[platform] ?? platform}`;
}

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
  // Cargo honours CARGO_TARGET_DIR; otherwise the crate's own target/
  const target = process.env.CARGO_TARGET_DIR ?? path.join(crate, "target");
  return path.join(target, "debug", binaryName);
}

/**
 * The engine from the installed platform package, or null when it is not installed (another
 * platform, or the optional dependencies were skipped). Resolved the way Node resolves the SDK's
 * own dependencies, from `from` (the SDK's directory).
 */
export function fromPackage(from = sdkDir) {
  const platform = `${process.platform}-${process.arch}`;
  if (!PLATFORMS.includes(platform)) return null;
  const name = packageName(platform);
  const require = createRequire(path.join(from, "package.json"));
  let dir;
  try {
    // The package.json is always resolvable; the binary sits beside it
    dir = path.dirname(require.resolve(`${name}/package.json`));
  } catch {
    return null;
  }
  const binary = path.join(dir, "bin", binaryName);
  if (!existsSync(binary)) return null;
  ensureExecutable(binary);
  return binary;
}

/**
 * Makes sure the binary may be run. npm only marks a package's `bin` entries executable when it
 * packs, and the engine is deliberately not one (it is not meant to be on the PATH); and a CI
 * artifact round trip drops the mode bits besides. So the mode is checked here and set when it is
 * missing, as esbuild does for its own binary. Windows has no such bit.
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

/** How to get the engine when neither NTV_ENGINE nor the repository nor a platform package has it. */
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
    // Absolute, so a bare name is not looked up on the PATH instead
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

/**
 * Runs one call of a plugin file in the engine.
 *
 * The arguments are JavaScript values and reach the plugin as exactly those values: each is passed
 * to the engine as JSON. (The engine reads an argument that parses as JSON as that JSON, and any
 * other as a string, for the command line's sake; so a bare `"1988"` would arrive as a number and
 * `"true"` as a boolean, which a `--raw` call hands to the plugin as is.)
 * @param {string} file the built plugin file
 * @param {string} call such as "catalog.list", "source.search", "manifest"
 * @param {unknown[]} [args] the call's arguments (JSON values)
 * @param {{ config?: Record<string, string | boolean>, fixtures?: string[], fixture?: Record<string, string>,
 *   offline?: boolean, record?: string, storage?: string, raw?: boolean, language?: string }} [options]
 * @returns {Promise<{ ok: true, value: any, log: string } | { ok: false, error: string, log: string }>}
 */
export async function call(file, call, args = [], options = {}) {
  const argv = [file, call, ...args.map((a) => JSON.stringify(a) ?? "null")];
  for (const [name, value] of Object.entries(options.config ?? {})) argv.push("--config", `${name}=${value}`);
  for (const set of options.fixtures ?? []) argv.push("--fixtures", set);
  for (const [url, f] of Object.entries(options.fixture ?? {})) argv.push("--fixture", `${url}=${f}`);
  if (options.offline) argv.push("--offline");
  if (options.record) argv.push("--record", options.record);
  if (options.storage) argv.push("--storage", options.storage);
  if (options.raw) argv.push("--raw");
  if (options.language) argv.push("--language", options.language);
  const bin = engine();
  try {
    const { stdout, stderr } = await run(bin, argv, { maxBuffer: 256 * 1024 * 1024, encoding: "utf8" });
    return { ok: true, value: JSON.parse(stdout), log: stderr };
  } catch (e) {
    // Exit code 1 is a plugin error: the last "error: ..." line of stderr is the reason the app shows
    const stderr = String(e.stderr ?? "");
    const reason = stderr
      .split(/\r?\n/)
      .reverse()
      .find((l) => l.startsWith("error: "));
    if (e.code === 1 && reason) return { ok: false, error: reason.slice("error: ".length), log: stderr };
    throw new CliError(`The engine failed to run ${call}: ${stderr.trim() || e.message}`);
  }
}
