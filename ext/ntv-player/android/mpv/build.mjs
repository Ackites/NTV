// Builds NTV's self-compiled non-GPL (LGPL) `libmpv` Android AAR (`ext/ntv-player/android/mpv/ntv-libmpv.aar`).
//
// Runs on Linux and macOS (on Windows use WSL or trigger `.github/workflows/mpv.yml` via GitHub Actions).
// Sources are cached in `.nsh/mpv/src/` so repeated runs skip cloning/downloading.
// Every dependency version below is pinned to a verified upstream release tag and is strictly non-GPL:
//   - mpv v0.40.0 (-Dgpl=false -> LGPL-2.1-or-later)
//   - FFmpeg n7.1.6 (--disable-gpl --disable-nonfree; LGPL-3.0-or-later with mbedTLS, or strict LGPL-2.1-or-later with --no-mbedtls)
//   - libplacebo v7.351.0 (LGPL-2.1-or-later: OpenGL ES 3 `gpu-next` + Dolby Vision P5/P7/P8 reshaping & HDR tone-mapping)
//   - dav1d 1.5.5 (BSD-2-Clause: software AV1)
//   - libass 0.17.5 (ISC) + FreeType 2.13.3 (FTL) + FriBidi 1.0.18 (LGPL-2.1+) + HarfBuzz 10.4.0 (MIT) + libunibreak 8.0.1 (Zlib) + libpng 1.6.59 (libpng-2.0)
//   - GNU libiconv 1.18 (LGPL-2.1+) + uchardet 0.0.8 (MPL-1.1 / LGPL-2.1+: CJK subtitle charset auto-detection)
//   - libxml2 2.13.9 (MIT: FFmpeg DASH demuxer)
//   - mbedTLS 3.6.8 (Apache-2.0: FFmpeg HTTPS/TLS; omitted if `--no-mbedtls`)
//
// Usage:
//   node ext/ntv-player/android/mpv/build.mjs [--abi arm64-v8a --abi ...] [--no-mbedtls]
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { ABIS, androidSdk, newest } from "../../../../tools/lib/java.mjs";
import { isMain, main, repo, run, which, windows } from "../../../../tools/lib/run.mjs";
import { MPV_AAR, MPV_DIR, packAar } from "./pack-aar.mjs";

/** nsh's minimum Android API level (Android 8.0). */
const MIN_SDK = 26;

/** Pinned upstream dependency sources for reproducible LGPL self-builds. */
export const SELF_BUILD_DEPS = {
  mpv: { repo: "https://github.com/mpv-player/mpv.git", tag: "v0.40.0", version: "0.40.0", license: "LGPL-2.1-or-later" },
  ffmpeg: { repo: "https://github.com/FFmpeg/FFmpeg.git", tag: "n7.1.6", version: "n7.1.6", license: "LGPL-3.0-or-later" },
  libplacebo: {
    repo: "https://github.com/haasn/libplacebo.git",
    tag: "v7.351.0",
    version: "7.351.0",
    license: "LGPL-2.1-or-later",
    submodules: true,
  },
  dav1d: { repo: "https://code.videolan.org/videolan/dav1d.git", tag: "1.5.5", version: "1.5.5", license: "BSD-2-Clause" },
  libass: { repo: "https://github.com/libass/libass.git", tag: "0.17.5", version: "0.17.5", license: "ISC" },
  freetype: {
    repo: "https://gitlab.freedesktop.org/freetype/freetype.git",
    tag: "VER-2-13-3",
    version: "2.13.3",
    license: "FTL",
    submodules: true,
  },
  fribidi: { repo: "https://github.com/fribidi/fribidi.git", tag: "v1.0.18", version: "1.0.18", license: "LGPL-2.1-or-later" },
  harfbuzz: { repo: "https://github.com/harfbuzz/harfbuzz.git", tag: "10.4.0", version: "10.4.0", license: "MIT" },
  libunibreak: {
    repo: "https://github.com/adah1972/libunibreak.git",
    tag: "libunibreak_8_0_1",
    version: "8.0.1",
    license: "Zlib",
  },
  libpng: { repo: "https://github.com/pnggroup/libpng.git", tag: "v1.6.59", version: "1.6.59", license: "libpng-2.0" },
  uchardet: {
    repo: "https://gitlab.freedesktop.org/uchardet/uchardet.git",
    tag: "v0.0.8",
    version: "0.0.8",
    license: "MPL-1.1 OR LGPL-2.1-or-later",
  },
  libxml2: { repo: "https://gitlab.gnome.org/GNOME/libxml2.git", tag: "v2.13.9", version: "2.13.9", license: "MIT" },
  mbedtls: {
    repo: "https://github.com/Mbed-TLS/mbedtls.git",
    tag: "v3.6.8",
    version: "3.6.8",
    license: "Apache-2.0",
    submodules: true,
  },
};

