// Finds the texts the Rust crates read: their tr!("key", name = value, …) calls (ntv-i18n), with each call's key and argument names,
// so tools/locales.mjs can check them against locales/ as tsc checks the TS side's t() (the keys are literals for this).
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

/** The tr! calls of a Rust source: { line, key, args } with `key` null when the first argument is not a string literal. */
export function trCalls(source) {
  const calls = [];
  for (let i = 0; i < source.length; ) {
    const skip = Math.max(literalEnd(source, i), commentEnd(source, i));
    if (skip > i) {
      i = skip;
      continue;
    }
    if (source.startsWith("tr!(", i) && !/[\w:]/.test(source[i - 1] ?? "")) {
      const line = source.slice(0, i).split("\n").length;
      const { args, end } = callArguments(source, i + 3);
      const key = /^"([\w.]+)"$/.exec(args[0] ?? "")?.[1] ?? null;
      const names = args.slice(1).map((a) => /^(\w+)\s*=/.exec(a)?.[1] ?? a);
      calls.push({ line, key, args: names });
      i = end;
      continue;
    }
    i++;
  }
  return calls;
}

/** The Rust files of the crates under `ext` (ntv-i18n defines tr! and calls none), relative to `repo`. */
export function rustSources(repo) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".rs")) files.push(full);
    }
  };
  for (const crate of readdirSync(path.join(repo, "ext"), { withFileTypes: true })) {
    const src = path.join(repo, "ext", crate.name, "src");
    if (crate.isDirectory() && crate.name !== "ntv-i18n") {
      try {
        walk(src);
      } catch {}
    }
  }
  return files.map((f) => path.relative(repo, f).split(path.sep).join("/")).sort();
}

/** Problems of the crates' tr! calls against `keys` (readTranslations' map): unknown keys, keys that are not literals, other arguments. */
export function checkRustTexts(repo, keys) {
  const problems = [];
  let count = 0;
  for (const file of rustSources(repo)) {
    for (const call of trCalls(readFileSync(path.join(repo, file), "utf8"))) {
      count++;
      const at = `${file}:${call.line}`;
      if (!call.key) {
        problems.push(`${at}: tr! takes the key as a string literal`);
        continue;
      }
      const entry = keys.get(call.key);
      if (!entry) {
        problems.push(`${at}: ${call.key} is not in locales/`);
        continue;
      }
      const given = [...new Set(call.args)].sort().join(",");
      const wanted = entry.args.join(",");
      if (given !== wanted) problems.push(`${at}: ${call.key} takes ${wanted || "no arguments"}, given ${given || "none"}`);
    }
  }
  return { problems, count };
}
