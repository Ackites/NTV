// What the published packages carry. Their contents are what an installed user gets, and none of it
// is exercised by running the SDK from this repository, so it is checked here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { platformPackage } from "../tools/platform-package.mjs";
import { sdkDir, tempDir } from "../src/util.mjs";

const repoLicense = path.join(sdkDir, "..", "LICENSE");

test("the SDK's license is the repository's, word for word", { skip: existsSync(repoLicense) ? false : "outside the repository" }, () => {
  // npm packs only plugin-sdk/, so the license is copied in rather than referenced; a copy that
  // drifted from the repository's would misstate the terms
  assert.equal(readFileSync(path.join(sdkDir, "LICENSE"), "utf8"), readFileSync(repoLicense, "utf8"));
});

test("a platform package carries the license with its binary", () => {
  const dir = tempDir("ntvp-license");
  const made = platformPackage("linux-x64", path.join(sdkDir, "bin", "ntvp.mjs"), dir);
  assert.ok(existsSync(path.join(made.dir, "LICENSE")));
  const manifest = JSON.parse(readFileSync(path.join(made.dir, "package.json"), "utf8"));
  assert.ok(manifest.files.includes("LICENSE"));
  assert.equal(manifest.license, "Apache-2.0");
});

test("the Quark example depends on the SDK's current version", () => {
  // The example is committed, not scaffolded, so nothing fills its version in: it has to be raised
  // with the SDK's, or it would ask for an SDK whose engine is a different one
  const sdk = JSON.parse(readFileSync(path.join(sdkDir, "package.json"), "utf8"));
  const example = JSON.parse(readFileSync(path.join(sdkDir, "examples", "quark", "package.json"), "utf8"));
  assert.equal(example.devDependencies["ntv-plugin-sdk"], `^${sdk.version}`);
});

test("the published SDK ships every file it imports, and its license", () => {
  // `npm pack --dry-run --json` lists exactly what would be published. On Windows npm is npm.cmd,
  // which only a shell starts: one fixed command line, no arguments to concatenate
  const listed = execSync("npm pack --dry-run --json", {
    cwd: sdkDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const files = new Set(JSON.parse(listed)[0].files.map((f) => f.path));
  assert.ok(files.has("LICENSE"), "LICENSE");
  for (const f of [...files].filter((f) => f.endsWith(".mjs"))) {
    const source = readFileSync(path.join(sdkDir, f), "utf8");
    for (const m of source.matchAll(/(?:from|import\()\s*["'](\.[^"']+)["']/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1]));
      assert.ok(files.has(target), `${f} imports ${m[1]}, which is not published`);
    }
  }
  const manifest = JSON.parse(readFileSync(path.join(sdkDir, "package.json"), "utf8"));
  for (const target of Object.values(manifest.exports)) assert.ok(files.has(target.replace(/^\.\//, "")), target);
  for (const target of Object.values(manifest.bin)) assert.ok(files.has(target.replace(/^\.\//, "")), target);
});

test("a temporary build is swept when the process ends", () => {
  // `ntvp run` and the harness build into a temporary directory on every call. Left behind they
  // pile up: a few hundred after a day of test runs, which is what this guards against. The probe
  // is a file run without a shell, so no quoting differs between platforms.
  const dir = tempDir("ntvp-sweep");
  const probe = path.join(dir, "probe.mjs");
  writeFileSync(
    probe,
    [
      `import { tempDir, dropTempDir } from ${JSON.stringify(pathToFileURL(path.join(sdkDir, "src", "util.mjs")).href)};`,
      'const kept = tempDir("ntvp-selftest-kept");',
      'const dropped = tempDir("ntvp-selftest-dropped");',
      "dropTempDir(dropped);",
      "console.log(JSON.stringify({ kept, dropped }));",
    ].join("\n"),
  );
  const out = execFileSync(process.execPath, [probe], { encoding: "utf8" });
  const { kept, dropped } = JSON.parse(out.trim());
  // Dropped at once, and the one still in use went when the process exited
  assert.equal(existsSync(dropped), false, dropped);
  assert.equal(existsSync(kept), false, `${kept} outlived the process`);
  rmSync(dir, { recursive: true, force: true });
});
