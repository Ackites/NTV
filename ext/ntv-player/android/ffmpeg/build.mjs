// Builds Media3's FFmpeg audio decoding extension (decoder_ffmpeg) into ffmpeg/media3-decoder-ffmpeg-<Media3 version>.aar.
//
// Why it is built here: Google publishes no prebuilt package of this module and the third-party one (Jellyfin's) is GPL-3.0 and behind the
// Media3 we use. Media3's Java and JNI wrappers are Apache-2.0 and FFmpeg enables only the audio decoders below (all LGPL-2.1, no
// --enable-gpl), at the version matching the app's Media3. The AAR holds:
//   classes.jar                  decoder_ffmpeg's classes (without ExperimentalFfmpegVideoRenderer: no video decoder is built)
//   jni/<ABI>/libffmpegJNI.so    the JNI wrapper with FFmpeg linked statically, aligned to 16 KB pages
//   AndroidManifest.xml, R.txt
// Run it again and commit the AAR after changing the Media3 version (android/maven), the FFmpeg version or the decoder list.
//
// It runs on Linux and macOS, since FFmpeg's configure is a shell script; on Windows use WSL or the "FFmpeg extension" GitHub workflow.
// Needs: the Android NDK (ANDROID_NDK_HOME, else the newest under ndk/ in the SDK), CMake 3.21+ with ninja (the SDK's, else the PATH's),
// make, git, JDK 17 and platforms;android-36. The sources are cached in .nsh/ffmpeg.
//
// Usage: node ext/ntv-player/android/ffmpeg/build.mjs [--abi arm64-v8a --abi ...]
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { androidSdk, javac, newest } from "../../../../tools/lib/java.mjs";
import { isMain, main, repo, run, which, windows } from "../../../../tools/lib/run.mjs";
import { android, classesJar, compileClasspath, filesUnder, writeAar } from "../aar.mjs";

/** The same as the Media3 in android/maven (checked below). */
export const MEDIA3_VERSION = "1.11.1";
/** Media3 decoder_ffmpeg's README recommends the 6.0 branch: its newest stable release. */
export const FFMPEG_TAG = "n6.0.1";
/**
 * The audio formats phone decoders generally lack: AC-3 / E-AC-3 (Dolby Digital, Dolby Digital Plus), DTS (dca, including the DTS-HD
 * core), TrueHD / MLP (lossless Blu-ray audio) and ALAC; FLAC, MP3, AAC and PCM usually come with the system and are built in as a
 * fallback (the same list as Jellyfin's). The system decoders keep what they handle (the extensions come after them).
 */
export const DECODERS = ["flac", "alac", "pcm_mulaw", "pcm_alaw", "mp3", "aac", "ac3", "eac3", "dca", "mlp", "truehd"];
/** nsh's minimum API (Android 8). */
const MIN_SDK = 26;
/** The nullness annotations Media3's sources use (only to compile, not packed into the AAR), pinned by version and SHA-256. */
const CHECKER_QUAL = { version: "4.4.0", sha256: "5fcfce0ac50f42b17b7d75023d5afd64211f1bc8ee9a1dea3b4d9e637ae97e9e" };
/** nsh packages these ABIs, so an AAR with native code has to cover all of them. */
const ABIS = ["arm64-v8a", "armeabi-v7a", "x86_64"];

