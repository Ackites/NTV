// A sandbox failure's stack names lines of the bundle; the harness and `ntvp run` show them as the
// project's own files and lines. This builds a TypeScript project across two files that fails two
// calls deep and checks both frames land on the right source lines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { engine } from "../src/engine.mjs";
import { plugin } from "../src/harness.mjs";

let available = true;
try {
  engine();
} catch {
  available = false;
}

test("a failure's stack points at the TypeScript sources", { skip: available ? false : "engine not available" }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ntvp-stack-"));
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
