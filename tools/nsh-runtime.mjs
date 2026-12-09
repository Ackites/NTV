// The patched nsh Android runtime: the prebuilt classes.dex of nsh's distribution is replaced by one compiled from the same Java sources
// with tools/nsh-patches/ applied, while libnsh.so is copied as it is. It writes .nsh/nsh-runtime and prints that path, which the packaging
// takes from NSH_RUNTIME (see "nsh patches" in docs/development.md).
//
// The Java sources come from the nsh-platform-android crate of the same version in the cargo cache: the prebuilt classes.dex is built from
// them, which the script checks before patching (the unpatched sources must declare exactly the prebuilt dex's classes, methods and fields:
// 4480 on 0.9.0, the compilers' lambda classes aside). They are compiled with javac and d8 (min API 26, as nsh does).
// Only Java changes: libnsh.so calls it over JNI by class and method signatures, which a patch must not alter.
// The result is reused while the nsh version and the patches stay the same (.nsh/nsh-runtime/stamp); its classes.dex is dated anew on
// every call, since nsh replaces its own copy of the runtime only with a newer file.
// The patches are filed upstream; once an nsh release carries the fixes, the patches, this script and the NSH_RUNTIME lines go.
//
// Usage: node tools/nsh-runtime.mjs (prints only the directory to set as NSH_RUNTIME on stdout; the tools' output goes to stderr)
// Needs JDK 17, platforms;android-36 and build-tools of the Android SDK, git and cargo (which fetches the crate when it is not cached yet).
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { androidJar, buildTools, d8, javac } from "./lib/java.mjs";
import { nsh } from "./lib/nsh.mjs";
import { exe, isMain, main, output, repo, run } from "./lib/run.mjs";
import { filesUnder } from "../ext/ntv-player/android/aar.mjs";

/** The tools' output goes to stderr, keeping stdout for the directory. */
const QUIET = { stdio: ["ignore", 2, 2] };

