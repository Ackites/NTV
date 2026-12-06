// The SDK mirrors numbers the host and the app own: the plugin API version, the largest plugin file
// the app downloads, and the plugin repository index format. A mirror that drifts would let the SDK
// bless a plugin the app then refuses, so each is read back out of the source it comes from.
//
// Skipped outside the NTV repository (the published SDK has no app sources beside it).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { API_VERSION, CAPABILITIES } from "../src/manifest.mjs";
import { MAX_SIZE } from "../src/commands/build.mjs";
import { INDEX_FORMAT } from "../src/commands/publish.mjs";
import { sdkDir } from "../src/util.mjs";

const repo = path.join(sdkDir, "..");
const source = (...parts) => readFileSync(path.join(repo, ...parts), "utf8");
const inRepo = existsSync(path.join(repo, "nsh.json"));
const skip = inRepo ? false : "outside the repository";

test("the plugin API version is the host's", { skip }, () => {
  const host = /pub const API_VERSION: u32 = (\d+)/.exec(source("ext", "ntv-native", "src", "domain", "plugin.rs"));
  assert.ok(host, "the host declares API_VERSION");
  assert.equal(API_VERSION, Number(host[1]));
  // And the SDK says so to its users
  const manifest = JSON.parse(readFileSync(path.join(sdkDir, "package.json"), "utf8"));
  assert.equal(manifest.ntvApi, API_VERSION);
});

test("the size a build may reach is the size the app downloads", { skip }, () => {
  const app = /export const MAX_SIZE = ([\d *]+);/.exec(source("lib", "plugin-source.ts"));
  assert.ok(app, "the app declares MAX_SIZE");
  // A product of integer literals, such as "512 * 1024"
  const declared = app[1].split("*").reduce((product, factor) => product * Number(factor.trim()), 1);
  assert.equal(MAX_SIZE, declared);
});

test("the repository index format is the app's", { skip }, () => {
  const app = /export const INDEX_FORMAT = (\d+);/.exec(source("lib", "plugin-index.ts"));
  assert.ok(app, "the app declares INDEX_FORMAT");
  assert.equal(INDEX_FORMAT, Number(app[1]));
});

test("the capabilities are the host's", { skip }, () => {
  const rust = source("ext", "ntv-native", "src", "domain", "plugin.rs");
  const keys = [...rust.matchAll(/Self::\w+ => "(\w+)",/g)].map((m) => m[1]);
  assert.ok(keys.length >= 4, "the host maps capabilities to their keys");
  assert.deepEqual([...CAPABILITIES].sort(), [...new Set(keys)].sort());
});
