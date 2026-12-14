// Pinned upstream sources and metadata for NTV's self-compiled non-GPL (LGPL-2.1-or-later)
// Windows x86_64 `libmpv-2.dll`.
//
// Core playback dependencies (`ffmpeg`, `libplacebo`, `dav1d`, `libass`, `freetype`, `fribidi`,
// `harfbuzz`, `libunibreak`, `libpng`, `uchardet`, `libxml2`, `libiconv`) are imported directly
// from `ext/ntv-player/android/mpv/build.mjs` so Android and Windows never drift.
// Windows pins `mpv` to `v0.41.0` (which adds `d3d11-output-mode=composition`,
// `d3d11-composition-size`, and `display-swapchain` needed for DirectComposition overlay rendering
// while remaining compatible with FFmpeg `n7.1.6` and libplacebo `v7.351.0`), replaces mbedTLS
// with native Windows Schannel (`--enable-schannel`, keeping FFmpeg at strict LGPL-2.1-or-later
// without `--enable-version3`), enables DirectWrite in libass/HarfBuzz, and adds zlib +
// SPIRV-Cross + shaderc (with its DEPS-pinned glslang/SPIRV-Headers/SPIRV-Tools) required by
// mpv and libplacebo for the Direct3D 11 (`d3d11` + `gpu-next`) backend.
import { LIBICONV, SELF_BUILD_DEPS } from "../../ext/ntv-player/android/mpv/build.mjs";

/** Windows mpv release tag (v0.41.0 adds D3D11 DirectComposition swapchain output mode). */
export const WINDOWS_MPV_RELEASE = {
  repo: "https://github.com/mpv-player/mpv.git",
  tag: "v0.41.0",
  version: "0.41.0",
  license: "LGPL-2.1-or-later",
};

/** Pinned llvm-mingw UCRT cross-toolchain for ubuntu-24.04 runners (verified by SHA-256). */
export const LLVM_MINGW = {
  version: "20261202",
  asset: "llvm-mingw-20261202-ucrt-ubuntu-22.04-x86_64.tar.xz",
  url: "https://github.com/mstorsjo/llvm-mingw/releases/download/20261202/llvm-mingw-20261202-ucrt-ubuntu-22.04-x86_64.tar.xz",
  sha256: "a6e2251b0e80035795726afe6b8f5be7c095826ff28434188ce18c4b82f0802b",
};

/**
 * Windows-only static dependencies (all permissive/Apache-2.0/MIT/BSD/Zlib, zero GPL).
 * `glslang`, `spirv-headers`, and `spirv-tools` revisions come straight from `google/shaderc`
 * `v2025.5`'s `DEPS` file so `shaderc` always builds against its tested companion commits.
 */
export const WINDOWS_EXTRA_DEPS = {
  zlib: {
    repo: "https://github.com/madler/zlib.git",
    tag: "v1.3.1",
    version: "1.3.1",
    license: "Zlib",
  },
  "spirv-cross": {
    repo: "https://github.com/KhronosGroup/SPIRV-Cross.git",
    tag: "vulkan-sdk-1.4.341.0",
    version: "1.4.341.0",
    license: "Apache-2.0",
  },
  shaderc: {
    repo: "https://github.com/google/shaderc.git",
    tag: "v2025.5",
    version: "2025.5",
    license: "Apache-2.0",
  },
  glslang: {
    repo: "https://github.com/KhronosGroup/glslang.git",
    rev: "7a47e2531cb334982b2a2dd8513dca0a3de4373d",
    version: "7a47e2531c",
    license: "BSD-3-Clause AND Apache-2.0",
  },
  "spirv-headers": {
    repo: "https://github.com/KhronosGroup/SPIRV-Headers.git",
    rev: "b824a462d4256d720bebb40e78b9eb8f78bbb305",
    version: "b824a462d4",
    license: "MIT",
  },
  "spirv-tools": {
    repo: "https://github.com/KhronosGroup/SPIRV-Tools.git",
    rev: "262bdab48146c937467f826699a40da0fdfc0f1a",
    version: "262bdab481",
    license: "Apache-2.0",
  },
};

/** Full map of git-cloned dependencies for the Windows LGPL libmpv build (mbedTLS omitted: Schannel used). */
export const WINDOWS_BUILD_DEPS = (() => {
  const deps = { ...WINDOWS_EXTRA_DEPS };
  for (const [name, info] of Object.entries(SELF_BUILD_DEPS)) {
    if (name === "mbedtls") continue;
    if (name === "mpv") {
      deps.mpv = WINDOWS_MPV_RELEASE;
    } else if (name === "ffmpeg") {
      deps.ffmpeg = { ...info, license: "LGPL-2.1-or-later" };
    } else {
      deps[name] = info;
    }
  }
  return deps;
})();

export { LIBICONV };

/** Default GitHub prerelease asset archive name published by `.github/workflows/mpv-windows.yml`. */
export const WINDOWS_MPV_ARCHIVE = "ntv-libmpv-windows-x86_64.zip";

/** Metadata embedded as `ntv-mpv-metadata.json` in the Windows libmpv zip and read by `tools/licenses.mjs`. */
export function windowsBuildMetadata() {
  const components = {};
  for (const [name, info] of Object.entries(WINDOWS_BUILD_DEPS)) {
    components[name] = { version: info.version, license: info.license };
  }
  components.libiconv = { version: LIBICONV.version, license: LIBICONV.license };
  return {
    origin: "self-build",
    target: "windows-x86_64",
    sourceRepo: "tools/mpv-windows/",
    toolchain: `llvm-mingw-${LLVM_MINGW.version}-ucrt`,
    mpvApiVersion: "2.5",
    components,
    features: {
      libplacebo: true,
      gpuNext: true,
      d3d11: true,
      d3d11va: true,
      dxva2: true,
      wasapi: true,
      directwrite: true,
      schannel: true,
      uchardet: true,
      iconv: true,
      vvc: true,
    },
  };
}
