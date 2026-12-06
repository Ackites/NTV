// The checks that are about a plugin being correct rather than about the manifest parsing:
// what `ntvp check` reports beyond "the manifest is valid".
//
// These read the built bundle as text, so they hold for TypeScript sources too (the bundle is what
// the app runs). They are deliberately syntactic and conservative: a finding is a real mistake, a
// miss is left to the device. The host refuses an undeclared host at runtime, so the point here is
// to say so before publishing rather than after a user's first failed call.
import { CAPABILITIES } from "./manifest.mjs";

/** A finding: `level` is "error" (fails the check) or "warning". */
const error = (message) => ({ level: "error", message });
const warning = (message) => ({ level: "warning", message });

/** The keywords a regular expression may follow (after any other word a `/` divides). */
const BEFORE_REGEX = new Set([
  "return", "typeof", "case", "in", "of", "new", "delete", "void", "instanceof", "do", "else", "yield", "await",
]);

/**
 * One pass over the code, dropping comments; `keepLiterals` decides whether the contents of string,
 * template and regular expression literals survive.
 *
 * Both modes are needed: the parsers of the exports want the literals gone (a `"export { x }"`
 * inside a string is not an export), while the host check wants them kept (every URL a plugin
 * requests sits in a string) and only the comments gone (a URL in a comment is documentation, and
 * the manifest's own `@hosts` lines are comments).
 *
 * Regular expressions have to be recognized either way, or the quotes inside a character class
 * (`/['"]/`) would be taken for the start of a string and swallow the real code after them.
 */
function scan(code, keepLiterals) {
  let out = "";
  let state = "code";
  let quote = "";
  // Whether a `/` here would divide: after a value (a word that is not a keyword below, a number,
  // `)`, `]`, or a literal just closed). Anywhere else it starts a regular expression.
  let afterValue = false;
  // The identifier being read, to tell `x /` (divides) from `return /` (a regex)
  let word = "";
  /** Inside a literal: emitted only when the literals are kept. */
  const literal = (text) => {
    if (keepLiterals) out += text;
  };
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    const next = code[i + 1];
    switch (state) {
      case "code":
        if (c === "/" && next === "/") {
          state = "line";
          i++;
        } else if (c === "/" && next === "*") {
          state = "block";
          i++;
        } else if (c === "/" && !afterValue) {
          state = "regex";
          literal(c);
        } else if (c === '"' || c === "'" || c === "`") {
          state = "string";
          quote = c;
          out += c;
        } else {
          out += c;
          if (/[\w$]/.test(c)) {
            word += c;
            afterValue = !BEFORE_REGEX.has(word);
          } else {
            word = "";
            if (!/\s/.test(c)) afterValue = c === ")" || c === "]";
          }
        }
        break;
      case "line":
        if (c === "\n") {
          state = "code";
          out += c;
        }
        break;
      case "block":
        if (c === "*" && next === "/") {
          state = "code";
          i++;
        } else if (c === "\n") out += c;
        break;
      case "string":
        if (c === "\\") {
          literal(c + (next ?? ""));
          i++;
        } else if (c === quote) {
          state = "code";
          out += c;
          afterValue = true;
          word = "";
        } else if (c === "\n") out += c;
        else literal(c);
        break;
      case "regex":
        // A character class may hold an unescaped `/`, so brackets are tracked
        if (c === "\\") {
          literal(c + (next ?? ""));
          i++;
        } else if (c === "[") {
          quote = "[";
          literal(c);
        } else if (c === "]") {
          quote = "";
          literal(c);
        } else if (c === "/" && quote !== "[") {
          state = "code";
          quote = "";
          afterValue = true;
          word = "";
          literal(c);
        } else if (c === "\n") {
          // A newline cannot occur in a regex: it was division after all
          state = "code";
          quote = "";
          out += c;
        } else literal(c);
        break;
    }
  }
  return out;
}

/** The code with comments and the contents of every literal gone. */
export const stripLiterals = (code) => scan(code, false);

/** The code with only the comments gone, so the URLs inside strings are still there. */
export const stripComments = (code) => scan(code, true);

