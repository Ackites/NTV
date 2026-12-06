// `ntvp publish --index` writes the plugin repository index users subscribe to. The app reads it
// with lib/plugin-index.ts, so what the SDK writes is checked against the rules that file applies:
// an index the app would skip or refuse is worse than none, and nothing else would catch it.
//
// Skipped outside the NTV repository, where the app's source is not there to read the rules from.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { INDEX_FORMAT, writeIndex } from "../src/commands/publish.mjs";
import { sdkDir } from "../src/util.mjs";

const appSource = path.join(sdkDir, "..", "lib", "plugin-index.ts");
const skip = existsSync(appSource) ? false : "outside the repository";

/** A plugin file with the manifest given, as `ntvp build` would leave it in a directory. */
const plugin = (lines) => `${["// ==NTVPlugin==", ...lines, "// ==/NTVPlugin=="].join("\n")}\nexport const theme = {};\n`;

/** The rules lib/plugin-index.ts applies when reading an index; returns what it would refuse or skip. */
function asTheAppReads(index, source) {
  const format = Number(/INDEX_FORMAT = (\d+)/.exec(source)[1]);
  const capabilities = [...(/const CAPABILITIES: readonly Capability\[\] = \[([^\]]+)\]/.exec(source)?.[1] ?? "")
    .matchAll(/"(\w+)"/g)].map((m) => m[1]);
  const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const refused = [];
  const skipped = [];
  if (typeof index.ntvPluginIndex !== "number" || index.ntvPluginIndex !== format) {
    refused.push(`ntvPluginIndex ${index.ntvPluginIndex} is not ${format}`);
  }
  if (!text(index.name)) refused.push("no name");
  if (!Array.isArray(index.plugins)) refused.push("no plugins array");
  for (const [i, entry] of (index.plugins ?? []).entries()) {
    const provides = (Array.isArray(entry.provides) ? entry.provides : []).filter((c) => capabilities.includes(c));
    if (!text(entry.url) || !text(entry.name) || provides.length === 0) skipped.push(`entry ${i}`);
  }
  return { refused, skipped, format, capabilities };
}

test("the index written is one the app reads whole", { skip }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ntvp-index-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "one.js"),
    plugin(["// @id one", "// @name 一号", "// @name:en One", "// @version 3", "// @api 2", "// @provides theme", "// @description 说明", "// @description:en Described"]),
  );
  writeFileSync(
    path.join(dir, "two.js"),
    plugin(["// @id two", "// @name Two", "// @version 1", "// @api 2", "// @provides theme"]),
  );

  const { file, index } = writeIndex(dir, { name: "Repository" });
  const written = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(written, index);

  const read = asTheAppReads(written, readFileSync(appSource, "utf8"));
  assert.deepEqual(read.refused, [], "the app refuses the index");
  assert.deepEqual(read.skipped, [], "the app skips an entry");
  assert.equal(INDEX_FORMAT, read.format, "the SDK writes the format the app reads");

  // Each entry comes from the plugin's own manifest, languages included
  const one = written.plugins.find((p) => p.url === "one.js");
  assert.equal(one.name, "一号");
  assert.equal(one["name:en"], "One");
  assert.equal(one.description, "说明");
  assert.equal(one["description:en"], "Described");
  assert.deepEqual(one.provides, ["theme"]);
  // A plugin with no description has no empty field invented for it
  const two = written.plugins.find((p) => p.url === "two.js");
  assert.ok(!("description" in two), JSON.stringify(two));

  // Refreshing keeps what was written by hand and follows a changed manifest
  written.plugins.find((p) => p.url === "two.js")["name:en"] = "Two (EN)";
  written.description = "A note";
  writeFileSync(file, JSON.stringify(written, null, 2));
  writeFileSync(
    path.join(dir, "two.js"),
    plugin(["// @id two", "// @name Two renamed", "// @version 2", "// @api 2", "// @provides theme"]),
  );
  const again = writeIndex(dir).index;
  const refreshed = again.plugins.find((p) => p.url === "two.js");
  assert.equal(refreshed.name, "Two renamed", "the manifest decides");
  assert.equal(refreshed["name:en"], "Two (EN)", "a hand-written field is kept");
  assert.equal(again.name, "Repository", "the repository name is kept");
  assert.equal(again.description, "A note");
});

test("every language a manifest carries reaches the index, not only en and zh", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ntvp-index-"));
  writeFileSync(
    path.join(dir, "a.js"),
    plugin(["// @id a", "// @name 甲", "// @name:en Alpha", "// @name:ja アルファ", "// @version 1", "// @api 2", "// @provides theme"]),
  );
  const entry = writeIndex(dir).index.plugins[0];
  assert.equal(entry.name, "甲");
  assert.equal(entry["name:en"], "Alpha");
  assert.equal(entry["name:ja"], "アルファ");
});

test("a file that is not a plugin is named, and a broken index is refused rather than overwritten", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ntvp-index-"));
  writeFileSync(path.join(dir, "a.js"), plugin(["// @id a", "// @name A", "// @version 1", "// @api 2", "// @provides theme"]));
  writeFileSync(path.join(dir, "helper.js"), "export const helper = 1;\n");
  assert.throws(() => writeIndex(dir), /helper\.js is not a plugin the index can list/);

  rmSync(path.join(dir, "helper.js"));
  const broken = '{ "name": "Hand written", ';
  writeFileSync(path.join(dir, "index.json"), broken);
  assert.throws(() => writeIndex(dir), /index\.json is not valid JSON/);
  // What was written by hand is still there to be fixed
  assert.equal(readFileSync(path.join(dir, "index.json"), "utf8"), broken);
});
