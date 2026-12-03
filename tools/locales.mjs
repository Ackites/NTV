// Checks the app's translations in locales/ for what nsh does not: nsh generates their keys and %{name} arguments for TSX
// (.nsh/types/nsh/translations.d.ts, which types lib/i18n's t(), so nsh check rejects an unknown key or a missing argument), while this
// checks that the texts are complete and agree. The Rust crates read the same files with tr! (ntv-i18n) and the player's Java with
// Texts.get: each call's key and argument names are checked here too (lib/native-texts.mjs).
//
// The files: locales/<area>.json in rust-i18n's `_version: 2` form, each key followed by its text in every language:
//   { "_version": 2, "mine.title": { "en": "Mine", "zh": "我的" } }
// Rules checked: every key starts with its file's area (`mine.` in mine.json) and appears once; every key has a text in each of LANGUAGES
// and nothing else; the texts of one key use the same %{name} arguments; a plural pair (`x.one` / `x.other`) is complete and takes no
// argument but %{count}.
//
// Usage: node tools/locales.mjs   (CI runs it)
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isMain, main, repo } from "./lib/run.mjs";
import { checkNativeTexts } from "./lib/native-texts.mjs";

/** The languages of the app's texts. */
export const LANGUAGES = ["en", "zh"];
const DIR = path.join(repo, "locales");

/** The %{name} arguments of a text, sorted. */
const argumentsOf = (text) => [...new Set([...text.matchAll(/%\{(\w+)\}/g)].map((m) => m[1]))].sort();

/** Every key of locales/ with its texts, checked; throws listing every problem found. */
export function readTranslations() {
  const problems = [];
  const keys = new Map();
  for (const file of readdirSync(DIR).filter((n) => n.endsWith(".json")).sort()) {
    const area = path.basename(file, ".json");
    let content;
    try {
      content = JSON.parse(readFileSync(path.join(DIR, file), "utf8"));
    } catch (error) {
      problems.push(`${file}: not JSON (${error.message})`);
      continue;
    }
    if (content._version !== 2) problems.push(`${file}: "_version": 2 is missing`);
    for (const [key, texts] of Object.entries(content)) {
      if (key === "_version") continue;
      if (!key.startsWith(`${area}.`)) problems.push(`${file}: ${key} does not start with "${area}."`);
      if (keys.has(key)) problems.push(`${file}: ${key} is also in ${keys.get(key).file}`);
      const languages = Object.keys(texts ?? {});
      for (const language of LANGUAGES) if (typeof texts?.[language] !== "string" || !texts[language]) problems.push(`${file}: ${key} has no ${language} text`);
      for (const language of languages) if (!LANGUAGES.includes(language)) problems.push(`${file}: ${key} has a text in ${language}, which the app does not have`);
      const args = LANGUAGES.map((language) => argumentsOf(texts?.[language] ?? "").join(","));
      if (new Set(args).size > 1) problems.push(`${file}: ${key} uses different arguments per language (${LANGUAGES.map((l, i) => `${l}: ${args[i] || "none"}`).join("; ")})`);
      keys.set(key, { file, texts, args: argumentsOf(texts?.en ?? "") });
    }
  }
  for (const key of keys.keys()) {
    const [base, last] = [key.slice(0, key.lastIndexOf(".")), key.slice(key.lastIndexOf(".") + 1)];
    if (last === "one" && !keys.has(`${base}.other`)) problems.push(`${key} has no ${base}.other`);
    if (last === "other" && !keys.has(`${base}.one`)) problems.push(`${key} has no ${base}.one`);
    // lib/i18n's tn() fills in the count alone
    if ((last === "one" || last === "other") && keys.get(key).args.some((a) => a !== "count")) problems.push(`${key}: a plural text takes no argument but %{count}`);
  }
  if (problems.length) throw new Error(`locales/ has problems:\n  ${problems.join("\n  ")}`);
  return keys;
}

if (isMain(import.meta.url)) {
  main(() => {
    const keys = readTranslations();
    const native = checkNativeTexts(repo, keys);
    if (native.problems.length) throw new Error(`the native code's texts have problems:\n  ${native.problems.join("\n  ")}`);
    console.log(`${keys.size} texts in ${LANGUAGES.join(" and ")}, ${native.rust} tr! calls in Rust, ${native.java} Texts.get calls in Java`);
  });
}