/**
 * The hosts of the http(s) URLs written literally in the code. Only full literal URLs count: a URL
 * built from pieces (`` `https://${host}/` ``) cannot be read statically and is skipped, which is
 * why an undeclared host is a warning, not an error.
 */
export function literalHosts(code) {
  const hosts = new Set();
  for (const m of code.matchAll(/https?:\/\/([A-Za-z0-9._-]+)/g)) {
    const host = m[1].toLowerCase();
    // A placeholder of a template literal right after the scheme leaves nothing to check
    if (host && !host.endsWith(".") && host.includes(".")) hosts.add(host);
  }
  return [...hosts];
}

/** Whether `@hosts` (as the manifest writes them) allows `host`: the host itself or any subdomain. */
export function hostAllowed(declared, host) {
  return declared.some((pattern) => {
    const p = pattern.startsWith("*.") ? pattern.slice(2) : pattern;
    return p === "*" || host === p || host.endsWith("." + p);
  });
}

/**
 * The extension point objects a bundle exports and their function names, read from the ESM export
 * statements esbuild emits plus plain `export const x = {...}` / `export function x` forms.
 */
export function exportedNames(code) {
  const names = new Set();
  const stripped = stripLiterals(code);
  // export { a, b as c }
  for (const m of stripped.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(",")) {
      const as = /\bas\s+([A-Za-z_$][\w$]*)\s*$/.exec(part.trim());
      const plain = /^([A-Za-z_$][\w$]*)$/.exec(part.trim());
      if (as) names.add(as[1]);
      else if (plain) names.add(plain[1]);
    }
  }
  // export const x = ... / export function x
  for (const m of stripped.matchAll(/export\s+(?:const|let|var|function|async\s+function)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(m[1]);
  }
  return [...names];
}

/**
 * The function names an extension point's exported object holds, when it is an object literal of
 * the shape plugins write — shorthand (`{ search, detail }`), pairs (`{ search: find }`) and methods
 * (`{ async search(k, p) {} }`). Null when it cannot be read statically, so nothing is claimed
 * about it (a plugin may build the object some other way).
 */
