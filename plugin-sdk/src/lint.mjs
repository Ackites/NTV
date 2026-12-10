// Static checks of a built plugin bundle: manifest declarations vs exported objects and host URLs.
// Findings are deliberately conservative: a finding is a real mistake, a miss is left to the host.
import { CAPABILITIES } from "./manifest.mjs";

const error = (message) => ({ level: "error", message });
const warning = (message) => ({ level: "warning", message });

/** Keywords a regular expression literal may follow (after any other identifier, `/` divides). */
const BEFORE_REGEX = new Set([
  "return", "typeof", "case", "in", "of", "new", "delete", "void", "instanceof", "do", "else", "yield", "await",
]);

// Tokenizes comments, string/template literals, identifiers, whitespace, or single punctuation chars.
const TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|(["'`])(?:\\[\s\S]|(?!\1)[^\\])*(?:\1|$)|[\w$]+|\s+|./gy;
const REGEX_LIT = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n])*\//y;
const KEY_RE = /(?:(?:async|get|set)\s+(?=[A-Za-z_$][\w$]*\s*[:(]))?([A-Za-z_$][\w$]*)(?=\s*[:(,}])/y;

/**
 * Drops comments and optionally blanks string, template and regex literal contents while keeping
 * line breaks intact. Regex literals are recognized so quotes inside `/['"]/` do not open strings.
 */
function scan(code, keepLiterals) {
  let out = "";
  let afterValue = false;
  TOKEN.lastIndex = 0;
  for (let m; (m = TOKEN.exec(code)); ) {
    const tok = m[0];
    if (tok.startsWith("//")) continue;
    if (tok.startsWith("/*")) {
      out += tok.replace(/[^\n]/g, "");
      continue;
    }
    if (m[1]) {
      out += keepLiterals ? tok : m[1] + tok.slice(1, -1).replace(/[^\n]/g, "") + m[1];
      afterValue = true;
      continue;
    }
    if (tok === "/" && !afterValue) {
      REGEX_LIT.lastIndex = m.index;
      const rx = REGEX_LIT.exec(code);
      if (rx) {
        if (keepLiterals) out += rx[0];
        TOKEN.lastIndex = REGEX_LIT.lastIndex;
        afterValue = true;
        continue;
      }
    }
    out += tok;
    if (/^[\w$]/.test(tok)) afterValue = !BEFORE_REGEX.has(tok);
    else if (!/^\s/.test(tok)) afterValue = tok === ")" || tok === "]";
  }
  return out;
}

/** The code with comments and the contents of every literal gone. */
export const stripLiterals = (code) => scan(code, false);

/** The code with only the comments gone, so the URLs inside strings are still there. */
export const stripComments = (code) => scan(code, true);

const stripWildcard = (pattern) => (pattern.startsWith("*.") ? pattern.slice(2) : pattern);

/** Hosts of literal http(s) URLs written in the code (template-built URLs are skipped). */
export function literalHosts(code) {
  const hosts = new Set();
  for (const m of code.matchAll(/https?:\/\/([A-Za-z0-9._-]+)/g)) {
    const host = m[1].toLowerCase();
    if (host && !host.endsWith(".") && host.includes(".")) hosts.add(host);
  }
  return [...hosts];
}

/** Whether `@hosts` allows `host`: the host itself or any subdomain. */
export function hostAllowed(declared, host) {
  return declared.some((pattern) => {
    const p = stripWildcard(pattern);
    return p === "*" || host === p || host.endsWith("." + p);
  });
}

/** Top-level exported names from ESM export lists and `export const|let|var|function` statements. */
export function exportedNames(code) {
  const names = new Set();
  const stripped = stripLiterals(code);
  for (const m of stripped.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(",")) {
      const trimmed = part.trim();
      const name = /\bas\s+([A-Za-z_$][\w$]*)\s*$/.exec(trimmed)?.[1] ?? /^([A-Za-z_$][\w$]*)$/.exec(trimmed)?.[1];
      if (name) names.add(name);
    }
  }
  for (const m of stripped.matchAll(/export\s+(?:const|let|var|function|async\s+function)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(m[1]);
  }
  return [...names];
}

/**
 * Static property names of an object literal assigned to `name` (shorthand, pairs, methods,
 * `async`/`get`/`set` modifiers), or null when not an object literal.
 */
export function objectKeys(code, name) {
  const stripped = stripLiterals(code);
  const at = new RegExp(`(?:export\\s+)?(?:const|let|var)\\s+${name}\\s*=\\s*\\{`).exec(stripped);
  if (!at) return null;
  const keys = [];
  let depth = 1;
  let expectKey = true;
  for (let i = at.index + at[0].length; i < stripped.length; i++) {
    const c = stripped[i];
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (--depth === 0) return keys;
    } else if (depth === 1) {
      if (c === ",") expectKey = true;
      else if (expectKey && !/\s/.test(c)) {
        KEY_RE.lastIndex = i;
        const m = KEY_RE.exec(stripped);
        if (m) {
          keys.push(m[1]);
          i = KEY_RE.lastIndex - 1;
        }
        expectKey = false;
      }
    }
  }
  return null;
}

