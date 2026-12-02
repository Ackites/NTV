// Runs the disc format tests on a desktop JVM: the parts of com.ntv.player.disc that need neither Android nor Media3
// (M2TS conversion, UDF, format detection), against the samples in ext/ntv-player/tests/fixtures/disc. See docs/testing.md.
//
// Usage: node ext/ntv-player/android/test-disc.mjs. Needs JDK 11 or newer (JAVA_HOME or javac / java on the PATH).
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { javac, jdk } from "../../../tools/lib/java.mjs";
import { main } from "../../../tools/lib/run.mjs";
import { android } from "./aar.mjs";

main(() => {
  const work = mkdtempSync(path.join(os.tmpdir(), "ntv-disc-test-"));
  try {
    const disc = path.join(android, "java", "com", "ntv", "player", "disc");
    const sources = ["Bytes", "DiscException", "M2ts", "Udf", "DiscLayout"].map((n) => path.join(disc, `${n}.java`));
    sources.push(path.join(android, "test", "com", "ntv", "player", "disc", "DiscTest.java"));
    javac({ sources, out: work, work });
    const fixtures = path.join(android, "..", "tests", "fixtures", "disc");
    const result = spawnSync(jdk("java"), ["-Dstdout.encoding=UTF-8", "-cp", work, "com.ntv.player.disc.DiscTest", fixtures], { stdio: "inherit" });
    process.exitCode = result.status ?? 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