export function objectKeys(code, name) {
  const stripped = stripLiterals(code);
  const at = new RegExp(`(?:export\\s+)?(?:const|let|var)\\s+${name}\\s*=\\s*\\{`).exec(stripped);
  if (!at) return null;
  const open = at.index + at[0].length - 1;
  const keys = [];
  // Depth 1 is the object's own level; a key is an identifier there that follows `{` or `,` and is
  // itself followed by `:`, `(` (a method) or `,` / `}` (shorthand)
  let depth = 0;
  let expectKey = false;
  for (let i = open; i < stripped.length; i++) {
    const c = stripped[i];
    if (c === "{" || c === "(" || c === "[") {
      depth++;
      if (depth === 1) expectKey = true;
      continue;
    }
    if (c === "}" || c === ")" || c === "]") {
      depth--;
      if (depth === 0) return keys;
      continue;
    }
    if (depth !== 1) continue;
    if (c === ",") {
      expectKey = true;
      continue;
    }
    if (/\s/.test(c)) continue;
    if (!expectKey) continue;
    // A spread or a computed key tells us nothing about the names
    if (c === "." || c === "*") {
      expectKey = false;
      continue;
    }
    const rest = stripped.slice(i);
    // `async name(`, `get name(`, `set name(`: the modifier is not the key
    const word = /^([A-Za-z_$][\w$]*)\s*/.exec(rest);
    if (!word) {
      expectKey = false;
      continue;
    }
    let key = word[1];
    let after = rest.slice(word[0].length);
    if (["async", "get", "set"].includes(key)) {
      const next = /^([A-Za-z_$][\w$]*)\s*/.exec(after);
      // `async,` is a shorthand key of its own; `async foo(` makes foo the key
      if (next && /^[:(]/.test(after.slice(next[0].length))) {
        key = next[1];
        after = after.slice(next[0].length);
      }
    }
    if (/^[:(,}]/.test(after)) keys.push(key);
    expectKey = false;
    // Continue after the name: the value is scanned by the loop (its braces raise the depth)
    i += word[0].length - 1;
  }
  return null;
}

/** The functions the host calls on each extension point: the ones it needs, and all it may call. */
const NEEDED = {
  catalog: ["home", "list", "detail", "search"],
  source: ["search", "detail"],
  resolver: ["resolve"],
  theme: ["get"],
};
const OPTIONAL = {
  catalog: ["related"],
  source: ["validate", "resolve", "browse"],
  resolver: [],
  theme: [],
};

/**
 * Checks a built plugin: the manifest against the code.
 * @param {object} manifest the parsed manifest
 * @param {string} code the built bundle
 * @returns {{ level: "error" | "warning", message: string }[]}
 */
export function lint(manifest, code) {
  const findings = [];
  const exported = exportedNames(code);

  // Every declared extension point is exported, with the functions the host needs
  for (const capability of manifest.provides) {
    if (!exported.includes(capability)) {
      findings.push(
        error(`@provides declares ${capability} but the plugin exports no ${capability} object`),
      );
      continue;
    }
    const keys = objectKeys(code, capability);
    if (!keys) continue;
    const missing = NEEDED[capability].filter((f) => !keys.includes(f));
    if (missing.length > 0) {
      findings.push(error(`${capability} exports no ${missing.map((f) => `${capability}.${f}`).join(", ")}`));
    }
    const known = [...NEEDED[capability], ...OPTIONAL[capability]];
    for (const key of keys) {
      if (!known.includes(key)) {
        findings.push(warning(`${capability}.${key} is not a function the host calls (a typo?)`));
      }
    }
  }

  // An exported extension point that the manifest does not declare is never called
  for (const name of exported) {
    if (CAPABILITIES.includes(name) && !manifest.provides.includes(name)) {
      findings.push(error(`the plugin exports ${name} but @provides does not declare it`));
    }
  }

  // Hosts: the literal URLs against @hosts, and @hosts against the code. Comments are stripped
  // first, so the manifest's own @hosts lines and the explanatory comments do not count as usage.
  const used = literalHosts(stripComments(code));
  const declared = manifest.hosts;
  if (declared.length === 0 && used.length > 0) {
    findings.push(error(`the plugin requests ${used[0]} but declares no @hosts, so it cannot go online`));
  } else {
    for (const host of used) {
      if (!hostAllowed(declared, host)) {
        findings.push(warning(`${host} is requested in the code but not declared in @hosts`));
      }
    }
  }
  if (declared.includes("*")) {
    // `*` is what a plugin whose address the user fills in needs (WebDAV, a self-hosted service):
    // with a url config item the hosts are not known in advance, so it is not worth a warning
    const userAddress = [...manifest.settings, ...manifest.fields].some((f) => f.kind === "url");
    if (!userAddress) {
      findings.push(
        warning('@hosts * makes the app say "can access: any host": declare the hosts instead where they are known'),
      );
    }
  } else {
    for (const pattern of declared) {
      const p = pattern.startsWith("*.") ? pattern.slice(2) : pattern;
      // A host a resolver matches is fetched through the URL it is handed, not through a literal
      const matched = (manifest.matches ?? []).some((m) => (m.startsWith("*.") ? m.slice(2) : m) === p);
      if (!matched && !used.some((h) => h === p || h.endsWith("." + p))) {
        findings.push(warning(`@hosts declares ${pattern}, which no URL in the code uses`));
      }
    }
  }

  // A login needs the two functions the host polls
  if (manifest.login) {
    const keys = objectKeys(code, "login");
    if (!exported.includes("login")) {
      findings.push(error("@login is declared but the plugin exports no login object"));
    } else if (keys) {
      const missing = ["start", "poll"].filter((f) => !keys.includes(f));
      if (missing.length > 0) findings.push(error(`login exports no ${missing.map((f) => `login.${f}`).join(", ")}`));
    }
  }

  // A plugin-level setting is tested by the top-level validate()
  if (manifest.settings.length > 0 && !exported.includes("validate")) {
    findings.push(
      warning("the plugin has @setting items but exports no validate(): its page cannot test the connection"),
    );
  }
  return findings;
}
