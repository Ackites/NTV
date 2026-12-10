// Builds (or reuses via `.nsh/nsh-runtime/stamp`) nsh's patched Android runtime into .nsh/nsh-runtime
// with tools/nsh-patches/ applied to the matching nsh-platform-android crate's Java sources (verifying
// unpatched DEX signatures match the prebuilt classes.dex first). The patches are filed upstream;
// once an nsh release ships the fixes, tools/nsh-patches/, this script, and NSH_RUNTIME can be removed.
//
// Usage: node tools/nsh-runtime.mjs (prints only the NSH_RUNTIME path on stdout; tool output goes to stderr)
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { androidJar, buildTools, d8, javac } from "./lib/java.mjs";
import { nsh } from "./lib/nsh.mjs";
import { exe, isMain, main, output, repo, run } from "./lib/run.mjs";

const QUIET = { stdio: ["ignore", 2, 2] };
const PROFILES = ["release", "dev"];

/** Builds or reuses the patched Android runtime and returns its directory. */
export function patchedRuntime() {
  const out = path.join(repo, ".nsh", "nsh-runtime");
  const { version, dist } = nsh();
  const installed = path.join(dist, "runtime", "android");
  for (const profile of PROFILES) {
    if (!existsSync(path.join(installed, profile, "lib"))) {
      throw new Error(`nsh's Android runtime is missing (${path.join(installed, profile)}): nsh component add android`);
    }
  }
  let crate = cachedCrate(`nsh-platform-android-${version}`);
  if (!crate) {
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

  // Patch outside the repository so git apply resolves paths relative to `src`
  const work = mkdtempSync(path.join(os.tmpdir(), "ntv-nsh-runtime-"));
  try {
    const prebuilt = [...new Map(PROFILES.map((p) => path.join(installed, p, "classes.dex")).map((f) => [hash(f), f])).values()];
    checkSameSources(compileDex(path.join(crate, "java"), work, "stock"), prebuilt, version);

    const src = path.join(work, "java");
    cpSync(path.join(crate, "java"), src, { recursive: true });
    for (const patch of patches) {
      try {
        run("git", ["-C", src, "apply", "-p4", "--whitespace=nowarn", path.join(patchDir, patch)], QUIET);
      } catch {
        throw new Error(`${patch} no longer applies to nsh ${version}: redo it against the new sources, or drop it if upstream fixed it`);
      }
    }
    const dex = compileDex(src, work, "patched");

    rmSync(out, { recursive: true, force: true });
    for (const profile of PROFILES) {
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

/** Compiles Java sources in `src` into classes.dex under `work` (javac + d8, min API 26). */
function compileDex(src, work, name) {
  const classes = path.join(work, `${name}-classes`);
  const sources = readdirSync(src, { recursive: true }).filter((f) => f.endsWith(".java")).sort().map((f) => path.join(src, f));
  const jar = androidJar();
  javac({ sources, classpath: [jar], out: classes, work, quiet: true, stdio: QUIET.stdio });
  const dex = path.join(work, `${name}-dex`);
  mkdirSync(dex);
  const list = path.join(work, `${name}-classes.txt`);
  const classFiles = readdirSync(classes, { recursive: true })
    .filter((f) => f.endsWith(".class"))
    .sort()
    .map((f) => path.join(classes, f).replaceAll("\\", "/"));
  writeFileSync(list, classFiles.join("\n"));
  d8(["--release", "--min-api", "26", "--lib", jar, "--output", dex, `@${list}`], QUIET);
  return path.join(dex, "classes.dex");
}

/** Verifies unpatched crate sources declare the exact same non-synthetic DEX signatures as prebuilt classes.dex. */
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

/** Extracts non-synthetic class/method/field signatures from a DEX file using dexdump. */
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
 * Re-dates classes.dex to now on every call: nsh replaces its cached copy in
 * `.nsh/rust-describe/android-<profile>/` only when the source file has a newer mtime, so a reused
 * runtime build would otherwise silently ship unpatched after an nsh upgrade.
 */
function dated(out) {
  const now = new Date();
  for (const profile of PROFILES) utimesSync(path.join(out, "android", profile, "classes.dex"), now, now);
  return out;
}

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
