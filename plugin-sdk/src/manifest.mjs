// Reading and validating the `// ==NTVPlugin==` declaration block, in JavaScript.
//
// The host (ext/ntv-native/src/domain/plugin.rs) owns these rules: this is a mirror of them, so
// `ntvp build` and `ntvp check` validate a manifest without the engine binary and without a Rust
// toolchain. The messages are the English ones of locales/manifest.json, word for word.
//
// Drift is caught by a test, not avoided by indirection: test/manifest-conformance.test.mjs runs a
// corpus of manifests through this mirror and through the engine (`ntv-plugin <file> manifest`) and
// asserts both agree, in CI where the engine is available.
import { CliError } from "./util.mjs";

/** The plugin API version this SDK speaks; the manifest's `@api` must equal it. */
export const API_VERSION = 2;

/** The extension points a plugin can provide (`@provides`). */
export const CAPABILITIES = ["catalog", "source", "resolver", "theme"];

/** The config item types (`@setting`, `@field`). */
const KINDS = ["text", "secret", "url", "bool", "select"];

/** Text-like types: they take an input, so they may be optional (`url?`). */
const TEXTUAL = ["text", "secret", "url"];

/** The manifest keys that can carry a language tag (`@name:en`). */
const TRANSLATABLE = ["name", "description", "setting", "field", "option"];

const BEGIN = "==NTVPlugin==";
const END = "==/NTVPlugin==";

/**
 * Why a manifest is invalid: the reason, as the app shows it after "Invalid plugin manifest: ".
 * A {@link CliError}, so every command reports it as the one line it is rather than a stack: an
 * invalid manifest is the ordinary mistake, not a defect in the SDK.
 */
export class ManifestError extends CliError {}

const invalid = (reason) => {
  throw new ManifestError(reason);
};

/** The text of a `// text` line, or null when the line is not a comment. */
const comment = (line) => {
  const trimmed = line.trim();
  return trimmed.startsWith("//") ? trimmed.slice(2).trim() : null;
};

/** The lines of a source as Rust's `str::lines` gives them: no empty line after a final newline. */
const sourceLines = (source) => {
  const lines = source.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

/** A config item name: starts with a letter, then letters, digits and `_`. */
const validName = (name) => /^[A-Za-z][A-Za-z0-9_]*$/.test(name);

/** A language tag after a key's colon: 2 or 3 letters, then `-` and letters or digits (`en`, `zh-Hant`). */
const languageTag = (tag) => /^[A-Za-z]{2,3}(-[A-Za-z0-9]+)*$/.test(tag);

/** Splits at the first run of whitespace: `["name", "the rest"]`. */
const splitFirst = (text) => {
  const at = text.search(/\s/);
  return at < 0 ? [text, ""] : [text.slice(0, at), text.slice(at).trim()];
};

/** ASCII lowercase, as Rust's `to_ascii_lowercase` (other letters are left alone). */
const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** Space separated hosts, lowercased. */
const domains = (value) => value.split(/\s+/).filter(Boolean).map(asciiLower);

/**
 * Splits a value into its first two columns and the rest: whitespace runs separate them, so columns
 * may be aligned with several spaces, while the third keeps its own spacing (a label of several words).
 */
const columns = (value) => {
  const [first, afterFirst] = splitFirst(value.trimStart());
  const [second, rest] = splitFirst(afterFirst);
  return [first, second, rest];
};

/**
 * The raw declaration block of a plugin source: its text (the `// ==NTVPlugin==` lines, including
 * both markers) and where it sits. Null when there is no block, so callers can tell "no block at
 * all" from "a block with a mistake in it".
 */
export function findBlock(source) {
  const lines = sourceLines(source);
  const start = lines.findIndex((l) => comment(l) === BEGIN);
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && comment(l) === END);
  if (end < 0) return { text: lines.slice(start).join("\n"), start, end: lines.length - 1, closed: false };
  return { text: lines.slice(start, end + 1).join("\n"), start, end, closed: true };
}

/** Reads `name type[?] label`; `what` is the manifest field being read, named in the messages. */
function parseField(value, what) {
  let [name, kind, label] = columns(value);
  if (!validName(name)) invalid(`${what}: a name starts with a letter and holds letters, digits and _`);
  const optional = kind.endsWith("?");
  if (optional) kind = kind.slice(0, -1);
  if (!KINDS.includes(kind)) invalid(`${what} ${name}: the type should be text, secret, url, bool or select`);
  if (optional && !TEXTUAL.includes(kind)) {
    invalid(`${what} ${name}: bool and select always have a default and cannot take ?`);
  }
  return { name, kind, label: label || name, optional, options: [] };
}

