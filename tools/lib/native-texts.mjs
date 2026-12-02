// Finds the texts the native code reads, with each call's key and argument names, so tools/locales.mjs can check them against locales/
// as tsc checks the TS side's t() (the keys are literals for this): the Rust crates' tr!("key", name = value, …) (ntv-i18n) and the
// player's Java Texts.get("key", "name", value, …), whose keys must be in an area ntv-player hands to Java (its src/i18n.rs).
// The scan skips comments and string and character literals; a qualified `ntv_i18n::tr!(` is a crate's wrapper, not a call.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Where a string, raw string or character literal starting at `i` ends (the index after it), or -1 when none starts there. */
function literalEnd(source, i) {
  const c = source[i];
  if (c === '"') {
    for (let j = i + 1; j < source.length; j++) {
      if (source[j] === "\\") j++;
      else if (source[j] === '"') return j + 1;
    }
    return source.length;
  }
  if (c === "r" && !/\w/.test(source[i - 1] ?? "")) {
    const raw = /^r(#*)"/.exec(source.slice(i, i + 260));
    if (raw) {
      const close = `"${raw[1]}`;
      const end = source.indexOf(close, i + raw[0].length);
      return end < 0 ? source.length : end + close.length;
    }
  }
  if (c === "'") {
    // A character literal ('x', '\n', '\u{1F600}'); a lifetime ('a) is not one
    if (source[i + 1] === "\\") {
      // The escaped character sits at i + 2 (itself a quote in '\''), so the closing quote is looked for after it
      const end = source.indexOf("'", i + 3);
      return end < 0 ? source.length : end + 1;
    }
    if (source[i + 2] === "'" || (source.codePointAt(i + 1) > 0xffff && source[i + 3] === "'")) return source.indexOf("'", i + 1) + 1;
  }
  return -1;
}

/** Where a comment starting at `i` ends, or -1 when none starts there. */
function commentEnd(source, i) {
  if (source.startsWith("//", i)) {
    const end = source.indexOf("\n", i);
    return end < 0 ? source.length : end;
  }
  if (source.startsWith("/*", i)) {
    let depth = 1;
    let j = i + 2;
    while (j < source.length && depth > 0) {
      if (source.startsWith("/*", j)) (depth++, (j += 2));
      else if (source.startsWith("*/", j)) (depth--, (j += 2));
      else j++;
    }
    return j;
  }
  return -1;
}

/** The arguments of the call whose `(` is at `open`, split at top-level commas, and the index after its `)`. */
function callArguments(source, open) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < source.length; ) {
    const skip = Math.max(literalEnd(source, i), commentEnd(source, i));
    if (skip > i) {
      i = skip;
      continue;
    }
    const c = source[i];
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      depth--;
      if (depth === 0) {
        args.push(source.slice(start, i));
        return { args: args.map((a) => a.trim()).filter(Boolean), end: i + 1 };
      }
    } else if (c === "," && depth === 1) {
      args.push(source.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  return { args, end: source.length };
}

/** The calls of `opener` (such as `tr!(`) in a source, not preceded by an identifier, a `.` or a `:`: their line and arguments. */
function callsOf(source, opener) {
  const calls = [];
  for (let i = 0; i < source.length; ) {
    const skip = Math.max(literalEnd(source, i), commentEnd(source, i));
    if (skip > i) {
      i = skip;
      continue;
    }
    if (source.startsWith(opener, i) && !/[\w.:]/.test(source[i - 1] ?? "")) {
      const line = source.slice(0, i).split("\n").length;
      const { args, end } = callArguments(source, i + opener.length - 1);
      calls.push({ line, args });
      i = end;
      continue;
    }
    i++;
  }
  return calls;
}

/** The key a first argument gives as a string literal, or null. */
const keyOf = (arg) => /^"([\w.]+)"$/.exec(arg ?? "")?.[1] ?? null;

/** The tr! calls of a Rust source: { line, key, args } with `key` null when the first argument is not a string literal. */
export function trCalls(source) {
  return callsOf(source, "tr!(").map(({ line, args }) => ({
    line,
    key: keyOf(args[0]),
    args: args.slice(1).map((a) => /^(\w+)\s*=/.exec(a)?.[1] ?? a),
  }));
}

/** The Texts.get calls of a Java source: { line, key, args }, the names being every other argument after the key. */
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

/** The files ending in `extension` under `dir`, relative to `repo` and sorted; none when `dir` does not exist. */
function filesUnder(repo, dir, extension) {
  const files = [];
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(extension)) files.push(path.relative(repo, full).split(path.sep).join("/"));
    }
  };
  try {
    walk(path.join(repo, dir));
  } catch {}
  return files.sort();
}

/** The Rust files of the crates under `ext` (ntv-i18n defines tr! and calls none), relative to `repo`. */
export function rustSources(repo) {
  return readdirSync(path.join(repo, "ext"), { withFileTypes: true })
    .filter((crate) => crate.isDirectory() && crate.name !== "ntv-i18n")
    .flatMap((crate) => filesUnder(repo, `ext/${crate.name}/src`, ".rs"));
}

/** The areas of locales/ ntv-player builds in, which it hands to Java. */
function javaAreas(repo) {
  const source = readFileSync(path.join(repo, "ext", "ntv-player", "src", "i18n.rs"), "utf8");
  return new Set([...source.matchAll(/locales\/(\w+)\.json/g)].map((m) => m[1]));
}

/**
 * Problems of the native code's calls against `keys` (readTranslations' map): unknown keys, keys that are not literals, other
 * arguments, and Java keys outside the areas ntv-player hands over; with the number of calls in each language.
 */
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
      if (call.key && !areas.has(area)) problems.push(`${file}:${call.line}: ${call.key} is in ${area}, which ntv-player does not hand to Java (src/i18n.rs)`);
    }
  }
  return { problems, rust, java };
}
