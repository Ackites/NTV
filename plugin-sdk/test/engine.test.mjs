// The engine comes from NTV_ENGINE, a cargo build in the repository, or the platform package
// ntv-plugin-<platform> installed as an optional dependency.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, chmodSync, constants, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PLATFORMS, binaryName, engine, fromPackage, packageName } from "../src/engine.mjs";
import { TARGETS, addEngineDependencies, engineDependencies, platformPackage } from "../tools/platform-package.mjs";
import { sdkDir } from "../src/util.mjs";

const manifest = JSON.parse(readFileSync(path.join(sdkDir, "package.json"), "utf8"));

test("the platform package is named after the platform", () => {
  assert.equal(packageName("linux-x64"), "ntv-plugin-linux-x64");
  assert.equal(packageName("win32-x64"), "ntv-plugin-win32-x64");
  assert.equal(packageName(), `ntv-plugin-${process.platform}-${process.arch}`);
  assert.equal(binaryName, process.platform === "win32" ? "ntv-plugin.exe" : "ntv-plugin");
});

test("every platform becomes an optional dependency on the SDK's own version", () => {
  // The engine carries the manifest rules and plugin API the SDK mirrors, so their versions must not
  // drift: the release pins the engine packages to the SDK's version (docs/plugins/sdk.md). They are
  // added at publish time, not committed, so `npm ci` is not asked for packages not published yet.
  assert.equal(manifest.optionalDependencies, undefined, "not committed");
  const added = engineDependencies(manifest.version);
  assert.deepEqual(Object.keys(added).sort(), PLATFORMS.map(packageName).sort());
  for (const [name, version] of Object.entries(added)) {
    assert.equal(version, manifest.version, `${name} is pinned to the SDK's version`);
  }
});

test("--dependencies writes them into a package.json", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ntvp-deps-"));
  const file = path.join(dir, "package.json");
  writeFileSync(file, JSON.stringify({ name: "x", version: "2.3.4" }));
  const added = addEngineDependencies(file);
  assert.equal(added["ntv-plugin-linux-x64"], "2.3.4");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).optionalDependencies, added);
});

test("the platforms of the SDK and of the package maker agree", () => {
  assert.deepEqual(Object.keys(TARGETS).sort(), [...PLATFORMS].sort());
  for (const [platform, target] of Object.entries(TARGETS)) {
    // The npm os/cpu pair is the platform name split in two, which is how Node names them
    assert.equal(`${target.os}-${target.cpu}`, platform);
  }
});

test("an installed platform package is found and runs", () => {
  // A package made the way the release makes them, from the engine this repository builds, placed
  // where npm installs an optional dependency: the SDK resolves it and the binary in it runs
  const root = mkdtempSync(path.join(os.tmpdir(), "ntvp-platform-"));
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "probe", version: "1.0.0" }));
  const { dir, name, version } = platformPackage(
    `${process.platform}-${process.arch}`,
    engine(),
    path.join(root, "node_modules"),
  );
  assert.equal(name, packageName());
  assert.equal(version, manifest.version);
  const made = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  assert.deepEqual([made.os, made.cpu], [[process.platform], [process.arch]]);

  const binary = fromPackage(root);
  assert.equal(binary, path.join(dir, "bin", binaryName));
  const probe = path.join(root, "probe.js");
  writeFileSync(
    probe,
    "// ==NTVPlugin==\n// @id probe\n// @name Probe\n// @version 1\n// @api 2\n// @provides theme\n// ==/NTVPlugin==\nexport const theme = { get() { return {}; } };\n",
  );
  const out = JSON.parse(execFileSync(binary, [probe, "manifest"], { encoding: "utf8" }));
  assert.equal(out.id, "probe");
});

test(
  "a binary that lost its executable bit is made runnable again",
  { skip: process.platform === "win32" ? "Windows has no executable bit" : false },
  () => {
    // What a CI artifact round trip does: the mode bits are gone, and npm does not force them
    // either (the engine is deliberately not a package `bin`). Resolving it must repair that.
    const root = mkdtempSync(path.join(os.tmpdir(), "ntvp-mode-"));
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "probe", version: "1.0.0" }));
    const { dir } = platformPackage(`${process.platform}-${process.arch}`, engine(), path.join(root, "node_modules"));
    const binary = path.join(dir, "bin", binaryName);
    chmodSync(binary, 0o644);
    assert.throws(() => accessSync(binary, constants.X_OK), "not executable to begin with");
    assert.equal(fromPackage(root), binary);
    accessSync(binary, constants.X_OK); // throws if it was not repaired
  },
);

test("a platform package that is not there is null, not a crash", () => {
  // An empty directory has no node_modules: the caller then falls back or explains what is missing
  const empty = mkdtempSync(path.join(os.tmpdir(), "ntvp-empty-"));
  writeFileSync(path.join(empty, "package.json"), "{}");
  assert.equal(fromPackage(empty), null);
  // From the SDK itself it is either not installed yet or a binary that exists, never a dangling path
  const installed = fromPackage();
  assert.ok(installed === null || installed.endsWith(binaryName), String(installed));
});

test("a call's arguments reach the plugin as the values given, strings included", async () => {
  // The engine reads an argument that parses as JSON as that JSON, for the command line's sake; the
  // SDK's own calls must not be read that way, or a search for "1988" reaches a --raw call as a number
  const { call } = await import("../src/engine.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "ntvp-args-"));
  const file = path.join(dir, "args.js");
  writeFileSync(
    file,
    [
      "// ==NTVPlugin==",
      "// @id args",
      "// @name Args",
      "// @version 1",
      "// @api 2",
      "// @provides catalog",
      "// ==/NTVPlugin==",
      "export const catalog = {",
      "  async search(keyword, page) {",
      "    return { items: [{ id: 'x', title: JSON.stringify([keyword, typeof keyword, page, typeof page]) }] };",
      "  },",
      "};",
    ].join("\n"),
  );
  for (const keyword of ["1988", "true", "null", "[1]", "{}", "plain", "", "with \"quotes\" and \ slash"]) {
    const result = await call(file, "catalog.search", [keyword, 2], { raw: true, offline: true });
    assert.ok(result.ok, result.error);
    assert.deepEqual(JSON.parse(result.value.items[0].title), [keyword, "string", 2, "number"], keyword);
  }
});
