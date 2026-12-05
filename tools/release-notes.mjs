// The release notes of a version, taken from CHANGELOG.md (the release workflow writes them into the GitHub release; without an entry it
// falls back to the notes GitHub generates from the commits). The file is Keep a Changelog style: a version is a level-2 heading whose
// text starts with the number, "## 1.2.0" or "## 1.2.0 - 2026-12-05", and its notes run to the next level-2 heading.
//
// Usage: node tools/release-notes.mjs 1.2.0          prints the section's body (without the heading) to stdout
//        node tools/release-notes.mjs 1.2.0 --check   exits 0 when the version has an entry, 1 when it does not (prints nothing)
import { readFileSync } from "node:fs";
import path from "node:path";
import { isMain, main, repo } from "./lib/run.mjs";

/** The body of `version`'s section in CHANGELOG.md, trimmed, or null when the file has no such section. */
export function releaseNotes(version) {
  let text;
  try {
    text = readFileSync(path.join(repo, "CHANGELOG.md"), "utf8");
  } catch {
    return null;
  }
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  // A level-2 heading whose text starts with the version, as a whole token (1.2.0, not 1.2.01)
  const starts = (line) => new RegExp(`^## \\s*v?${version.replace(/\./g, "\\.")}(\\s|$)`).test(line);
  const from = lines.findIndex(starts);
  if (from < 0) return null;
  const rest = lines.slice(from + 1);
  const to = rest.findIndex((line) => line.startsWith("## "));
  const body = (to < 0 ? rest : rest.slice(0, to)).join("\n").trim();
  return body || null;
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