/** Builds (or reuses) the patched runtime and returns its directory. */
export function patchedRuntime() {
  const out = path.join(repo, ".nsh", "nsh-runtime");
  const { version, dist } = nsh();
  const installed = path.join(dist, "runtime", "android");
  for (const profile of ["release", "dev"]) {
    if (!existsSync(path.join(installed, profile, "lib"))) {
      throw new Error(`nsh's Android runtime is missing (${path.join(installed, profile)}): nsh component add android`);
    }
  }
  let crate = cachedCrate(`nsh-platform-android-${version}`);
  if (!crate) {
    // ntv-player depends on it (for Android), so fetching that crate's dependencies puts its sources in the cargo cache
    run("cargo", ["fetch", "--locked", "--manifest-path", path.join(repo, "ext", "ntv-player", "Cargo.toml")], QUIET);
    crate = cachedCrate(`nsh-platform-android-${version}`);
  }
  if (!crate) throw new Error(`nsh-platform-android ${version} is not in the cargo cache (ext/ntv-player must depend on nsh ${version})`);

  const patchDir = path.join(repo, "tools", "nsh-patches");
  const patches = readdirSync(patchDir).filter((n) => n.endsWith(".patch")).sort();
  const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
  const stamp = [`nsh ${version}`, ...patches.map((p) => `${hash(path.join(patchDir, p))} ${p}`)].join("\n");
  const stampFile = path.join(out, "stamp");
  if (existsSync(stampFile) && readFileSync(stampFile, "utf8") === stamp) return dated(out);

  // Patched outside the repository: git apply run inside one resolves the paths from the repository root
  const work = mkdtempSync(path.join(os.tmpdir(), "ntv-nsh-runtime-"));
  try {
    const prebuilt = [...new Map(["release", "dev"].map((p) => path.join(installed, p, "classes.dex")).map((f) => [hash(f), f])).values()];
    checkSameSources(compileDex(path.join(crate, "java"), work, "stock"), prebuilt, version);

    const src = path.join(work, "java");
    cpSync(path.join(crate, "java"), src, { recursive: true });
    for (const patch of patches) {
      // The patches use the nsh repository's paths (a/crates/nsh-platform-android/java/...): the first 4 segments go
      try {
        run("git", ["-C", src, "apply", "-p4", "--whitespace=nowarn", path.join(patchDir, patch)], QUIET);
      } catch {
        throw new Error(`${patch} no longer applies to nsh ${version}: redo it against the new sources, or drop it if upstream fixed it`);
      }
    }
    const dex = compileDex(src, work, "patched");

    rmSync(out, { recursive: true, force: true });
    for (const profile of ["release", "dev"]) {
      const to = path.join(out, "android", profile);
      mkdirSync(to, { recursive: true });
      cpSync(path.join(installed, profile, "lib"), path.join(to, "lib"), { recursive: true });
      cpSync(dex, path.join(to, "classes.dex"));
    }
    writeFileSync(stampFile, stamp);
    return dated(out);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Compiles the Java sources in `src` into a classes.dex under `work` (javac and d8, min API 26 as nsh does) and returns its path. */
function compileDex(src, work, name) {
  const classes = path.join(work, `${name}-classes`);
  const sources = filesUnder(src).filter((f) => f.endsWith(".java")).map((f) => path.join(src, f));
  const jar = androidJar();
  javac({ sources, classpath: [jar], out: classes, work, quiet: true, stdio: QUIET.stdio });
  const dex = path.join(work, `${name}-dex`);
  mkdirSync(dex);
  // The class files reach d8 through an argument file: two hundred of them would pass the command line limit on Windows
  const list = path.join(work, `${name}-classes.txt`);
  writeFileSync(list, filesUnder(classes).filter((f) => f.endsWith(".class")).map((f) => path.join(classes, f).replaceAll("\\", "/")).join("\n"));
  d8(["--release", "--min-api", "26", "--lib", jar, "--output", dex, `@${list}`], QUIET);
  return path.join(dex, "classes.dex");
}

/**
 * Stops unless the crate's sources, unpatched (`dex` compiled from them), declare exactly the classes, methods and fields of nsh's
 * `prebuilt` classes.dex files: the patched runtime replaces those, so it may differ from them by the patches alone, and a crate that is
 * not what the runtime was built from (a mismatched release) would change what libnsh.so calls over JNI.
 */
function checkSameSources(dex, prebuilt, version) {
  const built = dexSignatures(dex);
  for (const file of prebuilt) {
    const expected = dexSignatures(file);
    const differ = [
      ...[...expected].filter((s) => !built.has(s)).map((s) => `- ${s}`),
      ...[...built].filter((s) => !expected.has(s)).map((s) => `+ ${s}`),
    ];
    if (differ.length) {
      throw new Error(
        `nsh-platform-android ${version}'s Java sources do not declare what nsh's prebuilt ${file} does ` +
          `(${differ.length} signatures differ; - only in the prebuilt dex, + only in the crate's):\n  ${differ.slice(0, 12).join("\n  ")}\n` +
          "patching them would change more than the patches: check that nsh's runtime and the crate come from the same release",
      );
    }
  }
}

/**
 * `class.member type` for every class, method and field a dex file declares, read with dexdump. What compilers make for lambdas is left
 * out: it differs between d8 versions (`Outer$$ExternalSyntheticLambda0` from the SDK's, `Outer$0` from nsh's newer R8, `lambda$...`,
 * `$r8$lambda$...`, `-$$Nest$...` and `access$...` members) and JNI never names it, as it names no anonymous class (`Outer$1`) either.
 */
function dexSignatures(dex) {
  const text = output(path.join(buildTools(), exe("dexdump")), [dex], { maxBuffer: 1 << 30 });
  const synthetic = /^lambda\$|^\$r8\$lambda\$|^-\$\$Nest\$|^access\$|^\$values$|^\$deserializeLambda\$/;
  const all = new Set();
  let owner = null;
  let name;
  for (const line of text.split(/\r?\n/)) {
    let m;
    if ((m = /Class descriptor\s+:\s+'([^']+)'/.exec(line))) {
      owner = /\$\$ExternalSynthetic|^Lcom\/android\/tools\/r8\/|\$\d+;$/.test(m[1]) ? null : m[1];
      if (owner) all.add(`${owner} (class)`);
    } else if ((m = /^\s+name\s+:\s+'([^']+)'/.exec(line))) name = m[1];
    else if ((m = /^\s+type\s+:\s+'([^']+)'/.exec(line)) && name !== undefined) {
      if (owner && !synthetic.test(name)) all.add(`${owner}.${name} ${m[1]}`);
      name = undefined;
    }
  }
  return all;
}

/**
 * Dates the runtime's classes.dex now and returns `out`. nsh keeps a copy of it in .nsh/rust-describe/android-<profile>/ and replaces that only
 * with a newer file (seen on 0.7.2): a reused result is older than the stock runtime's copy a build without NSH_RUNTIME left there
 * after an nsh upgrade, say, and the packages would silently go without the patches.
 */
function dated(out) {
  const now = new Date();
  for (const profile of ["release", "dev"]) utimesSync(path.join(out, "android", profile, "classes.dex"), now, now);
  return out;
}

/** The directory of the crate `name-version` in the cargo registry cache, or undefined. */
function cachedCrate(dirName) {
  const registry = path.join(process.env.CARGO_HOME ?? path.join(os.homedir(), ".cargo"), "registry", "src");
  if (!existsSync(registry)) return undefined;
  return readdirSync(registry)
    .map((index) => path.join(registry, index, dirName))
    .find((dir) => existsSync(path.join(dir, "java")));
}

if (isMain(import.meta.url)) {
  main(() => console.log(patchedRuntime()));
}
