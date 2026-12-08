// Building an Android library (AAR) without Gradle, shared by build-glue.mjs (the Java glue) and ffmpeg/build.mjs (the FFmpeg audio extension).
//
// nsh packaging only takes ready-made jar / aar / dex files and compiles no Java source, so these scripts compile with javac, pack the result
// into an AAR (classes.jar, AndroidManifest.xml, an empty R.txt and, for native code, jni/<abi>/) and the AAR is committed.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { androidJar } from "../../../tools/lib/java.mjs";
import { unzip, zip } from "../../../tools/lib/zip.mjs";

/** This directory (ext/ntv-player/android). */
export const android = path.dirname(fileURLToPath(import.meta.url));

/** Every file under `dir`, as paths relative to it with `/`, sorted by code point so the order is the same on every host. */
export function filesUnder(dir) {
  const out = [];
  const walk = (rel) => {
    for (const name of readdirSync(path.join(dir, rel))) {
      const child = rel ? `${rel}/${name}` : name;
      if (statSync(path.join(dir, child)).isDirectory()) walk(child);
      else out.push(child);
    }
  };
  walk("");
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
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
 * Writes the AAR `out`: AndroidManifest.xml from `manifest`, an empty R.txt, `classes` (classes.jar's bytes) and `extra`
 * entries such as `{ name: "jni/arm64-v8a/libx.so", data }`, sorted by name.
 *
 * The manifest is copied with its line endings normalized to LF: `.gitattributes` keeps it LF in the repository, but a working tree
 * that was checked out before that rule (or written by a tool that uses CRLF on Windows) still has CRLF on disk, and copying those
 * bytes would make the AAR differ between a Windows and a Linux build of the same sources.
 */
export function writeAar({ out, manifest, classes, extra = [], deflate = false }) {
  const entries = [
    { name: "AndroidManifest.xml", data: lf(readFileSync(manifest)) },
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

/** `bytes` with every CRLF turned into LF (a lone CR is left alone). */
function lf(bytes) {
  const out = Buffer.alloc(bytes.length);
  let n = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a) continue;
    out[n++] = bytes[i];
  }
  return out.subarray(0, n);
}
