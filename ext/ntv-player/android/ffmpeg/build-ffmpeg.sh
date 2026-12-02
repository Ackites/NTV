#!/usr/bin/env bash
# Builds FFmpeg's static libraries (libavcodec, libswresample, libavutil) for each ABI with the Android NDK; called by build.mjs.
#
# Arguments: <FFmpeg source dir> <NDK toolchain bin dir> <minimum API> <comma separated ABIs> <decoders...>
# Output: <FFmpeg source dir>/android-libs/<ABI>/lib*.a, the layout Media3 decoder_ffmpeg's CMakeLists.txt expects (static libraries
# from jni/ffmpeg/android-libs/<ABI>, headers from jni/ffmpeg), so it builds inside the source tree as Media3's build_ffmpeg.sh does.
# The configure flags (audio decoding and resampling only, everything else off) follow Media3's; only the three ABIs nsh packages are built.
# Written for bash 3.2 too (macOS).
set -euo pipefail

FFMPEG_DIR="$1"
TOOLCHAIN="$2"
API="$3"
IFS=',' read -r -a ABIS <<< "$4"
DECODERS=("${@:5}")
JOBS="$(getconf _NPROCESSORS_ONLN 2> /dev/null || echo 4)"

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
            # No assembly, as in Media3's script (no nasm needed; x86_64 only serves emulators)
            arch=x86_64; cpu=x86-64; target="x86_64-linux-android${API}"; asm=(--disable-asm) ;;
        *)
            echo "unsupported ABI: ${abi}" >&2; exit 1 ;;
    esac
    echo "==> FFmpeg ${abi}"
    ./configure \
        --libdir="android-libs/${abi}" \
        --arch="${arch}" \
        --cpu="${cpu}" \
        --cc="${TOOLCHAIN}/${target}-clang" \
        --cxx="${TOOLCHAIN}/${target}-clang++" \
        --nm="${TOOLCHAIN}/llvm-nm" \
        --ar="${TOOLCHAIN}/llvm-ar" \
        --ranlib="${TOOLCHAIN}/llvm-ranlib" \
        --strip="${TOOLCHAIN}/llvm-strip" \
        --extra-cflags="${extra_cflags}" \
        --extra-ldflags="${extra_ldflags}" \
        ${asm[@]+"${asm[@]}"} \
        "${COMMON_OPTIONS[@]}"
    make -j"${JOBS}"
    make install-libs
    make clean
done
