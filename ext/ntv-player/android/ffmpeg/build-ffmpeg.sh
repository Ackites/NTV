#!/bin/bash
# Builds FFmpeg's static libraries (libavcodec / libswresample / libavutil) for each ABI in MSYS2; called by build.ps1 and never run on its own.
#
# Arguments: <FFmpeg source dir> <NDK dir> <minimum API> <comma separated ABIs> <decoders...>
# Output: <FFmpeg source dir>/android-libs/<ABI>/lib*.a. The layout matches what Media3 decoder_ffmpeg's CMakeLists.txt expects
# (it takes the static libraries from jni/ffmpeg/android-libs/<ABI> and the headers from jni/ffmpeg), so this builds inside the source tree like Media3's build_ffmpeg.sh.
#
# The difference from Media3's build_ffmpeg.sh: the Windows NDK has no directly executable compiler such as `<target><api>-clang` (only .cmd wrappers),
# so a small script calling clang.exe --target=... stands in as cc / cxx for each target; only the three ABIs nsh packaging supports are built (no x86).
# The configure flags (audio decoding and resampling only, everything else off) follow Media3's.
set -euo pipefail

FFMPEG_DIR="$1"
NDK_DIR="$2"
API="$3"
IFS=',' read -r -a ABIS <<< "$4"
DECODERS=("${@:5}")

TOOLCHAIN="${NDK_DIR}/toolchains/llvm/prebuilt/windows-x86_64/bin"
[[ -x "${TOOLCHAIN}/clang.exe" ]] || { echo "NDK 里没有 ${TOOLCHAIN}/clang.exe" >&2; exit 1; }
JOBS="$(nproc 2> /dev/null || echo 4)"

COMMON_OPTIONS=(
    --target-os=android
    --enable-cross-compile
    --enable-static
    --disable-shared
    --disable-doc
    --disable-programs
    --disable-everything
    --disable-avdevice
    --disable-avformat
    --disable-swscale
    --disable-postproc
    --disable-avfilter
    --disable-symver
    --enable-swresample
    --extra-ldexeflags=-pie
    --disable-v4l2-m2m
    --disable-vulkan
    --disable-debug
)
for decoder in "${DECODERS[@]}"; do
    COMMON_OPTIONS+=("--enable-decoder=${decoder}")
done

# The compiler wrapper: clang.exe with the target triple (API level included)
WRAPPERS="${FFMPEG_DIR}/android-wrappers"
mkdir -p "${WRAPPERS}"
wrap() {
    local target="$1"
    for tool in clang clang++; do
        printf '#!/bin/sh\nexec "%s/%s.exe" --target=%s "$@"\n' "${TOOLCHAIN}" "${tool}" "${target}" > "${WRAPPERS}/${target}-${tool}"
        chmod +x "${WRAPPERS}/${target}-${tool}"
    done
}

cd "${FFMPEG_DIR}"
for abi in "${ABIS[@]}"; do
    extra_cflags=""
    extra_ldflags=""
    asm=()
    case "${abi}" in
        arm64-v8a)
            arch=aarch64; cpu=armv8-a; target="aarch64-linux-android${API}" ;;
        armeabi-v7a)
            arch=arm; cpu=armv7-a; target="armv7a-linux-androideabi${API}"
            extra_cflags="-march=armv7-a -mfloat-abi=softfp"
            extra_ldflags="-Wl,--fix-cortex-a8" ;;
        x86_64)
            # No assembly, as with Media3 (saving the nasm dependency; x86_64 only serves the emulator)
            arch=x86_64; cpu=x86-64; target="x86_64-linux-android${API}"; asm=(--disable-asm) ;;
        *)
            echo "不支持的 ABI：${abi}" >&2; exit 1 ;;
    esac
    wrap "${target}"
    echo "==> FFmpeg ${abi}"
    ./configure \
        --libdir="android-libs/${abi}" \
        --arch="${arch}" \
        --cpu="${cpu}" \
        --cc="${WRAPPERS}/${target}-clang" \
        --cxx="${WRAPPERS}/${target}-clang++" \
        --nm="${TOOLCHAIN}/llvm-nm.exe" \
        --ar="${TOOLCHAIN}/llvm-ar.exe" \
        --ranlib="${TOOLCHAIN}/llvm-ranlib.exe" \
        --strip="${TOOLCHAIN}/llvm-strip.exe" \
        --extra-cflags="${extra_cflags}" \
        --extra-ldflags="${extra_ldflags}" \
        "${asm[@]}" \
        "${COMMON_OPTIONS[@]}"
    make -j"${JOBS}"
    make install-libs
    make clean
done
