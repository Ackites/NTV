// Writes `update.json` beside the built APKs in build/ (read by lib/app-update.ts).
//
// Usage: node tools/update-manifest.mjs
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ABIS } from "./lib/java.mjs";
import { isMain, main, repo } from "./lib/run.mjs";
import { releaseNotes } from "./release-notes.mjs";

/** Writes `<dir>/update.json` from the built APKs and CHANGELOG.md notes, returning the manifest. */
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
    apks[abi] = {
      name,
      sha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
      size: statSync(file).size,
    };
  }
  if (Object.keys(apks).length === 0) {
    const found = existsSync(dir) ? readdirSync(dir).join(", ") : "nothing";
    throw new Error(`no APK of ${app.name} ${app.version} in ${dir} (found ${found}): run tools/release-android.mjs first`);
  }
  const manifest = { version: app.version, build: app.build, notes: notes(app.version), apks };
  writeFileSync(path.join(dir, "update.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Splits a CHANGELOG.md section on `---` into `{ en?, zh? }`. */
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
    console.log(`build/update.json: ${manifest.version} (build ${manifest.build}) for ${Object.keys(manifest.apks).join(", ")}`);
  });
}
