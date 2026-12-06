// Config items given to a run must be ones the manifest declares: the engine, like the app, drops
// any other name, so a mistyped one would look like a setting that has no effect.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkConfig } from "../src/config.mjs";

const manifest = {
  settings: [{ name: "TOKEN" }, { name: "HD" }],
  fields: [{ name: "api" }],
};

test("declared names pass, plugin-level and instance-level alike", () => {
  checkConfig(manifest, { TOKEN: "x", HD: true, api: "https://a/" });
  checkConfig(manifest, {});
  checkConfig(manifest, undefined);
});

test("a mistyped name fails, naming the ones there are", () => {
  assert.throws(() => checkConfig(manifest, { TOKN: "x" }), /config “TOKN”: the manifest declares no such item \(it declares TOKEN, HD, api\)/);
  assert.throws(() => checkConfig(manifest, { TOKEN: "x", a: 1, b: 2 }), /“a”, “b”/);
});

test("a plugin with no config items says so", () => {
  assert.throws(() => checkConfig({ settings: [], fields: [] }, { X: "1" }), /declares no config items/);
});
