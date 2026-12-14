// Extracts a version's Keep-a-Changelog section (`## <version>`) from CHANGELOG.md.
//
// Usage: node tools/release-notes.mjs <version> [--check]
import { readFileSync } from "node:fs";
import path from "node:path";
import { isMain, main, repo } from "./lib/run.mjs";

/** Returns the trimmed body of `version`'s section in CHANGELOG.md, or null if absent. */
export function releaseNotes(version) {
  let text;
  try {
    text = readFileSync(path.join(repo, "CHANGELOG.md"), "utf8");
  } catch {
    return null;
  }
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const from = lines.findIndex((line) => new RegExp(`^## \\s*v?${version.replace(/\./g, "\\.")}(\\s|$)`).test(line));
  if (from < 0) return null;
  const rest = lines.slice(from + 1);
  const to = rest.findIndex((line) => line.startsWith("## "));
  const body = (to < 0 ? rest : rest.slice(0, to)).join("\n").trim();
  return body || null;
}

/** Splits a CHANGELOG.md section on `---` into `{ en?, zh? }`. */
export function splitReleaseNotes(version) {
  const body = releaseNotes(version);
  if (!body) return {};
  const lines = body.split("\n");
  const split = lines.findIndex((line) => /^-{3,}\s*$/.test(line));
  const parts = split < 0 ? [body, ""] : [lines.slice(0, split).join("\n"), lines.slice(split + 1).join("\n")];
  const [en, zh] = parts.map((part) => part.trim());
  return { ...(en ? { en } : {}), ...(zh ? { zh } : {}) };
}

if (isMain(import.meta.url)) {
  main(() => {
    const version = process.argv[2];
    if (!version) throw new Error("usage: node tools/release-notes.mjs <version> [--check]");
    const notes = releaseNotes(version);
    if (process.argv.includes("--check")) {
      if (!notes) process.exitCode = 1;
      return;
    }
    if (!notes) throw new Error(`CHANGELOG.md has no entry for ${version}`);
    process.stdout.write(`${notes}\n`);
  });
}
