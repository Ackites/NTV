// Runs the parallel transfer engine tests (com.ntv.player.transfer, independent of Android) on a desktop JVM against a fake cloud drive
// on this machine (a Range server throttling each connection): the bytes, the speed-up of concurrent connections, slow start, resuming
// after a drop, renewal and the memory budget. See docs/testing.md.
//
// Usage: node ext/ntv-player/android/test-transfer.mjs [test method names...]
// Needs JDK 11 or newer; only OkHttp, Okio and the Kotlin standard library from android/maven are used.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { javac, jdk } from "../../../tools/lib/java.mjs";
import { main } from "../../../tools/lib/run.mjs";
import { android, filesUnder } from "./aar.mjs";

main(() => {
  const work = mkdtempSync(path.join(os.tmpdir(), "ntv-transfer-test-"));
  try {
    const maven = path.join(android, "maven");
    const classpath = filesUnder(maven)
      .filter((f) => /(^|\/)(okhttp|okio-jvm|kotlin-stdlib)-[\d.]+\.jar$/.test(f))
      .map((f) => path.join(maven, f));
    const under = (dir) => filesUnder(dir).filter((f) => f.endsWith(".java")).map((f) => path.join(dir, f));
    // Only the transfer tests: test/ also holds the disc tests (test-disc.mjs), which need the classes in disc/
    const sources = [
      ...under(path.join(android, "java", "com", "ntv", "player", "transfer")),
      path.join(android, "test", "com", "ntv", "player", "TestRunner.java"),
      ...under(path.join(android, "test", "com", "ntv", "player", "transfer")),
    ];
    const classes = path.join(work, "classes");
    javac({ sources, classpath, out: classes, work });
    const cp = [classes, ...classpath].join(path.delimiter);
    const result = spawnSync(jdk("java"), ["-Dstdout.encoding=UTF-8", "-cp", cp, "com.ntv.player.transfer.TransferHubTest", ...process.argv.slice(2)], {
      stdio: "inherit",
    });
    process.exitCode = result.status ?? 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
