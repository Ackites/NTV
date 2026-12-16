// Building an Android library (AAR) without Gradle, shared by build-glue.mjs (the Java glue) and mpv/pack-aar.mjs (the libmpv AAR).
//
// nsh packaging only takes ready-made jar / aar / dex files and compiles no Java source, so these scripts compile with javac, pack the result
// into an AAR (classes.jar, AndroidManifest.xml, an empty R.txt and, for native code, jni/<abi>/) and the AAR is committed.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { androidJar } from "../../../tools/lib/java.mjs";
import { unzip, zip } from "../../../tools/lib/zip.mjs";

/** This directory (ext/ntv-player/android). */
export const android = path.dirname(fileURLToPath(import.meta.url));

/** Every file under `dir`, as paths relative to it with `/`, sorted by code point so the order is the same on every host. */
export function filesUnder(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name)).replaceAll("\\", "/"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Every file under `dir` (when present) as `{ name: "<prefix>/<rel>", data }` AAR entries in deterministic order. */
export function dirEntries(dir, prefix) {
  if (!existsSync(dir)) return [];
  return filesUnder(dir).map((rel) => ({ name: `${prefix}/${rel}`, data: readFileSync(path.join(dir, rel)) }));
}

/**
 * The compile-time classpath: android.jar, the jars under `maven/` and the classes.jar inside each AAR there
 * (extracted under `work/classpath`).
 */
export function compileClasspath(work) {
  const dir = path.join(work, "classpath");
  mkdirSync(dir, { recursive: true });
  const maven = path.join(android, "maven");
  const classpath = [androidJar()];
  for (const rel of filesUnder(maven)) {
    const file = path.join(maven, rel);
    if (rel.endsWith(".jar")) classpath.push(file);
    if (!rel.endsWith(".aar")) continue;
    const classes = unzip(file).find((e) => e.name === "classes.jar");
    if (!classes) continue;
    const out = path.join(dir, `${path.basename(rel, ".aar")}.jar`);
    writeFileSync(out, classes.read());
    classpath.push(out);
  }
  return classpath;
}

/** classes.jar of the compiled classes under `dir` (no manifest or directory entries; the same bytes on every host). */
export function classesJar(dir, { deflate = false } = {}) {
  return zip(filesUnder(dir).map((name) => ({ name, data: readFileSync(path.join(dir, name)), deflate })));
}

/**
 * Writes the AAR `out`: LF-normalized AndroidManifest.xml, an empty R.txt, `classes` (classes.jar's bytes),
 * and `extra` entries (e.g. `jni/<abi>/libx.so`), sorted by entry name for deterministic builds across OSes.
 */
export function writeAar({ out, manifest, classes, extra = [], deflate = false }) {
  const entries = [
    { name: "AndroidManifest.xml", data: Buffer.from(readFileSync(manifest, "utf8").replaceAll("\r\n", "\n"), "utf8") },
    { name: "R.txt", data: Buffer.alloc(0) },
    { name: "classes.jar", data: classes },
    ...extra,
  ]
    .map((e) => ({ ...e, deflate }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const bytes = zip(entries);
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, bytes);
  return bytes;
}
