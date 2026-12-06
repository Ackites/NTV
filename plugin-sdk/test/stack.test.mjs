// A sandbox failure's stack names lines of the bundle; the harness and `ntvp run` show them as the
// project's own files and lines. This builds a TypeScript project across two files that fails two
// calls deep and checks both frames land on the right source lines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tempDir } from "../src/util.mjs";
import { engine } from "../src/engine.mjs";
import { plugin } from "../src/harness.mjs";

let available = true;
try {
  engine();
} catch {
  available = false;
}

test("a failure's stack points at the TypeScript sources", { skip: available ? false : "engine not available" }, async () => {
  const root = tempDir("ntvp-stack");
  mkdirSync(path.join(root, "src"));
  writeFileSync(
    path.join(root, "src", "boom.ts"),
    ["export function boom(): never {", "  const o: any = {};", "  return o.missing.deep;", "}", ""].join("\n"),
  );
  writeFileSync(
    path.join(root, "src", "index.ts"),
    [
      "// ==NTVPlugin==",
      "// @id stack",
      "// @name Stack",
      "// @version 1",
      "// @api 2",
      "// @provides catalog",
      "// ==/NTVPlugin==",
      'import { boom } from "./boom.js";',
      "",
      "export const catalog = {",
      "  home() { return []; },",
      "  list() { return boom(); },",
      "  detail() { return null; },",
      "  search() { return { items: [] }; },",
      "};",
      "",
    ].join("\n"),
  );

  const site = await plugin({ target: root, offline: true });
  const r = await site.tryCall("catalog.list", ["x", 1]);
  assert.equal(r.ok, false);
  assert.match(r.error, /cannot read property 'deep' of undefined/);
  // `return o.missing.deep` is line 3 of boom.ts; the call of boom() is line 12 of index.ts
  assert.match(r.log, /at boom \(src\/boom\.ts:3:\d+\)/, r.log);
  assert.match(r.log, /at list \(src\/index\.ts:12:\d+\)/, r.log);
  assert.doesNotMatch(r.log, /\(plugin:\d+:\d+\)/, "no frame is left pointing at the bundle");
});

test(
  "a nested directory, an anonymous arrow and a failure while the module loads all map back",
  { skip: available ? false : "engine not available" },
  async () => {
    const root = tempDir("ntvp-stack");
    mkdirSync(path.join(root, "src", "util"), { recursive: true });
    const head = [
      "// ==NTVPlugin==",
      "// @id nested",
      "// @name Nested",
      "// @version 1",
      "// @api 2",
      "// @provides theme",
      "// ==/NTVPlugin==",
    ];

    // A frame inside an arrow, under a directory, called through a native function (Array.map)
    writeFileSync(
      path.join(root, "src", "util", "shape.ts"),
      ["export function shape(): never[] {", "  return [1].map(() => {", '    throw new Error("inside an arrow");', "  });", "}", ""].join("\n"),
    );
    writeFileSync(
      path.join(root, "src", "index.ts"),
      [...head, 'import { shape } from "./util/shape.js";', "", "export const theme = {", "  get() { return shape(); },", "};", ""].join("\n"),
    );
    const site = await plugin({ target: root, offline: true });
    const failed = await site.tryCall("theme.get");
    assert.equal(failed.ok, false);
    // Line 3 of the nested file, named with its directory; the arrow has no name of its own
    assert.match(failed.log, /at <anonymous> \(src\/util\/shape\.ts:3:\d+\)/, failed.log);
    assert.match(failed.log, /at shape \(src\/util\/shape\.ts:2:\d+\)/, failed.log);
    assert.doesNotMatch(failed.log, /\(plugin:\d+:\d+\)/, failed.log);

    // A plugin that throws while it is being evaluated, before any call runs
    const second = tempDir("ntvp-stack");
    mkdirSync(path.join(second, "src"), { recursive: true });
    writeFileSync(
      path.join(second, "src", "index.ts"),
      [...head, "const missing: any = undefined;", "export const broken = missing.property;", "export const theme = { get() { return {}; } };", ""].join("\n"),
    );
    const loading = await plugin({ target: second, offline: true });
    const onLoad = await loading.tryCall("theme.get");
    assert.equal(onLoad.ok, false);
    assert.match(onLoad.error, /failed to load/);
    assert.match(onLoad.log, /at <anonymous> \(src\/index\.ts:9:\d+\)/, onLoad.log);
  },
);
