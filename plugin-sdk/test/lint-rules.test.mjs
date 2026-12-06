// The lint must find what it claims to find. test/lint.mjs holds it to no false positives on the
// built-in plugins; this holds it to no false negatives, one plugin per rule, each written to break
// exactly that rule and nothing else. A rule that quietly stopped firing would otherwise look like
// a clean check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { lint } from "../src/lint.mjs";
import { parseManifest } from "../src/manifest.mjs";

/** A plugin from its manifest lines and its code; the manifest is parsed (and validated, throwing) as the host does. */
function check(lines, code) {
  const source = `${["// ==NTVPlugin==", ...lines.map((l) => `// ${l}`), "// ==/NTVPlugin=="].join("\n")}\n${code}`;
  return lint(parseManifest(source), source).map((f) => `${f.level}: ${f.message}`);
}

const BASE = ["@id p", "@name P", "@version 1", "@api 2"];
const catalogCode = `export const catalog = { async home() {}, async list() {}, async detail() {}, async search() {} };`;

/** Asserts that the findings hold one matching `pattern` at `level`, and say so about nothing else. */
function finds(findings, level, pattern) {
  const matching = findings.filter((f) => f.startsWith(`${level}: `) && pattern.test(f));
  assert.equal(matching.length, 1, `expected one ${level} matching ${pattern}, got:\n${findings.join("\n") || "(none)"}`);
  return matching[0];
}

test("a declared extension point that is not exported is an error", () => {
  const findings = check([...BASE, "@provides catalog"], "export const source = {};");
  finds(findings, "error", /@provides declares catalog but the plugin exports no catalog object/);
  finds(findings, "error", /exports source but @provides does not declare it/);
});

test("an extension point missing a function the host needs is an error", () => {
  const findings = check(
    [...BASE, "@provides catalog"],
    "export const catalog = { async home() {}, async list() {} };",
  );
  finds(findings, "error", /catalog exports no catalog\.detail, catalog\.search/);
});

test("a function the host never calls is a warning, in case it is a typo", () => {
  const findings = check(
    [...BASE, "@provides catalog"],
    `export const catalog = { async home() {}, async list() {}, async detail() {}, async search() {}, async serach() {} };`,
  );
  finds(findings, "warning", /catalog\.serach is not a function the host calls/);
});

test("a host requested in the code but not declared is a warning", () => {
  const findings = check(
    [...BASE, "@provides catalog", "@hosts api.example.com"],
    catalogCode.replace("async home() {}", 'async home() { await http.get("https://other.example.org/x"); }'),
  );
  finds(findings, "warning", /other\.example\.org is requested in the code but not declared in @hosts/);
});

test("requesting a host while declaring none at all is an error", () => {
  const findings = check(
    [...BASE, "@provides catalog"],
    catalogCode.replace("async home() {}", 'async home() { await http.get("https://api.example.com/x"); }'),
  );
  finds(findings, "error", /requests api\.example\.com but declares no @hosts/);
});

test("a declared host no URL uses is a warning", () => {
  const findings = check([...BASE, "@provides catalog", "@hosts unused.example.com"], catalogCode);
  finds(findings, "warning", /@hosts declares unused\.example\.com, which no URL in the code uses/);
});

test("@hosts * is a warning unless the user fills the address in", () => {
  const starred = ["@id p", "@name P", "@version 1", "@api 2", "@provides catalog", "@hosts *"];
  finds(check(starred, catalogCode), "warning", /@hosts \* makes the app say/);
  // With a url config item the hosts cannot be known in advance (WebDAV, a self-hosted service)
  const withUrl = check([...starred, "@setting SERVER url Server"], `${catalogCode}\nexport const validate = async () => ({ ok: true });`);
  assert.deepEqual(withUrl, [], withUrl.join("\n"));
});

test("a declared login without the functions the host polls is an error", () => {
  // `@login qrcode <item>`: the item holds the credentials and must be a declared text-like one
  const lines = [...BASE, "@provides catalog", "@setting COOKIE secret Cookie", "@login qrcode COOKIE"];
  const validate = "export const validate = async () => ({ ok: true });";
  const half = check(lines, `${catalogCode}\n${validate}\nexport const login = { async start() {} };`);
  finds(half, "error", /login exports no login\.poll/);
  const none = check(lines, `${catalogCode}\n${validate}`);
  finds(none, "error", /@login is declared but the plugin exports no login object/);
});

test("plugin settings without validate() are a warning", () => {
  const findings = check([...BASE, "@provides catalog", "@setting TOKEN secret API token"], catalogCode);
  finds(findings, "warning", /@setting items but exports no validate\(\)/);
});

test("a plugin that breaks no rule gets no finding", () => {
  const findings = check(
    [...BASE, "@provides catalog", "@hosts api.example.com", "@setting TOKEN secret API token"],
    `${catalogCode.replace("async home() {}", 'async home() { await http.get("https://api.example.com/x"); }')}
export const validate = async () => ({ ok: true });`,
  );
  assert.deepEqual(findings, [], findings.join("\n"));
});
