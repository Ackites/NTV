// Validates locales/*.json completeness, placeholder parity, plural pairs, and native Rust/Java calls.
//
// Usage: node tools/locales.mjs
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isMain, main, repo } from "./lib/run.mjs";
import { checkNativeTexts } from "./lib/native-texts.mjs";

export const LANGUAGES = ["en", "zh"];
const DIR = path.join(repo, "locales");

const argumentsOf = (text) => [...new Set([...text.matchAll(/%\{(\w+)\}/g)].map((m) => m[1]))].sort();

/** Validates every locale file and returns a Map of key -> `{ file, texts, args }`. */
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
      for (const language of LANGUAGES) if (typeof texts?.[language] !== "string" || !texts[language]) problems.push(`${file}: ${key} has no ${language} text`);
      for (const language of Object.keys(texts ?? {})) if (!LANGUAGES.includes(language)) problems.push(`${file}: ${key} has a text in ${language}, which the app does not have`);
      const args = LANGUAGES.map((language) => argumentsOf(texts?.[language] ?? "").join(","));
      if (new Set(args).size > 1) problems.push(`${file}: ${key} uses different arguments per language (${LANGUAGES.map((l, i) => `${l}: ${args[i] || "none"}`).join("; ")})`);
      keys.set(key, { file, texts, args: argumentsOf(texts?.en ?? "") });
    }
  }
  for (const key of keys.keys()) {
    const dot = key.lastIndexOf(".");
    const [base, last] = [key.slice(0, dot), key.slice(dot + 1)];
    if (last === "one" && !keys.has(`${base}.other`)) problems.push(`${key} has no ${base}.other`);
    if (last === "other" && !keys.has(`${base}.one`)) problems.push(`${key} has no ${base}.one`);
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