/** Reads one `@option name value label` line into the item name and the choice. */
function parseOption(value) {
  const [name, option, label] = columns(value);
  if (!validName(name) || !option) invalid("@option is written “setting value label”");
  return [name, { value: option, label: label || option }];
}

/** Attaches the choices read to the `select` items of the same name and checks every `select` has some. */
function attachOptions(fields, options) {
  for (const [name, option] of options) {
    const field = fields.find((f) => f.name === name);
    if (!field) invalid(`@option ${name}: no such setting`);
    if (field.kind !== "select") invalid(`@option ${name}: only select settings have options`);
    if (field.options.some((o) => o.value === option.value)) {
      invalid(`@option ${name}: the option “${option.value}” appears twice`);
    }
    field.options.push(option);
  }
  const empty = fields.find((f) => f.kind === "select" && f.options.length === 0);
  if (empty) invalid(`The select setting ${empty.name} declares its options with @option`);
}

/** What is accumulated line by line while reading the block. */
function draft() {
  return {
    id: "",
    name: "",
    version: null,
    api: null,
    provides: [],
    description: null,
    hosts: [],
    imageReferer: null,
    settings: [],
    fields: [],
    options: [],
    matches: [],
    login: null,
    translations: new Map(),
  };
}

/** Records one `@key value` line; unknown keys are left for a later API version. */
function set(d, key, value) {
  if (key.includes(":")) {
    const at = key.indexOf(":");
    return translate(d, key.slice(0, at), key.slice(at + 1), value);
  }
  const positive = (what) => {
    // Rust's u32 parsing: digits with an optional leading +
    if (!/^\+?\d+$/.test(value) || Number(value) <= 0 || Number(value) > 0xffffffff) {
      invalid(`${what} should be a positive integer`);
    }
    return Number(value);
  };
  switch (key) {
    case "id":
      d.id = value;
      break;
    case "name":
      d.name = value;
      break;
    case "version":
      d.version = positive("@version");
      break;
    case "api":
      d.api = positive("@api");
      break;
    case "provides":
      for (const word of value.split(/\s+/).filter(Boolean)) {
        if (!CAPABILITIES.includes(word)) invalid(`@provides does not know “${word}”`);
        if (!d.provides.includes(word)) d.provides.push(word);
      }
      break;
    case "description":
      d.description = value || null;
      break;
    case "hosts":
      d.hosts.push(...domains(value));
      break;
    case "imageReferer":
      d.imageReferer = value || null;
      break;
    case "setting":
      d.settings.push(parseField(value, "@setting"));
      break;
    case "field":
      d.fields.push(parseField(value, "@field"));
      break;
    case "option":
      d.options.push(parseOption(value));
      break;
    case "match":
      d.matches.push(...domains(value));
      break;
    case "login": {
      const words = value.split(/\s+/).filter(Boolean);
      const kind = words[0] ?? "";
      if (kind !== "qrcode") invalid(`@login does not know “${kind}” (only qrcode)`);
      if (!words[1]) invalid("@login names the setting the credentials go in: @login qrcode name");
      d.login = { kind, field: words[1] };
      break;
    }
    default:
      break;
  }
}

/** Records one `@key:language value` line, a text in another language. */
function translate(d, key, language, value) {
  if (!TRANSLATABLE.includes(key)) return;
  if (!languageTag(language)) invalid(`Not a language tag: @${key}:${language}`);
  const tag = asciiLower(language);
  if (!d.translations.has(tag)) {
    d.translations.set(tag, { name: null, description: null, labels: [], options: [] });
  }
  const t = d.translations.get(tag);
  const text = value || null;
  if (key === "name") t.name = text;
  else if (key === "description") t.description = text;
  else if (key === "option") {
    const [name, option] = parseOption(value);
    t.options.push([name, option.value, option.label]);
  } else {
    const [name, label] = splitFirst(value);
    if (!validName(name) || !label) invalid(`@${key}:${language} is written “name label”`);
    t.labels.push([key === "setting" ? "setting" : "field", name, label]);
  }
}