/** GNU libiconv tarball (needed on Android API 26-27 for mpv `-Diconv=enabled` + uchardet). */
export const LIBICONV = {
  version: "1.18",
  url: "https://ftp.gnu.org/pub/gnu/libiconv/libiconv-1.18.tar.gz",
  license: "LGPL-2.1-or-later",
};

/** Builds the metadata object embedded in `ntv-libmpv.aar` and consumed by `tools/licenses.mjs`. */
export function selfBuildMetadata({ enableMbedtls = true } = {}) {
  const components = {};
  for (const [name, info] of Object.entries(SELF_BUILD_DEPS)) {
    if (name === "mbedtls" && !enableMbedtls) continue;
    components[name] = {
      version: info.version,
      license: name === "ffmpeg" && !enableMbedtls ? "LGPL-2.1-or-later" : info.license,
    };
  }
  components.libiconv = { version: LIBICONV.version, license: LIBICONV.license };
  return {
    origin: "self-build",
    sourceRepo: "ext/ntv-player/android/mpv/",
    mpvApiVersion: "2.5",
    components,
    features: {
      libplacebo: true,
      gpuNext: true,
      uchardet: true,
      iconv: true,
      vvc: true,
      mbedtls: enableMbedtls,
    },
  };
}

/** Clones a pinned tag into `dest` when not already cached. */
function clonePinned(name, { repo: url, tag, submodules = false }, srcDir) {
  const dest = path.join(srcDir, name);
  if (existsSync(dest)) return;
  console.log(`==> cloning ${name} (${tag})`);
  const args = ["-c", "core.autocrlf=false", "clone", "--quiet", "--depth", "1", "--branch", tag];
  if (submodules) args.push("--recurse-submodules", "--shallow-submodules");
  args.push(url, dest);
  run("git", args);
}

/** Downloads and unpacks GNU libiconv tarball into `srcDir/libiconv`. */
async function fetchLibiconv(srcDir) {
  const dest = path.join(srcDir, "libiconv");
  if (existsSync(dest)) return;
  console.log(`==> downloading libiconv ${LIBICONV.version}`);
  const tarball = path.join(srcDir, `libiconv-${LIBICONV.version}.tar.gz`);
  const response = await fetch(LIBICONV.url);
  if (!response.ok) throw new Error(`failed to download ${LIBICONV.url}: HTTP ${response.status}`);
  writeFileSync(tarball, Buffer.from(await response.arrayBuffer()));
  mkdirSync(dest, { recursive: true });
  run("tar", ["-xzf", tarball, "-C", dest, "--strip-components=1"]);
  rmSync(tarball, { force: true });
}

