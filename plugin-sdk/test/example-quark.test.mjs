// The Quark example is a project like a user's: this runs `ntvp check`, `ntvp test` and
// `ntvp build` in it, the way its README says to, so the example cannot rot.
//
// It runs on a copy in a temporary directory, with the SDK linked in as node_modules/ntv-plugin-sdk
// (what its `ntv-plugin-sdk` dev dependency installs): the repository is left untouched — a link
// inside examples/ would point back at an ancestor of itself and send any tool walking the tree in
// circles. Needs the engine; skipped without it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { engine } from "../src/engine.mjs";
import { sdkDir } from "../src/util.mjs";

let available = true;
try {
  engine();
} catch {
  available = false;
}
const skip = available ? false : "engine not available";

const ntvp = path.join(sdkDir, "bin", "ntvp.mjs");

/** A copy of the example with the SDK linked in, as installing its dependency would. */
function copy() {
  const dir = path.join(mkdtempSync(path.join(os.tmpdir(), "ntvp-quark-")), "quark");
  cpSync(path.join(sdkDir, "examples", "quark"), dir, {
    recursive: true,
    filter: (src) => !/[\\/](node_modules|dist)$/.test(src),
  });
  mkdirSync(path.join(dir, "node_modules"));
  // A junction on Windows needs no privilege, unlike a directory symlink
  symlinkSync(sdkDir, path.join(dir, "node_modules", "ntv-plugin-sdk"), "junction");
  return dir;
}

/**
 * The environment for a spawned ntvp, without this test runner's markers: node sets
 * NODE_TEST_CONTEXT / NODE_TEST_WORKER_ID for its children, and a nested `node --test` seeing them
 * skips every file with a "called recursively" warning — the spawned tests would silently not run.
 */
function childEnv() {
  const env = { ...process.env, NO_COLOR: "1" };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  return env;
}

const run = (dir, ...args) => {
  const r = spawnSync(process.execPath, [ntvp, ...args], { cwd: dir, encoding: "utf8", env: childEnv() });
  return { status: r.status, output: `${r.stdout}\n${r.stderr}` };
};

test("the Quark example checks clean", { skip }, () => {
  const { status, output } = run(copy(), "check");
  assert.equal(status, 0, output);
  // No errors. There is one expected warning: su.quark.cn appears in the code as the QR code's
  // content (the page the Quark app opens on scanning), a URL embedded as data and never fetched,
  // so it is deliberately not in @hosts — declaring it would tell users the plugin reaches a host
  // it never does (examples/quark/README.md)
  assert.doesNotMatch(output, /^✗ /m, output);
  const warnings = output.split("\n").filter((l) => l.startsWith("! "));
  assert.deepEqual(warnings, ["! su.quark.cn is requested in the code but not declared in @hosts"], output);
});

test("the Quark example's own tests pass offline", { skip }, () => {
  const { status, output } = run(copy(), "test", "--no-check");
  assert.equal(status, 0, output);
  // Tests really ran, and none failed: a skipped run also exits 0 (the count is not pinned, so a
  // test added to the example does not have to be counted here as well)
  const ran = /(?:^|\s)pass (\d+)|(\d+) pass/.exec(output);
  assert.ok(ran, `no test count in the output:\n${output}`);
  assert.ok(Number(ran[1] ?? ran[2]) > 0, output);
  assert.doesNotMatch(output, /(?:^|\s)fail [1-9]|[1-9] fail/, output);
});

test("the Quark example builds into one file a user can subscribe to", { skip }, () => {
  const dir = copy();
  const { status, output } = run(dir, "build");
  assert.equal(status, 0, output);
  const file = path.join(dir, "dist", "quark-example.js");
  assert.ok(existsSync(file), "dist/quark-example.js");
  // Only the plugin file: no source map beside it
  assert.ok(!existsSync(`${file}.map`), "no .map is written");
});
