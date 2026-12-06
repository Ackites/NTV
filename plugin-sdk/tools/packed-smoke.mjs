// The SDK as a user gets it: packed into tarballs, installed into a project outside this
// repository with no Rust and no NTV_ENGINE, then `ntvp new`, `check` and `test` run in it.
//
// The tests in test/ run the SDK from its own directory, where npm does not hoist its dependencies
// and the engine is a cargo build; an installed SDK differs on both counts. This catches what only
// shows there: a path into the SDK's own node_modules/ (npm hoists them out of it), a file left out
// of the package's `files`, an engine package that does not resolve.
//
//   node tools/packed-smoke.mjs [<engine binary>]
//
// The engine binary is packed into this platform's engine package; by default the repository's
// cargo build. Needs the registry for esbuild and TypeScript.
import { execFileSync, execSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addEngineDependencies, platformPackage } from "./platform-package.mjs";

const sdk = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const windows = process.platform === "win32";
/**
 * Runs npm. On Windows it is npm.cmd, which only a shell can start: the shell gets one command line
 * whose arguments are quoted here (they hold paths in the temporary directory), not an argument list
 * for Node to concatenate.
 */
const npm = (args, cwd) => {
  const options = { cwd, encoding: "utf8", stdio: "pipe" };
  if (!windows) return execFileSync("npm", args, options);
  const line = ["npm", ...args.map((a) => (/^[w.@:/\-]+$/.test(a) ? a : `"${a.replaceAll('"', '\\"')}"`))].join(" ");
  return execSync(line, options);
};

/** The engine to pack: the one given, else the repository's cargo build. */
async function engineBinary() {
  if (process.argv[2]) return path.resolve(process.argv[2]);
  const { engine } = await import("../src/engine.mjs");
  return engine();
}

const work = mkdtempSync(path.join(os.tmpdir(), "ntvp-packed-"));
const step = (m) => console.log(`› ${m}`);

step("pack the SDK as it is published, and this platform's engine package");
// From a copy with the engine packages added as optionalDependencies, exactly as the release does
const staged = path.join(work, "sdk");
cpSync(sdk, staged, { recursive: true, filter: (src) => !/[\\/](node_modules|\.git)$/.test(src) });
addEngineDependencies(path.join(staged, "package.json"));
const sdkTarball = path.join(work, npm(["pack", "--silent", "--pack-destination", work], staged).trim().split("\n").at(-1));
const platform = `${process.platform}-${process.arch}`;
const { dir: enginePackage } = platformPackage(platform, await engineBinary(), path.join(work, "packages"));
const engineTarball = path.join(
  work,
  npm(["pack", "--silent", "--pack-destination", work], enginePackage).trim().split("\n").at(-1),
);

step("install them into a project outside the repository");
const user = path.join(work, "user");
mkdirSync(user);
writeFileSync(path.join(user, "package.json"), JSON.stringify({ name: "user", private: true, type: "module" }));
npm(["install", "--no-audit", "--no-fund", engineTarball, sdkTarball], user);

// No engine but the packaged one: no NTV_ENGINE, and a working directory outside the repository
const env = { ...process.env, NO_COLOR: "1" };
delete env.NTV_ENGINE;
delete env.NODE_TEST_CONTEXT;
delete env.NODE_TEST_WORKER_ID;
const ntvp = (args, cwd) =>
  execFileSync(process.execPath, [path.join(user, "node_modules", "ntv-plugin-sdk", "bin", "ntvp.mjs"), ...args], {
    cwd,
    env,
    encoding: "utf8",
    stdio: "pipe",
  });

step("ntvp new");
ntvp(["new", "demo"], user);
const demo = path.join(user, "demo");
// Point the project at the tarballs, as it points at the registry once published
const manifest = JSON.parse(readFileSync(path.join(demo, "package.json"), "utf8"));
manifest.devDependencies = { "ntv-plugin-sdk": `file:${sdkTarball}`, [`ntv-plugin-${platform}`]: `file:${engineTarball}` };
writeFileSync(path.join(demo, "package.json"), JSON.stringify(manifest, null, 2));
npm(["install", "--no-audit", "--no-fund"], demo);

step("ntvp check");
const checked = ntvp(["check"], demo);
if (/^✗ /m.test(checked)) throw new Error(`check failed:\n${checked}`);

step("ntvp test");
const tested = ntvp(["test", "--no-check"], demo);
if (!/pass [1-9]/.test(tested) || /fail [1-9]/.test(tested)) throw new Error(`test failed:\n${tested}`);

// Kept only when something above threw (the error shows its path for inspection); the happy path
// leaves nothing behind, like every other temporary build
rmSync(work, { recursive: true, force: true });
console.log("✓ the packed SDK works outside the repository");