/** Builds the AAR: FFmpeg, the JNI wrapper for each ABI, the Java classes. */
const buildExtension = async () => {
  if (windows) throw new Error("FFmpeg's configure needs a Unix shell: run this on Linux, macOS or WSL, or use the FFmpeg extension workflow");
  const { values } = parseArgs({ options: { abi: { type: "string", multiple: true, default: ABIS } } });
  const here = path.join(android, "ffmpeg");
  if (!existsSync(path.join(android, "maven", "androidx.media3", `media3-exoplayer-${MEDIA3_VERSION}.aar`))) {
    throw new Error(`android/maven has no Media3 ${MEDIA3_VERSION}: change MEDIA3_VERSION here after upgrading Media3`);
  }
  const tools = toolchain();

  // Sources, cached in .nsh/ffmpeg (not in Git)
  const cache = path.join(repo, ".nsh", "ffmpeg");
  mkdirSync(cache, { recursive: true });
  const media = path.join(cache, `media-${MEDIA3_VERSION}`);
  if (!existsSync(media)) {
    console.log(`==> Media3 ${MEDIA3_VERSION} decoder_ffmpeg`);
    run("git", ["clone", "--quiet", "--depth", "1", "--branch", MEDIA3_VERSION, "--filter=blob:none", "--sparse", "https://github.com/androidx/media.git", media]);
    run("git", ["-C", media, "sparse-checkout", "set", "libraries/decoder_ffmpeg"]);
  }
  const ffmpeg = path.join(cache, `ffmpeg-${FFMPEG_TAG}`);
  if (!existsSync(ffmpeg)) {
    console.log(`==> FFmpeg ${FFMPEG_TAG}`);
    run("git", ["-c", "core.autocrlf=false", "clone", "--quiet", "--depth", "1", "--branch", FFMPEG_TAG, "https://github.com/FFmpeg/FFmpeg.git", ffmpeg]);
  }
  const checkerQual = path.join(cache, `checker-qual-${CHECKER_QUAL.version}.jar`);
  if (!existsSync(checkerQual)) await download(checkerQual);
  const module = path.join(media, "libraries", "decoder_ffmpeg", "src", "main");

  const build = path.join(cache, "build");
  rmSync(build, { recursive: true, force: true });
  mkdirSync(build);
  try {
    // 1. FFmpeg's static libraries
    rmSync(path.join(ffmpeg, "android-libs"), { recursive: true, force: true });
    run("bash", [path.join(here, "build-ffmpeg.sh"), ffmpeg, tools.bin, String(MIN_SDK), values.abi.join(","), ...DECODERS]);

    // 2. The JNI wrapper: Media3's CMakeLists.txt unchanged, taking the headers and android-libs from ffmpeg/ beside it
    const jni = path.join(build, "jni");
    cpSync(path.join(module, "jni"), jni, { recursive: true });
    symlinkSync(ffmpeg, path.join(jni, "ffmpeg"), "dir");
    const libraries = [];
    for (const abi of values.abi) {
      console.log(`==> libffmpegJNI.so ${abi}`);
      const out = path.join(build, `cmake-${abi}`);
      run(tools.cmake, [
        "-S", jni, "-B", out, "-G", "Ninja", `-DCMAKE_MAKE_PROGRAM=${tools.ninja}`,
        `-DCMAKE_TOOLCHAIN_FILE=${path.join(tools.ndk, "build", "cmake", "android.toolchain.cmake")}`,
        `-DANDROID_ABI=${abi}`, `-DANDROID_PLATFORM=android-${MIN_SDK}`, "-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON", "-DCMAKE_BUILD_TYPE=Release",
      ]);
      run(tools.cmake, ["--build", out]);
      const stripped = path.join(out, "libffmpegJNI.stripped.so");
      run(path.join(tools.bin, "llvm-strip"), ["--strip-unneeded", "-o", stripped, path.join(out, "libffmpegJNI.so")]);
      libraries.push({ name: `jni/${abi}/libffmpegJNI.so`, data: readFileSync(stripped) });
    }

    // 3. The Java classes
    const java = path.join(module, "java");
    const sources = filesUnder(java)
      .filter((f) => f.endsWith(".java") && !f.endsWith("/ExperimentalFfmpegVideoRenderer.java"))
      .map((f) => path.join(java, f));
    const classes = path.join(build, "classes");
    javac({ sources, classpath: [...compileClasspath(build), checkerQual], out: classes, work: build });

    // 4. The AAR, replacing one built for another Media3 version
    const aar = path.join(here, `media3-decoder-ffmpeg-${MEDIA3_VERSION}.aar`);
    for (const old of readdirSync(here).filter((n) => /^media3-decoder-ffmpeg-.*\.aar$/.test(n))) rmSync(path.join(here, old));
    writeAar({ out: aar, manifest: path.join(here, "AndroidManifest.xml"), classes: classesJar(classes, { deflate: true }), extra: libraries, deflate: true });
    console.log(`built ${path.relative(repo, aar)} (Media3 ${MEDIA3_VERSION}, FFmpeg ${FFMPEG_TAG}, ${values.abi.join(" / ")})`);
  } finally {
    // Only the build directory goes; the sources stay cached
    rmSync(build, { recursive: true, force: true });
  }
};

if (isMain(import.meta.url)) main(buildExtension);

/** The NDK, its LLVM tools and CMake with ninja. */
function toolchain() {
  const sdk = androidSdk();
  const hasToolchainFile = (dir) => existsSync(path.join(dir, "build", "cmake", "android.toolchain.cmake"));
  const ndk = process.env.ANDROID_NDK_HOME || newest(path.join(sdk, "ndk"), hasToolchainFile);
  if (!ndk || !hasToolchainFile(ndk)) throw new Error("Android NDK not found: set ANDROID_NDK_HOME or install ndk;<version> with sdkmanager");
  const prebuilt = path.join(ndk, "toolchains", "llvm", "prebuilt");
  const host = readdirSync(prebuilt).find((n) => /^(linux|darwin)-/.test(n));
  if (!host) throw new Error(`no Linux or macOS toolchain in ${prebuilt}`);
  const sdkCmake = newest(path.join(sdk, "cmake"), (dir) => {
    const [major, minor] = path.basename(dir).split(".").map(Number);
    return major > 3 || (major === 3 && minor >= 21);
  });
  const cmake = sdkCmake ? path.join(sdkCmake, "bin", "cmake") : which("cmake");
  const ninja = sdkCmake ? path.join(sdkCmake, "bin", "ninja") : which("ninja");
  if (!cmake || !ninja) throw new Error('CMake 3.21+ with ninja not found: sdkmanager "cmake;3.22.1"');
  return { ndk, bin: path.join(prebuilt, host, "bin"), cmake, ninja };
}

/** Downloads checker-qual and checks its SHA-256 before keeping it. */
async function download(file) {
  const { version, sha256 } = CHECKER_QUAL;
  console.log(`==> checker-qual ${version}`);
  const response = await fetch(`https://repo1.maven.org/maven2/org/checkerframework/checker-qual/${version}/checker-qual-${version}.jar`);
  if (!response.ok) throw new Error(`checker-qual download failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error(`checker-qual ${version} does not match its SHA-256`);
  writeFileSync(`${file}.part`, bytes);
  renameSync(`${file}.part`, file);
}
