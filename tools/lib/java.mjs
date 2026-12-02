// The JDK (17) and the Android SDK as the build scripts use them: compiling Java, d8, apksigner, adb and android.jar.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { byVersion, exe, run, which, windows } from "./run.mjs";

/** The Android API whose android.jar the Java code compiles against (Media3 1.11 needs compileSdk 36). */
export const COMPILE_SDK = 36;

/** A JDK tool (`javac`, `jar`, `java`): from JAVA_HOME when set, else the PATH. */
export function jdk(name) {
  const home = process.env.JAVA_HOME;
  if (home && existsSync(path.join(home, "bin", exe(name)))) return path.join(home, "bin", exe(name));
  const found = which(name);
  if (!found) throw new Error(`${name} not found: install JDK 17 and set JAVA_HOME`);
  return found;
}

/** The Android SDK: ANDROID_HOME, ANDROID_SDK_ROOT, else Android Studio's default place on this host. */
export function androidSdk() {
  const studio = windows
    ? path.join(process.env.LOCALAPPDATA ?? "", "Android", "Sdk")
    : process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Android", "sdk")
      : path.join(os.homedir(), "Android", "Sdk");
  const sdk = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, studio].find((p) => p && existsSync(path.join(p, "platforms")));
  if (!sdk) throw new Error("Android SDK not found: set ANDROID_HOME");
  return sdk;
}

/** android.jar of {@link COMPILE_SDK}. */
export function androidJar(sdk = androidSdk()) {
  const jar = path.join(sdk, "platforms", `android-${COMPILE_SDK}`, "android.jar");
  if (!existsSync(jar)) throw new Error(`missing ${jar}: sdkmanager "platforms;android-${COMPILE_SDK}"`);
  return jar;
}

/** The newest directory under `dir` whose name is a version, or null. */
export function newest(dir, accept = () => true) {
  if (!existsSync(dir)) return null;
  const names = readdirSync(dir).filter((n) => /^\d/.test(n) && accept(path.join(dir, n))).sort(byVersion);
  return names.length ? path.join(dir, names[names.length - 1]) : null;
}

/** The newest build-tools of the SDK. */
export function buildTools(sdk = androidSdk()) {
  const dir = newest(path.join(sdk, "build-tools"), (d) => existsSync(path.join(d, "lib", "d8.jar")));
  if (!dir) throw new Error('no build-tools in the Android SDK: sdkmanager "build-tools;36.0.0"');
  return dir;
}

/** Runs d8 from its jar with this JDK (the `.bat` / shell wrappers differ per host); `options` go to the process (such as `stdio`). */
export function d8(args, options = {}, sdk = androidSdk()) {
  run(jdk("java"), ["-cp", path.join(buildTools(sdk), "lib", "d8.jar"), "com.android.tools.r8.D8", ...args], options);
}

/** Runs apksigner from its jar and returns its output. */
export function apksigner(args, sdk = androidSdk()) {
  return run(jdk("java"), ["-jar", path.join(buildTools(sdk), "lib", "apksigner.jar"), ...args], {
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
  }).stdout;
}

/** adb: the SDK's platform-tools, else the PATH. */
export function adb(sdk) {
  const bundled = sdk ?? [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT].find(Boolean);
  const file = bundled && path.join(bundled, "platform-tools", exe("adb"));
  if (file && existsSync(file)) return file;
  const found = which("adb");
  if (!found) throw new Error("adb not found: install the SDK's platform-tools");
  return found;
}

/**
 * Compiles `sources` into `out` with javac (Java 11 bytecode, which nsh's d8 takes). The source list goes through an argument
 * file, so its length is not bounded by the host's command line; paths use `/`, which javac takes on every host.
 */
export function javac({ sources, classpath = [], out, work, quiet = false, stdio = "inherit" }) {
  mkdirSync(out, { recursive: true });
  const list = path.join(work, "javac-sources.txt");
  writeFileSync(list, sources.map((s) => `"${s.replaceAll("\\", "/")}"`).join("\n"));
  // English messages whatever the host's locale
  const args = ["-J-Duser.language=en", "-J-Duser.country=US", "--release", "11", "-encoding", "UTF-8", "-Xlint:-options"];
  if (quiet) args.push("-nowarn");
  if (classpath.length) args.push("-classpath", classpath.join(path.delimiter));
  run(jdk("javac"), [...args, "-d", out, `@${list}`], { stdio });
}
