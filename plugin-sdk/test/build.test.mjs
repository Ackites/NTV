// `ntvp build` must refuse a plugin the app could not load, and only such a plugin: a false refusal
// blocks a working plugin, a missed one ships a plugin that fails on the user's phone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_SIZE, build, withVersion } from "../src/commands/build.mjs";

const HEAD = [
  "// ==NTVPlugin==",
  "// @id probe",
  "// @name Probe",
  "// @version 1",
  "// @api 2",
  "// @provides theme",
  "// ==/NTVPlugin==",
].join("\n");

/** Builds a project whose entry is `code` (plus `files`, path → source); resolves or rejects as build does. */
async function built(code, files = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ntvp-build-"));
  mkdirSync(path.join(root, "src"), { recursive: true });
  for (const [name, source] of Object.entries(files)) writeFileSync(path.join(root, "src", name), source);
  const entry = path.join(root, "src", "index.ts");
  writeFileSync(entry, `${HEAD}\n${code}\n`);
  return build({ entry, outDir: path.join(root, "dist"), quiet: true });
}

const refused = async (code, pattern, files) => {
  await assert.rejects(built(code, files), (e) => {
    assert.match(e.message, pattern);
    return true;
  });
};

test("several files become one, with the declaration block first and only once", async () => {
  const result = await built(
    'import { colors } from "./colors";\nexport const theme = { get() { return colors; } };',
    { "colors.ts": 'export const colors = { appearance: "dark" };' },
  );
  assert.ok(result.code.startsWith("// ==NTVPlugin=="), "the block leads the file");
  assert.equal(result.code.match(/==NTVPlugin==/g).length, 1, "and is not repeated by the bundle");
  assert.doesNotMatch(result.code, /\bfrom\s*["']/, "nothing is left to import");
  assert.equal(readFileSync(result.file, "utf8"), result.code);
});

test("an import() whose module is computed is refused: it would load at run time", async () => {
  await refused(
    'const name = "./other";\nexport const theme = { async get() { await import(name); return {}; } };',
    /import\(\) that is not bundled/,
    { "other.ts": "export const x = 1;" },
  );
});

test("an import() of a path is bundled, and the words in strings, comments or a method are not imports", async () => {
  await built('export const theme = { async get() { const m = await import("./other"); return { a: m.x }; } };', {
    "other.ts": "export const x = 1;",
  });
  await built('export const theme = { get() { return { note: "call import( later )" }; } };');
  await built("export const theme = { get() { /* import( x ) */ return {}; } };");
  await built("const o = { import: (x) => x };\nexport const theme = { get() { return { v: o.import(1) }; } };");
});

test("a Node module is refused with what a plugin has instead", async () => {
  await refused('import { readFileSync } from "node:fs";\nexport const theme = { get() { readFileSync; return {}; } };', /host's globals/);
});

test("over the size the app downloads is refused, at the byte", async () => {
  // UTF-8 bytes, which a Chinese text has three of per character: the stricter of the app's checks
  const filler = (bytes) => `export const theme = { get() { return { pad: "${"中".repeat(Math.ceil(bytes / 3))}" }; } };`;
  await refused(filler(MAX_SIZE), /over the 512\.0 KB the app accepts/);
  const fits = await built(filler(MAX_SIZE - 2048));
  assert.ok(fits.size <= MAX_SIZE, `${fits.size}`);
});

test("text is kept as written, not escaped", async () => {
  // An escaped character (\u4E2D) is six bytes where UTF-8 takes three, and unreadable in the file
  const result = await built('export const theme = { get() { return { name: "深色主题 🎬" }; } };');
  assert.match(result.code, /深色主题 🎬/);
  assert.doesNotMatch(result.code, /\\u[0-9A-Fa-f]{4}/);
});

test("--version replaces @version, and a block without one is refused", () => {
  assert.match(withVersion(HEAD, 7), /^\/\/ @version 7$/m);
  assert.throws(() => withVersion(HEAD.replace("// @version 1\n", ""), 7), /no @version line/);
});

test("an invalid manifest is refused before anything is bundled", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ntvp-build-"));
  const entry = path.join(root, "index.ts");
  writeFileSync(entry, `${HEAD.replace("@api 2", "@api 9")}\nexport const theme = {};\n`);
  await assert.rejects(build({ entry, outDir: path.join(root, "dist"), quiet: true }), /api/i);
  writeFileSync(entry, "export const theme = {};\n");
  await assert.rejects(build({ entry, outDir: path.join(root, "dist"), quiet: true }), /no \/\/ ==NTVPlugin== declaration block/);
});
