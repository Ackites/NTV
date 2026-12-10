// JDK 17 and Android SDK helpers shared across build and release scripts.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { byVersion, exe, run, which, windows } from "./run.mjs";

/** Android API level compiled against (Media3 1.11 needs compileSdk 36). */
export const COMPILE_SDK = 36;

/** Android release ABIs in manifest order. */
export const ABIS = ["arm64-v8a", "armeabi-v7a", "x86_64"];

/** Resolves a JDK tool (`javac`, `jar`, `java`) from JAVA_HOME or PATH. */
export function jdk(name) {
  const inHome = process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, "bin", exe(name));
  if (inHome && existsSync(inHome)) return inHome;
  const found = which(name);
  if (!found) throw new Error(`${name} not found: install JDK 17 and set JAVA_HOME`);
  return found;
}

/** Resolves the Android SDK directory from ANDROID_HOME, ANDROID_SDK_ROOT, or Studio defaults. */
export function androidSdk() {
  const studio = windows
    ? path.join(process.env.LOCALAPPDATA ?? "", "Android", "Sdk")
    : path.join(os.homedir(), process.platform === "darwin" ? "Library/Android/sdk" : "Android/Sdk");
  const sdk = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, studio].find((p) => p && existsSync(path.join(p, "platforms")));
  if (!sdk) throw new Error("Android SDK not found: set ANDROID_HOME");
  return sdk;
}

/** Path to android.jar for {@link COMPILE_SDK}. */
export function androidJar(sdk = androidSdk()) {
  const jar = path.join(sdk, "platforms", `android-${COMPILE_SDK}`, "android.jar");
  if (!existsSync(jar)) throw new Error(`missing ${jar}: sdkmanager "platforms;android-${COMPILE_SDK}"`);
  return jar;
}

/** Newest versioned directory under `dir` matching `accept`, or null. */
export function newest(dir, accept = () => true) {
  if (!existsSync(dir)) return null;
  const names = readdirSync(dir).filter((n) => /^\d/.test(n) && accept(path.join(dir, n))).sort(byVersion);
  return names.length ? path.join(dir, names.at(-1)) : null;
}

/** Newest Android build-tools directory containing `lib/d8.jar`. */
export function buildTools(sdk = androidSdk()) {
  const dir = newest(path.join(sdk, "build-tools"), (d) => existsSync(path.join(d, "lib", "d8.jar")));
  if (!dir) throw new Error('no build-tools in the Android SDK: sdkmanager "build-tools;36.0.0"');
  return dir;
}

/** Runs d8 directly from its jar (avoids platform wrapper scripts). */
export function d8(args, options = {}, sdk = androidSdk()) {
  run(jdk("java"), ["-cp", path.join(buildTools(sdk), "lib", "d8.jar"), "com.android.tools.r8.D8", ...args], options);
}

/** Runs apksigner from its jar and returns stdout. */
export function apksigner(args, sdk = androidSdk()) {
  return run(jdk("java"), ["-jar", path.join(buildTools(sdk), "lib", "apksigner.jar"), ...args], {
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
  }).stdout;
}

/** Resolves `adb` from platform-tools or PATH. */
export function adb(sdk) {
  const bundled = sdk ?? process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  const file = bundled && path.join(bundled, "platform-tools", exe("adb"));
  if (file && existsSync(file)) return file;
  const found = which("adb");
  if (!found) throw new Error("adb not found: install the SDK's platform-tools");
  return found;
}

/** Compiles Java `sources` into `out` targeting Java 11 bytecode via an argument file. */
export function javac({ sources, classpath = [], out, work, quiet = false, stdio = "inherit" }) {
  mkdirSync(out, { recursive: true });
  const list = path.join(work, "javac-sources.txt");
  writeFileSync(list, sources.map((s) => `"${s.replaceAll("\\", "/")}"`).join("\n"));
  const args = ["-J-Duser.language=en", "-J-Duser.country=US", "--release", "11", "-encoding", "UTF-8", "-Xlint:-options"];
  if (quiet) args.push("-nowarn");
  if (classpath.length) args.push("-classpath", classpath.join(path.delimiter));
  run(jdk("javac"), [...args, "-d", out, `@${list}`], { stdio });
}
