// The JS manifest mirror (src/manifest.mjs) must agree with the host (ext/ntv-native), the one
// source of truth. This runs a corpus of manifests through both — the mirror, and the engine's
// `ntv-plugin <file> manifest` — and asserts they give the same result or the same error, for
// unsuffixed texts and for a language. Needs the engine (built on demand); skipped without it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseManifest, ManifestError } from "../src/manifest.mjs";
import { call, engine } from "../src/engine.mjs";

const HEAD = "// ==NTVPlugin==\n// @id demo\n// @name Demo\n// @version 1\n// @api 2\n";
const wrap = (body) => `${HEAD}${body}// ==/NTVPlugin==\n`;

// Each case is the body between the version lines and the end marker.
const CASES = {
  "a plain catalog": "// @provides catalog\n",
  "aligned columns and a label of several words": "// @provides catalog\n// @setting  TOKEN   secret   API  read  token\n",
  "a select with options": "// @provides catalog\n// @setting REGION select Region\n// @option REGION cn Mainland China\n// @option REGION us United States\n",
  "a source with fields and a login": "// @provides source\n// @field url url Address\n// @setting COOKIE secret Cookie\n// @login qrcode COOKIE\n",
  "a resolver with matches": "// @provides resolver\n// @match example.com *.cdn.example.net\n",
  "hosts and an image referer": "// @provides catalog\n// @hosts API.Example.COM b.example.net\n// @imageReferer https://img.example.com/\n",
  "bilingual lines": "// @provides source\n// @name:en Demo EN\n// @description 中文\n// @description:en English\n// @field region select 地区\n// @option region cn 中国\n// @option:en region cn China\n",
  // Errors
  "no provides": "",
  "an unknown capability": "// @provides catalogue\n",
  "a field without source": "// @provides catalog\n// @field url url Address\n",
  "a resolver without match": "// @provides resolver\n",
  "a duplicate setting": "// @provides catalog\n// @setting A text\n// @field A text\n",
  "an option for a missing setting": "// @provides catalog\n// @option X a b\n",
  "an optional bool": "// @provides catalog\n// @setting A bool?\n",
  "a login on a missing field": "// @provides source\n// @login qrcode NOPE\n",
  "a login into a bool": "// @provides catalog\n// @setting COOKIE bool Use\n// @login qrcode COOKIE\n",
  "a login into a select": "// @provides catalog\n// @setting C select Pick\n// @option C a A\n// @login qrcode C\n",
  "a login of an unknown method": "// @provides catalog\n// @setting C secret Cookie\n// @login password C\n",
  "a login naming no item": "// @provides catalog\n// @login qrcode\n",
  "a login into a url": "// @provides catalog\n// @setting C url Address\n// @login qrcode C\n",
  "a bad language tag": "// @provides catalog\n// @name:english Demo\n",
};

// Whole files: @id / @api / @version problems the body cannot express.
const FILES = {
  "a newer api": "// ==NTVPlugin==\n// @id d\n// @name D\n// @version 1\n// @api 3\n// @provides catalog\n// ==/NTVPlugin==\n",
  "a bad id": "// ==NTVPlugin==\n// @id Bad Id\n// @name D\n// @version 1\n// @api 2\n// @provides catalog\n// ==/NTVPlugin==\n",
  "no end marker": "// ==NTVPlugin==\n// @id d\n// @name D\n// @version 1\n// @api 2\n// @provides catalog\n",
  "a non-comment line in the block": "// ==NTVPlugin==\n// @id d\nconst x = 1;\n// ==/NTVPlugin==\n",
  "no block": "const x = 1;\n",
};

let available = true;
try {
  engine();
} catch {
  available = false;
}

const dir = available ? mkdtempSync(path.join(os.tmpdir(), "ntvp-conformance-")) : "";

/** The engine's manifest result, as { value } or { error }. */
async function fromEngine(source, language) {
  const file = path.join(dir, "p.js");
  writeFileSync(file, source);
  const r = await call(file, "manifest", language ? [language] : []);
  return r.ok ? { value: r.value } : { error: r.error };
}

/** The mirror's result, in the same shape (the mirror returns the same JSON shape the engine prints). */
function fromMirror(source, language) {
  try {
    return { value: JSON.parse(JSON.stringify(parseManifest(source, language))) };
  } catch (e) {
    if (e instanceof ManifestError) return { error: `Invalid plugin manifest: ${e.message}` };
    throw e;
  }
}

const corpus = { ...Object.fromEntries(Object.entries(CASES).map(([k, v]) => [k, wrap(v)])), ...FILES };

for (const [name, source] of Object.entries(corpus)) {
  test(name, { skip: available ? false : "engine not available" }, async () => {
    for (const language of [undefined, "en"]) {
      const engineResult = await fromEngine(source, language);
      const mirror = fromMirror(source, language);
      assert.deepEqual(mirror, engineResult, `${name} (${language ?? "default"})`);
    }
  });
}
