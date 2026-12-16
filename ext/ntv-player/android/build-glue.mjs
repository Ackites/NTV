// Compiles ntv-player's Java glue (android/java) into android/glue/ntv-player-glue.aar.
//
// nsh packaging compiles no Java, so after changing android/java or android/AndroidManifest.xml run this and commit the AAR. It is an AAR
// rather than a jar because nsh merges the <service>, <provider> and permission entries of an AAR's manifest into the app's (the download
// foreground service and the start-up initialization). The AAR is uncompressed and its entries are sorted, so the same sources and the
// same javac give the same bytes on every host: `--check` builds it again and fails when the committed one differs (CI runs it).
//
// Usage: node ext/ntv-player/android/build-glue.mjs [--check]
// Needs JDK 17 and platforms;android-36 of the Android SDK (see tools/lib/java.mjs).
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { javac } from "../../../tools/lib/java.mjs";
import { isMain, main } from "../../../tools/lib/run.mjs";
import { android, classesJar, compileClasspath, dirEntries, filesUnder, writeAar } from "./aar.mjs";

/** The committed glue library. */
export const GLUE = path.join(android, "glue", "ntv-player-glue.aar");

/** Builds the glue AAR into `out` and returns its bytes. */
export function buildGlue(out = GLUE) {
  const work = mkdtempSync(path.join(os.tmpdir(), "ntv-glue-"));
  try {
    const java = path.join(android, "java");
    const sources = filesUnder(java).filter((f) => f.endsWith(".java")).map((f) => path.join(java, f));
    const classes = path.join(work, "classes");
    javac({ sources, classpath: compileClasspath(work), out: classes, work });
    const extra = dirEntries(path.join(android, "res"), "res");
    return writeAar({ out, manifest: path.join(android, "AndroidManifest.xml"), classes: classesJar(classes), extra });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  main(() => {
    if (!process.argv.includes("--check")) {
      buildGlue();
      console.log(`built ${path.relative(process.cwd(), GLUE)}`);
      return;
    }
    const scratch = mkdtempSync(path.join(os.tmpdir(), "ntv-glue-check-"));
    try {
      const fresh = buildGlue(path.join(scratch, "glue.aar"));
      if (!existsSync(GLUE) || !fresh.equals(readFileSync(GLUE))) {
        throw new Error("android/glue/ntv-player-glue.aar does not match android/java: run node ext/ntv-player/android/build-glue.mjs with JDK 17 and commit it");
      }
      console.log("the glue AAR matches its sources");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
}