/** Resolves NDK, CMake 3.21+, Ninja, and required Unix build tools. */
function toolchain() {
  const sdk = androidSdk();
  const hasToolchainFile = (dir) => existsSync(path.join(dir, "build", "cmake", "android.toolchain.cmake"));
  const ndk = process.env.ANDROID_NDK_HOME || newest(path.join(sdk, "ndk"), hasToolchainFile);
  if (!ndk || !hasToolchainFile(ndk)) {
    throw new Error("Android NDK not found: set ANDROID_NDK_HOME or install ndk;27.1.12297006 via sdkmanager");
  }
  const sdkCmake = newest(path.join(sdk, "cmake"), (dir) => {
    const [major, minor] = path.basename(dir).split(".").map(Number);
    return major > 3 || (major === 3 && minor >= 21);
  });
  const cmake = sdkCmake ? path.join(sdkCmake, "bin", "cmake") : which("cmake");
  const ninja = sdkCmake ? path.join(sdkCmake, "bin", "ninja") : which("ninja");
  if (!cmake || !ninja) throw new Error('CMake 3.21+ with ninja not found: sdkmanager "cmake;3.22.1"');
  for (const tool of ["bash", "meson", "pkg-config", "make", "nasm", "autoconf", "automake", "libtool", "tar"]) {
    if (!which(tool)) throw new Error(`missing required Unix build tool: ${tool}`);
  }
  return { ndk, cmake, ninja };
}

const buildMpv = async () => {
  if (windows) {
    throw new Error(
      "Cross-compiling libmpv + FFmpeg from source requires a Unix shell (Linux, macOS, WSL, or `.github/workflows/mpv.yml`). " +
        "On Windows, use `node ext/ntv-player/android/mpv/pack-aar.mjs --prebuilt` to pack the audited LGPL prebuilt AAR.",
    );
  }
  const { values } = parseArgs({
    options: {
      abi: { type: "string", multiple: true, default: ABIS },
      "no-mbedtls": { type: "boolean", default: false },
      out: { type: "string", default: MPV_AAR },
    },
  });
  const enableMbedtls = !values["no-mbedtls"];
  const tools = toolchain();

  const cache = path.join(repo, ".nsh", "mpv");
  const srcDir = path.join(cache, "src");
  const workDir = path.join(cache, "work");
  const outDir = path.join(cache, "out");
  mkdirSync(srcDir, { recursive: true });
  rmSync(workDir, { recursive: true, force: true });
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  for (const [name, dep] of Object.entries(SELF_BUILD_DEPS)) {
    if (name === "mbedtls" && !enableMbedtls) continue;
    clonePinned(name, dep, srcDir);
  }
  await fetchLibiconv(srcDir);

  run(
    "bash",
    [
      path.join(MPV_DIR, "build-mpv.sh"),
      workDir,
      srcDir,
      outDir,
      tools.ndk,
      tools.cmake,
      tools.ninja,
      String(MIN_SDK),
      values.abi.join(","),
    ],
    { env: { ...process.env, ENABLE_MBEDTLS: enableMbedtls ? "1" : "0" } },
  );

  // When all release ABIs were built, pack and audit the deterministic NSH AAR.
  const allBuilt = ABIS.every((abi) => existsSync(path.join(outDir, abi, "libmpv.so")));
  if (allBuilt) {
    const abiBuffers = Object.fromEntries(ABIS.map((abi) => [abi, readFileSync(path.join(outDir, abi, "libmpv.so"))]));
    const metadata = selfBuildMetadata({ enableMbedtls });
    const { out, bytes, reports } = packAar({ abiBuffers, metadata, out: values.out, verify: true });
    console.log(`built ${path.relative(repo, out)} (${(bytes.length / 1024 / 1024).toFixed(2)} MB, self-build LGPL)`);
    for (const r of reports) {
      console.log(`  ${r.abi}: ${(r.sizeBytes / 1024 / 1024).toFixed(2)} MB | 16KB align OK | NEEDED=[${r.needed.join(", ")}]`);
    }
  } else {
    console.log(`built partial ABIs (${values.abi.join(", ")}) in ${path.relative(repo, outDir)}; build all 3 ABIs to pack ${path.basename(values.out)}`);
  }
};

if (isMain(import.meta.url)) main(buildMpv);
