// Runs the disc format & streaming tests on a desktop JVM without Android SDK: M2TS conversion, UDF 1.02/2.50,
// ISO-9660 fallback, Blu-ray MPLS parsing, DiscLayout selection, and DiscDataSource multi-extent streaming
// (compiled against tiny in-memory Media3/Uri stubs), plus Texts and ByteRange. See docs/testing.md.
//
// Usage: node ext/ntv-player/android/test-disc.mjs. Needs JDK 11 or newer (JAVA_HOME or javac / java on the PATH).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { javac, jdk } from "../../../tools/lib/java.mjs";
import { main } from "../../../tools/lib/run.mjs";
import { android } from "./aar.mjs";

/** Writes minimal compile-time stubs for android.net.Uri & androidx.media3.datasource so DiscDataSource runs on desktop JVM. */
function writeMedia3Stubs(root) {
  const stubs = {
    "android/net/Uri.java": `package android.net;
public final class Uri {
    public final String value;
    public Uri(String value) { this.value = value; }
}
`,
    "androidx/media3/common/C.java": `package androidx.media3.common;
public final class C {
    public static final int LENGTH_UNSET = -1;
    public static final int RESULT_END_OF_INPUT = -1;
}
`,
    "androidx/media3/datasource/TransferListener.java": `package androidx.media3.datasource;
public interface TransferListener {}
`,
    "androidx/media3/datasource/DataSpec.java": `package androidx.media3.datasource;
import android.net.Uri;
import androidx.media3.common.C;
public final class DataSpec {
    public final Uri uri;
    public final long position;
    public final long length;
    public DataSpec(Uri uri, long position, long length) {
        this.uri = uri;
        this.position = position;
        this.length = length;
    }
    public Builder buildUpon() { return new Builder(uri, position, length); }
    public static final class Builder {
        private Uri uri;
        private long position;
        private long length = C.LENGTH_UNSET;
        public Builder() {}
        Builder(Uri uri, long position, long length) {
            this.uri = uri;
            this.position = position;
            this.length = length;
        }
        public Builder setUri(Uri uri) { this.uri = uri; return this; }
        public Builder setPosition(long position) { this.position = position; return this; }
        public Builder setLength(long length) { this.length = length; return this; }
        public DataSpec build() { return new DataSpec(uri, position, length); }
    }
}
`,
    "androidx/media3/datasource/DataSource.java": `package androidx.media3.datasource;
import android.net.Uri;
import java.io.IOException;
import java.util.Collections;
import java.util.List;
import java.util.Map;
public interface DataSource {
    interface Factory { DataSource createDataSource(); }
    void addTransferListener(TransferListener listener);
    long open(DataSpec dataSpec) throws IOException;
    int read(byte[] buffer, int offset, int length) throws IOException;
    Uri getUri();
    default Map<String, List<String>> getResponseHeaders() { return Collections.emptyMap(); }
    void close() throws IOException;
}
`,
  };
  const files = [];
  for (const [rel, content] of Object.entries(stubs)) {
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
    files.push(file);
  }
  return files;
}

main(() => {
  const work = mkdtempSync(path.join(os.tmpdir(), "ntv-disc-test-"));
  try {
    const stubsDir = path.join(work, "stubs");
    const classesDir = path.join(work, "classes");
    mkdirSync(classesDir, { recursive: true });
    const disc = path.join(android, "java", "com", "ntv", "player", "disc");
    const sources = [
      ...writeMedia3Stubs(stubsDir),
      ...["Bytes", "DiscException", "M2ts", "SectorCache", "Udf", "Iso9660", "Mpls", "DiscLayout", "DiscDataSource"].map((n) =>
        path.join(disc, `${n}.java`),
      ),
      // The disc code reads its texts through Texts (plain Java), tested here too
      path.join(android, "java", "com", "ntv", "player", "Texts.java"),
      path.join(android, "test", "com", "ntv", "player", "TestRunner.java"),
      path.join(android, "test", "com", "ntv", "player", "disc", "DiscTest.java"),
      path.join(android, "test", "com", "ntv", "player", "disc", "DiscDataSourceTest.java"),
      path.join(android, "test", "com", "ntv", "player", "TextsTest.java"),
      // So is the casting proxy's reading of Range headers
      path.join(android, "java", "com", "ntv", "player", "ByteRange.java"),
      path.join(android, "test", "com", "ntv", "player", "ByteRangeTest.java"),
    ];
    javac({ sources, out: classesDir, work });
    const fixtures = path.join(android, "..", "tests", "fixtures", "disc");
    const run = (mainClass, ...args) =>
      spawnSync(jdk("java"), ["-Dstdout.encoding=UTF-8", "-cp", classesDir, mainClass, ...args], { stdio: "inherit" }).status ?? 1;
    const discStatus = run("com.ntv.player.disc.DiscTest", fixtures);
    const dsStatus = run("com.ntv.player.disc.DiscDataSourceTest");
    const textsStatus = run("com.ntv.player.TextsTest");
    const rangeStatus = run("com.ntv.player.ByteRangeTest");
    process.exitCode = discStatus || dsStatus || textsStatus || rangeStatus;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