/** Required and optional host methods per extension point. */
const METHODS = {
  catalog: { needed: ["home", "list", "detail", "search"], optional: ["related"] },
  source: { needed: ["search", "detail"], optional: ["validate", "resolve", "browse"] },
  resolver: { needed: ["resolve"], optional: [] },
  theme: { needed: ["get"], optional: [] },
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

  // Every declared extension point must be exported with its required functions
  for (const capability of manifest.provides) {
    if (!exported.includes(capability)) {
      findings.push(error(`@provides declares ${capability} but the plugin exports no ${capability} object`));
      continue;
    }
    const keys = objectKeys(code, capability);
    if (!keys) continue;
    const { needed, optional } = METHODS[capability];
    const missing = needed.filter((f) => !keys.includes(f));
    if (missing.length > 0) {
      findings.push(error(`${capability} exports no ${missing.map((f) => `${capability}.${f}`).join(", ")}`));
    }
    const known = [...needed, ...optional];
    for (const key of keys) {
      if (!known.includes(key)) {
        findings.push(warning(`${capability}.${key} is not a function the host calls (a typo?)`));
      }
    }
  }

  for (const name of exported) {
    if (CAPABILITIES.includes(name) && !manifest.provides.includes(name)) {
      findings.push(error(`the plugin exports ${name} but @provides does not declare it`));
    }
  }

  // Strip comments before scanning URLs so docs and manifest @hosts lines do not count as requests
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
    // Plugins with a user-supplied url config item (e.g. WebDAV) legitimately need `@hosts *`
    const userAddress = [...manifest.settings, ...manifest.fields].some((f) => f.kind === "url");
    if (!userAddress) {
      findings.push(
        warning('@hosts * makes the app say "can access: any host": declare the hosts instead where they are known'),
      );
    }
  } else {
    // Hosts matched by a resolver arrive at runtime via the URL passed to resolve(), not as literals
    const matchedHosts = new Set((manifest.matches ?? []).map(stripWildcard));
    for (const pattern of declared) {
      const p = stripWildcard(pattern);
      if (!matchedHosts.has(p) && !used.some((h) => h === p || h.endsWith("." + p))) {
        findings.push(warning(`@hosts declares ${pattern}, which no URL in the code uses`));
      }
    }
  }

  if (manifest.login) {
    const keys = objectKeys(code, "login");
    if (!exported.includes("login")) {
      findings.push(error("@login is declared but the plugin exports no login object"));
    } else if (keys) {
      const missing = ["start", "poll"].filter((f) => !keys.includes(f));
      if (missing.length > 0) {
        findings.push(error(`login exports no ${missing.map((f) => `login.${f}`).join(", ")}`));
      }
    }
  }

  if (manifest.settings.length > 0 && !exported.includes("validate")) {
    findings.push(
      warning("the plugin has @setting items but exports no validate(): its page cannot test the connection"),
    );
  }
  return findings;
}
