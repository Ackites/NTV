// Runs the disc format tests on a desktop JVM: the parts of com.ntv.player.disc that need neither Android nor Media3
// (M2TS conversion, UDF, format detection), against the samples in ext/ntv-player/tests/fixtures/disc, with the other plain Java
// classes tested the same way: Texts and the casting proxy's ByteRange. See docs/testing.md.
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
    // The disc code reads its texts through Texts (plain Java), tested here too
    sources.push(path.join(android, "java", "com", "ntv", "player", "Texts.java"));
    sources.push(path.join(android, "test", "com", "ntv", "player", "disc", "DiscTest.java"));
    sources.push(path.join(android, "test", "com", "ntv", "player", "TextsTest.java"));
    // So is the casting proxy's reading of Range headers
    sources.push(path.join(android, "java", "com", "ntv", "player", "ByteRange.java"));
    sources.push(path.join(android, "test", "com", "ntv", "player", "ByteRangeTest.java"));
    javac({ sources, out: work, work });
    const fixtures = path.join(android, "..", "tests", "fixtures", "disc");
    const run = (main, ...args) => spawnSync(jdk("java"), ["-Dstdout.encoding=UTF-8", "-cp", work, main, ...args], { stdio: "inherit" }).status ?? 1;
    const extra = process.argv.slice(2);
    const discStatus = run("com.ntv.player.disc.DiscTest", fixtures, ...extra);
    if (extra.includes("bench")) {
      process.exitCode = discStatus;
      return;
    }
    const textsStatus = run("com.ntv.player.TextsTest");
    const rangeStatus = run("com.ntv.player.ByteRangeTest");
    process.exitCode = discStatus || textsStatus || rangeStatus;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
