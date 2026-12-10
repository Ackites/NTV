// Smoke test of the published SDK: packs tarballs, installs them outside the repository with no
// Rust and no NTV_ENGINE, then exercises `ntvp new`, `check`, and `test`.
//
//   node tools/packed-smoke.mjs [<engine binary>]
import { execFileSync, execSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addEngineDependencies, platformPackage } from "./platform-package.mjs";

const sdk = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const windows = process.platform === "win32";

/** Runs npm (quoting arguments for Windows cmd.exe where npm is npm.cmd). */
const npm = (args, cwd) => {
  const options = { cwd, encoding: "utf8", stdio: "pipe" };
  if (!windows) return execFileSync("npm", args, options);
  const line = ["npm", ...args.map((a) => (/^[\w.@:/\-]+$/.test(a) ? a : `"${a.replaceAll('"', '\\"')}"`))].join(" ");
  return execSync(line, options);
};

async function engineBinary() {
  if (process.argv[2]) return path.resolve(process.argv[2]);
  const { engine } = await import("../src/engine.mjs");
  return engine();
}

const work = mkdtempSync(path.join(os.tmpdir(), "ntvp-packed-"));
const step = (m) => console.log(`› ${m}`);
const pack = (dir) => path.join(work, npm(["pack", "--silent", "--pack-destination", work], dir).trim().split("\n").at(-1));

step("pack the SDK as it is published, and this platform's engine package");
const staged = path.join(work, "sdk");
cpSync(sdk, staged, { recursive: true, filter: (src) => !/[\\/](node_modules|\.git)$/.test(src) });
addEngineDependencies(path.join(staged, "package.json"));
const sdkTarball = pack(staged);
const platform = `${process.platform}-${process.arch}`;
const { dir: enginePackage, name: engineName } = platformPackage(platform, await engineBinary(), path.join(work, "packages"));
const engineTarball = pack(enginePackage);

step("install them into a project outside the repository");
const user = path.join(work, "user");
mkdirSync(user);
writeFileSync(path.join(user, "package.json"), JSON.stringify({ name: "user", private: true, type: "module" }));
npm(["install", "--no-audit", "--no-fund", engineTarball, sdkTarball], user);

// Force resolution of the packaged engine only
const env = { ...process.env, NO_COLOR: "1" };
for (const k of ["NTV_ENGINE", "NODE_TEST_CONTEXT", "NODE_TEST_WORKER_ID"]) delete env[k];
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
const manifest = JSON.parse(readFileSync(path.join(demo, "package.json"), "utf8"));
manifest.devDependencies = { "ntv-plugin-sdk": `file:${sdkTarball}`, [engineName]: `file:${engineTarball}` };
writeFileSync(path.join(demo, "package.json"), JSON.stringify(manifest, null, 2));
npm(["install", "--no-audit", "--no-fund"], demo);

step("ntvp check");
const checked = ntvp(["check"], demo);
if (/^✗ /m.test(checked)) throw new Error(`check failed:\n${checked}`);

step("ntvp test");
const tested = ntvp(["test", "--no-check"], demo);
if (!/pass [1-9]/.test(tested) || /fail [1-9]/.test(tested)) throw new Error(`test failed:\n${tested}`);

rmSync(work, { recursive: true, force: true });
console.log("✓ the packed SDK works outside the repository");
