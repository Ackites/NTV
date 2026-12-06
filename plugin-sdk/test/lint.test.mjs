// The lint reads a bundle as text, so its parsers have to cope with every shape plugins are written
// in. These check them against the forms the built-in plugins and the templates use.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { exportedNames, hostAllowed, lint, literalHosts, objectKeys } from "../src/lint.mjs";
import { parseManifest } from "../src/manifest.mjs";
import { sdkDir } from "../src/util.mjs";

test("a regex literal holding quotes does not swallow the code after it", () => {
  // Quark's own: the quotes in the character class once read as the start of a string
  const code = [
    `const normalize = (s) => s.toLowerCase().replace(/[\\s·:：,，.!！?？'"“”-]/g, "");`,
    "const isIso = (n) => /\\.iso$/i.test(n);",
    "const half = total / 2 / 1;",
    "var source = { search, detail, resolve, browse };",
    "export {",
    "  source,",
    "  validate",
    "};",
  ].join("\n");
  assert.deepEqual(exportedNames(code).sort(), ["source", "validate"]);
  assert.deepEqual(objectKeys(code, "source"), ["search", "detail", "resolve", "browse"]);
});

test("a slash after a value is division, after a keyword a regex", () => {
  // `a / b / c` divides; `return /x"/` is a regex whose quote must not open a string
  const code = 'const r = a / b / c;\nfunction f() { return /x"/.test(s); }\nexport { f };';
  assert.deepEqual(exportedNames(code), ["f"]);
});

test("a URL in a comment is documentation, one in a string is a request", () => {
  const code = [
    '// see https://docs.example.org/api for the shapes',
    '/* also https://wiki.example.net/page */',
    'const API = "https://api.example.com";',
    "export const catalog = { home, list, detail, search };",
  ].join("\n");
  const manifest = { provides: ["catalog"], hosts: ["api.example.com"], settings: [], fields: [], login: null };
  // Only the string's host counts: the comment hosts neither need declaring nor are reported
  assert.deepEqual(lint(manifest, code), []);
});

test("object keys: shorthand, pairs and methods", () => {
  assert.deepEqual(objectKeys("export const source = { search, detail };", "source"), ["search", "detail"]);
  assert.deepEqual(objectKeys("const source = { search: find, detail: d };", "source"), ["search", "detail"]);
  assert.deepEqual(
    objectKeys("export const catalog = { home() { return [1, 2]; }, async list(id, page) { return {}; } };", "catalog"),
    ["home", "list"],
  );
  // Nested objects and arrays inside a value add no keys
  assert.deepEqual(
    objectKeys("export const theme = { get() { return { colors: { bg: '#000' }, radii: [1, 2] }; } };", "theme"),
    ["get"],
  );
  // A key called async, and an async method
  assert.deepEqual(objectKeys("const x = { async, async run() {} };", "x"), ["async", "run"]);
  // Commas inside a function's arguments or a string do not split keys
  assert.deepEqual(objectKeys('const x = { a(b, c) { f("x,y"); }, d };', "x"), ["a", "d"]);
  // Not an object literal: nothing is claimed
  assert.equal(objectKeys("export const source = makeSource();", "source"), null);
  assert.equal(objectKeys("const other = {};", "source"), null);
});

test("exported names: esbuild's export list and plain exports", () => {
  assert.deepEqual(exportedNames("export { catalog, source };").sort(), ["catalog", "source"]);
  assert.deepEqual(exportedNames("export { findSource as source, v as validate };").sort(), ["source", "validate"]);
  assert.deepEqual(exportedNames("export const catalog = {};\nexport async function validate() {}").sort(), [
    "catalog",
    "validate",
  ]);
  // An export inside a string or comment does not count
  assert.deepEqual(exportedNames('// export { nope };\nconst s = "export { no };";\nexport { yes };'), ["yes"]);
});

test("literal hosts and @hosts matching", () => {
  assert.deepEqual(literalHosts('http.get("https://api.example.com/x"); const u = "http://b.example.net/";').sort(), [
    "api.example.com",
    "b.example.net",
  ]);
  // A host built at runtime cannot be read, and is not reported
  assert.deepEqual(literalHosts("http.get(`https://${config.host}/x`)"), []);
  assert.ok(hostAllowed(["example.com"], "api.example.com"));
  assert.ok(hostAllowed(["*.example.com"], "a.b.example.com"));
  assert.ok(hostAllowed(["*"], "anything.test"));
  assert.ok(!hostAllowed(["example.com"], "notexample.com"));
  assert.ok(!hostAllowed(["example.com"], "example.com.evil.net"));
});

test("a plugin declaring a capability it does not export is an error", () => {
  const code = "// @provides catalog\nexport const source = { search, detail };";
  const manifest = { provides: ["catalog"], hosts: [], settings: [], fields: [], login: null };
  const findings = lint(manifest, code);
  assert.ok(findings.some((f) => f.level === "error" && f.message.includes("exports no catalog object")));
  assert.ok(findings.some((f) => f.level === "error" && f.message.includes("@provides does not declare it")));
});

test("an undeclared host warns and no @hosts at all is an error", () => {
  const code = 'export const catalog = { home, list, detail, search };\nhttp.get("https://api.example.com/x");';
  const base = { provides: ["catalog"], settings: [], fields: [], login: null };
  assert.ok(lint({ ...base, hosts: [] }, code).some((f) => f.level === "error" && f.message.includes("no @hosts")));
  const warn = lint({ ...base, hosts: ["other.example.org"] }, code);
  assert.ok(warn.some((f) => f.level === "warning" && f.message.includes("api.example.com is requested")));
  assert.ok(warn.some((f) => f.level === "warning" && f.message.includes("which no URL in the code uses")));
  assert.deepEqual(lint({ ...base, hosts: ["api.example.com"] }, code), []);
});

test("@hosts * is fine for a plugin whose address the user fills in", () => {
  const code = 'export const source = { search, detail };\nhttp.get(`${config.url}/x`);';
  const base = { provides: ["source"], hosts: ["*"], login: null };
  // With a url config item (the address is user-supplied) no warning; without one, a warning
  assert.deepEqual(lint({ ...base, settings: [], fields: [{ name: "url", kind: "url" }] }, code), []);
  assert.ok(
    lint({ ...base, settings: [], fields: [] }, code).some((f) => f.message.includes("can access: any host")),
  );
});

test("a resolver's matched host is not reported as an unused @hosts", () => {
  const code = "export const resolver = { resolve };";
  const manifest = { provides: ["resolver"], hosts: ["share.example.com"], matches: ["share.example.com"], settings: [], fields: [], login: null };
  assert.deepEqual(lint(manifest, code), []);
});

// The built-in plugins are the real-world corpus: the lint must find nothing wrong with them.
const builtins = path.join(sdkDir, "..", "ext", "ntv-native", "plugins");
const examples = path.join(sdkDir, "examples");
for (const [dir, name] of [
  ...["douban.js", "tmdb.js", "maccms.js", "webdav.js", "smb.js", "liquid-glass.js"].map((f) => [builtins, f]),
  [path.join(examples, "quark", "src"), "index.js"],
]) {
  const file = path.join(dir, name);
  test(`lint has no error for ${name}`, { skip: existsSync(file) ? false : "not in this checkout" }, () => {
    const code = readFileSync(file, "utf8");
    const errors = lint(parseManifest(code), code).filter((f) => f.level === "error");
    assert.deepEqual(errors, []);
  });
}
