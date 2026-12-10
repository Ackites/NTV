// Extracts native i18n calls (`tr!` in Rust, `Texts.get` in Java) so tools/locales.mjs can
// verify every key and argument name against locales/ while skipping comments and literals.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Matches line comments, block-comment openers, strings, Rust raw strings, and char literals (not lifetimes).
const SKIP_SRC = String.raw`//[^\n]*|/\*|"(?:\\[\s\S]|[^"\\])*"|(?<!\w)r(#*)"[\s\S]*?"\1|'(?:\\(?:u(?:\{[0-9a-fA-F_]+\}|[0-9a-fA-F]{4})|x[0-9a-fA-F]{2}|.)|[^'\\\n])'`;
const ARG_RE = new RegExp(`${SKIP_SRC}|([([{)\\]},])`, "g");

/** Advances past a (possibly nested, in Rust) block comment starting at `i`. */
function blockCommentEnd(source, i) {
  let depth = 1;
  let j = i + 2;
  while (j < source.length && depth > 0) {
    if (source.startsWith("/*", j)) {
      depth++;
      j += 2;
    } else if (source.startsWith("*/", j)) {
      depth--;
      j += 2;
    } else {
      j++;
    }
  }
  return j;
}

/** Splits the call arguments starting at `(` (`open`) on top-level commas, returning `{ args, end }`. */
function callArguments(source, open) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  ARG_RE.lastIndex = open;
  for (let m; (m = ARG_RE.exec(source)); ) {
    if (m[0] === "/*") {
      ARG_RE.lastIndex = blockCommentEnd(source, m.index);
      continue;
    }
    const ch = m[2];
    if (!ch) continue;
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) {
      if (--depth === 0) {
        args.push(source.slice(start, m.index));
        return { args: args.map((a) => a.trim()).filter(Boolean), end: m.index + 1 };
      }
    } else if (ch === "," && depth === 1) {
      args.push(source.slice(start, m.index));
      start = m.index + 1;
    }
  }
  return { args, end: source.length };
}

/** Finds unqualified calls starting with `opener` (e.g. `tr!(`), skipping comments and literals. */
function callsOf(source, opener) {
  const escaped = opener.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`${SKIP_SRC}|(?<![\\w.:])(${escaped})`, "g");
  const calls = [];
  for (let m; (m = re.exec(source)); ) {
    if (m[0] === "/*") {
      re.lastIndex = blockCommentEnd(source, m.index);
    } else if (m[2]) {
      const line = source.slice(0, m.index).split("\n").length;
      const { args, end } = callArguments(source, m.index + opener.length - 1);
      calls.push({ line, args });
      re.lastIndex = end;
    }
  }
  return calls;
}

const keyOf = (arg) => /^"([\w.]+)"$/.exec(arg ?? "")?.[1] ?? null;

/** `tr!("key", name = value, ...)` calls in a Rust source file. */
export function trCalls(source) {
  return callsOf(source, "tr!(").map(({ line, args }) => ({
    line,
    key: keyOf(args[0]),
    args: args.slice(1).map((a) => /^(\w+)\s*=/.exec(a)?.[1] ?? a),
  }));
}

/** `Texts.get("key", "name", value, ...)` calls in a Java source file. */
export function javaCalls(source) {
  return callsOf(source, "Texts.get(").map(({ line, args }) => ({
    line,
    key: keyOf(args[0]),
    args: args
      .slice(1)
      .filter((_, i) => i % 2 === 0)
      .map((a) => /^"(\w+)"$/.exec(a)?.[1] ?? a),
  }));
}

/** Files ending in `extension` under `dir`, relative to `repo` with `/` separators, sorted. */
function filesUnder(repo, dir, extension) {
  const base = path.join(repo, dir);
  try {
    return readdirSync(base, { recursive: true })
      .filter((f) => f.endsWith(extension))
      .map((f) => path.relative(repo, path.join(base, f)).replaceAll("\\", "/"))
      .sort();
  } catch {
    return [];
  }
}

/** Rust source files of crates under `ext` (excluding `ntv-i18n`, which defines `tr!`). */
export function rustSources(repo) {
  return readdirSync(path.join(repo, "ext"), { withFileTypes: true })
    .filter((crate) => crate.isDirectory() && crate.name !== "ntv-i18n")
    .flatMap((crate) => filesUnder(repo, `ext/${crate.name}/src`, ".rs"));
}

/** Locale areas bundled into `ntv-player` and handed to Java (`ext/ntv-player/src/i18n.rs`). */
function javaAreas(repo) {
  const source = readFileSync(path.join(repo, "ext", "ntv-player", "src", "i18n.rs"), "utf8");
  return new Set([...source.matchAll(/locales\/(\w+)\.json/g)].map((m) => m[1]));
}

/** Validates every Rust `tr!` and Java `Texts.get` call against `keys` from locales/. */
export function checkNativeTexts(repo, keys) {
  const problems = [];
  const check = (file, call, what) => {
    const at = `${file}:${call.line}`;
    if (!call.key) return problems.push(`${at}: ${what} takes the key as a string literal`);
    const entry = keys.get(call.key);
    if (!entry) return problems.push(`${at}: ${call.key} is not in locales/`);
    const given = [...new Set(call.args)].sort().join(",");
    const wanted = entry.args.join(",");
    if (given !== wanted) problems.push(`${at}: ${call.key} takes ${wanted || "no arguments"}, given ${given || "none"}`);
  };
  let rust = 0;
  for (const file of rustSources(repo)) {
    for (const call of trCalls(readFileSync(path.join(repo, file), "utf8"))) {
      rust++;
      check(file, call, "tr!");
    }
  }
  let java = 0;
  const areas = javaAreas(repo);
  for (const file of filesUnder(repo, "ext/ntv-player/android/java", ".java")) {
    for (const call of javaCalls(readFileSync(path.join(repo, file), "utf8"))) {
      java++;
      check(file, call, "Texts.get");
      const area = call.key?.slice(0, call.key.indexOf("."));
      if (call.key && !areas.has(area)) {
        problems.push(`${file}:${call.line}: ${call.key} is in ${area}, which ntv-player does not hand to Java (src/i18n.rs)`);
      }
    }
  }
  return { problems, rust, java };
}