/** Checks everything that needs the whole block and returns the manifest. */
function finish(d) {
  if (!d.id || !/^[a-z0-9\-_.]+$/.test(d.id)) invalid("@id should be lowercase letters, digits, -, _ and .");
  if (!d.name) invalid("No @name");
  if (d.version === null) invalid("No @version (a positive integer)");
  if (d.api === null) invalid("No @api (the plugin API version)");
  if (d.api > API_VERSION) {
    invalid(`The plugin needs API version ${d.api} and the app supports up to ${API_VERSION}: update the app`);
  }
  if (d.api < API_VERSION) {
    invalid(`The plugin uses the old API version ${d.api} and the app needs ${API_VERSION}: update the plugin`);
  }
  if (d.provides.length === 0) invalid("No @provides (catalog, source, resolver or theme)");
  if (d.imageReferer && !/^https?:\/\//.test(d.imageReferer)) invalid("@imageReferer should be an http(s) address");
  if (d.fields.length > 0 && !d.provides.includes("source")) invalid("@field is only for plugins providing source");
  if (d.provides.includes("resolver") && d.matches.length === 0) {
    invalid("A plugin providing resolver declares the addresses it resolves with @match");
  }
  let login = null;
  if (d.login) {
    const inSettings = d.settings.find((f) => f.name === d.login.field);
    const inFields = d.fields.find((f) => f.name === d.login.field);
    const found = inSettings ?? inFields;
    if (!found) invalid(`@login: no setting “${d.login.field}”`);
    if (!TEXTUAL.includes(found.kind)) {
      invalid(`@login: the setting “${d.login.field}” should be textual (text, secret, url)`);
    }
    login = { kind: d.login.kind, field: d.login.field, level: inSettings ? "plugin" : "instance" };
  }
  const names = [...d.settings, ...d.fields].map((f) => f.name).sort();
  const duplicate = names.find((n, i) => i > 0 && names[i - 1] === n);
  if (duplicate) invalid(`The setting “${duplicate}” appears twice`);
  // Names are unique, so every choice attaches to exactly one item: both levels are merged to
  // attach them, then split apart again
  const all = [...d.settings, ...d.fields];
  attachOptions(all, d.options);
  const settings = all.slice(0, d.settings.length);
  const fields = all.slice(d.settings.length);
  // Every translated label and choice names an item (of its level) and a choice that exist
  for (const [language, t] of d.translations) {
    for (const [level, name] of t.labels) {
      const items = level === "setting" ? settings : fields;
      if (!items.some((f) => f.name === name)) invalid(`@${level}:${language} ${name}: no such item`);
    }
    for (const [name, value] of t.options) {
      const item = all.find((f) => f.name === name);
      if (!item?.options.some((o) => o.value === value)) {
        invalid(`@option:${language} ${name} ${value}: no such choice`);
      }
    }
  }
  return {
    manifest: {
      id: d.id,
      name: d.name,
      version: d.version,
      api: d.api,
      provides: d.provides,
      description: d.description,
      hosts: d.hosts,
      imageReferer: d.imageReferer,
      settings,
      fields,
      matches: d.matches,
      login,
    },
    translations: d.translations,
  };
}

/** Puts a language's texts in place of the unsuffixed lines'. */
function localize(manifest, t) {
  if (t.name) manifest.name = t.name;
  if (t.description) manifest.description = t.description;
  for (const [level, name, label] of t.labels) {
    const item = (level === "setting" ? manifest.settings : manifest.fields).find((f) => f.name === name);
    if (item) item.label = label;
  }
  for (const [name, value, label] of t.options) {
    const option = [...manifest.settings, ...manifest.fields]
      .find((f) => f.name === name)
      ?.options.find((o) => o.value === value);
    if (option) option.label = label;
  }
}

/**
 * Reads the manifest out of a plugin's source and validates it; throws a {@link ManifestError} whose
 * message is the reason the app shows. With `language` (a tag such as `en` or `zh-CN`) the texts are
 * those of its suffixed lines, falling back to a shorter tag of it and then to the unsuffixed lines.
 */
export function parseManifest(source, language) {
  const lines = sourceLines(source);
  const start = lines.findIndex((l) => comment(l) === BEGIN);
  if (start < 0) invalid("No // ==NTVPlugin== block");
  const d = draft();
  let closed = false;
  for (const line of lines.slice(start + 1)) {
    const text = comment(line);
    if (text === null) invalid("The block may only hold // comment lines");
    if (text === END) {
      closed = true;
      break;
    }
    if (!text.startsWith("@")) continue;
    const [key, value] = splitFirst(text.slice(1));
    set(d, key, value);
  }
  if (!closed) invalid("No // ==/NTVPlugin== end line");
  const { manifest, translations } = finish(d);
  if (language) {
    let tag = asciiLower(language);
    while (tag) {
      const t = translations.get(tag);
      if (t) {
        localize(manifest, t);
        break;
      }
      const dash = tag.lastIndexOf("-");
      tag = dash < 0 ? "" : tag.slice(0, dash);
    }
  }
  return manifest;
}

/** The language tags a manifest carries suffixed lines for, in order. */
export function manifestLanguages(source) {
  const block = findBlock(source);
  if (!block) return [];
  const tags = new Set();
  for (const line of block.text.split("\n")) {
    const text = comment(line);
    const match = text && /^@([A-Za-z]+):([A-Za-z0-9-]+)\s/.exec(text);
    if (match && TRANSLATABLE.includes(match[1])) tags.add(match[2].toLowerCase());
  }
  return [...tags];
}
