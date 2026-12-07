// The update manifest the app reads to find a newer release: `update.json`, published with the APKs so it sits beside them under
// `releases/latest/download/` (lib/app-update). It names the version, the build number, the release notes in both languages and, per ABI,
// the APK's file name, SHA-256 and size.
//
// The app resolves every `name` against its own release, so the manifest carries no repository and a fork needs no change here.
//
// Usage: node tools/update-manifest.mjs            reads build/ (after tools/release-android.mjs) and writes build/update.json
// It is part of the release build: tools/release-android.mjs calls writeManifest() itself.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { releaseNotes } from "./release-notes.mjs";
import { isMain, main, repo } from "./lib/run.mjs";

/** The ABIs an APK may be built for, in the order the manifest lists them. */
const ABIS = ["arm64-v8a", "armeabi-v7a", "x86_64"];

/**
 * Writes `update.json` into `dir` (build/ by default) from the APKs there and returns the manifest. The notes come from CHANGELOG.md:
 * its English part and its Chinese one (see `notes`). A version without an entry gets no notes, which only means the app shows the
 * version alone.
 */
export function writeManifest(dir = path.join(repo, "build")) {
  const app = JSON.parse(readFileSync(path.join(repo, "nsh.json"), "utf8"));
  if (!app.version || !Number.isSafeInteger(app.build)) {
    throw new Error("nsh.json needs a version and a whole build number (docs/release.md)");
  }
  const apks = {};
  for (const abi of ABIS) {
    const name = `${app.name}-${app.version}-${abi}.apk`;
    const file = path.join(dir, name);
    if (!existsSync(file)) continue;
    const bytes = readFileSync(file);
    apks[abi] = { name, sha256: createHash("sha256").update(bytes).digest("hex"), size: statSync(file).size };
  }
  if (Object.keys(apks).length === 0) {
    const found = existsSync(dir) ? readdirSync(dir).join(", ") : "nothing";
    throw new Error(`no APK of ${app.name} ${app.version} in ${dir} (found ${found}): run tools/release-android.mjs first`);
  }
  const manifest = { version: app.version, build: app.build, notes: notes(app.version), apks };
  writeFileSync(path.join(dir, "update.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/**
 * The release notes per language from CHANGELOG.md. An entry is written in English and then Chinese, the two halves separated by a
 * horizontal rule (`---`) as 1.0.0 is; an entry without one counts as English alone, and the app then shows it in both languages.
 */
function notes(version) {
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
    const manifest = writeManifest();
    const abis = Object.keys(manifest.apks).join(", ");
    console.log(`build/update.json: ${manifest.version} (build ${manifest.build}) for ${abis}`);
  });
}
