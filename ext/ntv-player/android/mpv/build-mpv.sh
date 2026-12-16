#!/usr/bin/env bash
# Cross-compiles a self-contained non-GPL (LGPL) `libmpv.so` for Android (arm64-v8a, armeabi-v7a, x86_64)
# using Android NDK r27b+, aligned to 16 KB memory pages (`-Wl,-z,max-page-size=16384`).
#
# Stack built per ABI (all static into a single `libmpv.so` with zero non-system DT_NEEDED):
#   - mbedTLS (optional, default on: enables FFmpeg HTTPS/TLS; triggers FFmpeg `--enable-version3` -> LGPL-3.0-or-later;
#              set `ENABLE_MBEDTLS=0` for strict LGPL-2.1-or-later when all HTTPS flows through NTV's OkHttp bridge)
#   - dav1d (BSD-2-Clause: fast software AV1 decoding)
#   - libxml2 (MIT: FFmpeg DASH demuxer)
#   - libiconv (LGPL-2.1+: required on Android API 26-27 for mpv `-Diconv=enabled` + uchardet)
#   - uchardet (MPL-1.1 / LGPL-2.1+: CJK subtitle charset auto-detection: GBK/GB18030/Big5/Shift-JIS)
#   - libpng (libpng-2.0), FreeType (FTL), FriBidi (LGPL-2.1+), HarfBuzz (MIT), libunibreak (Zlib) -> libass (ISC)
#   - libplacebo (LGPL-2.1+: OpenGL ES 3 `gpu-next` renderer + built-in Dolby Vision P5/P7/P8 IPT-PQ reshaping & HDR tone-mapping)
#   - FFmpeg n7.1.6 (`--disable-gpl --disable-nonfree`, full LGPL decoders/demuxers/parsers/bsfs + MediaCodec JNI + VVC/Enhanced-FLV)
#   - mpv v0.40.0 (`-Dgpl=false -Dlibmpv=true -Dcplayer=false -Dlua=disabled`, exporting `av_jni_set_java_vm` & `mpv_lavc_set_java_vm`)
#
# Arguments: <work-dir> <src-dir> <out-dir> <ndk-dir> <cmake-bin> <ninja-bin> <min-api> <comma-separated-abis>
# Output:    <out-dir>/<abi>/libmpv.so
set -euo pipefail

WORK_DIR="$1"
SRC_DIR="$2"
OUT_DIR="$3"
NDK_DIR="$4"
CMAKE_BIN="$5"
NINJA_BIN="$6"
API="$7"
IFS=',' read -r -a ABIS <<< "$8"

ENABLE_MBEDTLS="${ENABLE_MBEDTLS:-1}"
JOBS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOLCHAIN_BIN="$(echo "${NDK_DIR}/toolchains/llvm/prebuilt/"*/bin)"
CMAKE_TOOLCHAIN="${NDK_DIR}/build/cmake/android.toolchain.cmake"

# Keep host tools findable while putting NDK LLVM binaries first.
export PATH="${TOOLCHAIN_BIN}:${PATH}"

# Applies the JNI JavaVM export patch to mpv idempotently.
patch_mpv() {
    local mpv_src="${SRC_DIR}/mpv"
    local patch_file="${SCRIPT_DIR}/patches/mpv-export-jni-vm.patch"
    if ! grep -q "mpv_lavc_set_java_vm" "${mpv_src}/include/mpv/client.h"; then
        git -C "${mpv_src}" apply "${patch_file}"
    fi
}

# Writes a Meson cross file for the current ABI sysroot.
write_meson_crossfile() {
    local crossfile="$1"
    local cpu_family="$2"
    local cpu="$3"
    local cc="$4"
    local cxx="$5"
    local prefix="$6"
    local extra_c="$7"
    local extra_ld="$8"

    cat > "${crossfile}" <<EOF
[built-in options]
buildtype = 'release'
default_library = 'static'
wrap_mode = 'nodownload'
c_args = ['-I${prefix}/include', '-fPIC'${extra_c}]
cpp_args = ['-I${prefix}/include', '-fPIC'${extra_c}]
c_link_args = ['-L${prefix}/lib', '-Wl,-z,max-page-size=16384'${extra_ld}]
cpp_link_args = ['-L${prefix}/lib', '-Wl,-z,max-page-size=16384'${extra_ld}]

[binaries]
c = '${cc}'
cpp = '${cxx}'
ar = '${TOOLCHAIN_BIN}/llvm-ar'
nm = '${TOOLCHAIN_BIN}/llvm-nm'
strip = '${TOOLCHAIN_BIN}/llvm-strip'
pkg-config = 'pkg-config'

[host_machine]
system = 'android'
cpu_family = '${cpu_family}'
cpu = '${cpu}'
endian = 'little'
EOF
}

build_cmake_static() {
    local name="$1"
    local src="$2"
    local bdir="$3"
    local abi="$4"
    local prefix="$5"
    shift 5
    echo "  -> ${name} (${abi})"
    rm -rf "${bdir}"
    "${CMAKE_BIN}" -S "${src}" -B "${bdir}" -G Ninja \
        -DCMAKE_MAKE_PROGRAM="${NINJA_BIN}" \
        -DCMAKE_TOOLCHAIN_FILE="${CMAKE_TOOLCHAIN}" \
        -DANDROID_ABI="${abi}" \
        -DANDROID_PLATFORM="android-${API}" \
        -DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_POSITION_INDEPENDENT_CODE=ON \
        -DCMAKE_INSTALL_PREFIX="${prefix}" \
        -DCMAKE_INSTALL_LIBDIR=lib \
        -DCMAKE_PREFIX_PATH="${prefix}" \
        -DCMAKE_FIND_ROOT_PATH="${prefix}" \
        -DCMAKE_FIND_ROOT_PATH_MODE_PACKAGE=BOTH \
        -DCMAKE_FIND_ROOT_PATH_MODE_LIBRARY=BOTH \
        -DCMAKE_FIND_ROOT_PATH_MODE_INCLUDE=BOTH \
        "$@"
    "${CMAKE_BIN}" --build "${bdir}" -j "${JOBS}"
    "${CMAKE_BIN}" --install "${bdir}"
}

build_abi() {
    local abi="$1"
    local arch cpu cpu_family triple cc_triple ffmpeg_asm_flags=()
    local extra_c_meson="" extra_cflags="" extra_ldflags=""

    case "${abi}" in
        arm64-v8a)
            arch="aarch64"
            cpu="armv8-a"
            cpu_family="aarch64"
            triple="aarch64-linux-android"
            cc_triple="aarch64-linux-android${API}"
            ;;
        armeabi-v7a)
            arch="arm"
            cpu="armv7-a"
            cpu_family="arm"
            triple="arm-linux-androideabi"
            cc_triple="armv7a-linux-androideabi${API}"
            extra_cflags="-march=armv7-a -mfpu=neon"
            extra_c_meson=", '-march=armv7-a', '-mfpu=neon'"
            extra_ldflags="-Wl,--fix-cortex-a8"
            ;;
        x86_64)
            arch="x86_64"
            cpu="x86-64"
            cpu_family="x86_64"
            triple="x86_64-linux-android"
            cc_triple="x86_64-linux-android${API}"
            ;;
        *)
            echo "unsupported ABI: ${abi}" >&2
            exit 1
            ;;
    esac

    echo "==================== Building LGPL libmpv for ${abi} ===================="
    local abi_work="${WORK_DIR}/${abi}"
    local prefix="${abi_work}/prefix"
    local crossfile="${abi_work}/crossfile.txt"
    rm -rf "${abi_work}"
    mkdir -p "${prefix}/lib/pkgconfig" "${prefix}/include" "${OUT_DIR}/${abi}"

    local cc="${TOOLCHAIN_BIN}/${cc_triple}-clang"
    local cxx="${TOOLCHAIN_BIN}/${cc_triple}-clang++"
    local ar="${TOOLCHAIN_BIN}/llvm-ar"
    local ranlib="${TOOLCHAIN_BIN}/llvm-ranlib"
    local nm="${TOOLCHAIN_BIN}/llvm-nm"
    local strip="${TOOLCHAIN_BIN}/llvm-strip"

    export PKG_CONFIG_LIBDIR="${prefix}/lib/pkgconfig"
    export PKG_CONFIG_SYSROOT_DIR=""
    unset PKG_CONFIG_PATH

    write_meson_crossfile "${crossfile}" "${cpu_family}" "${cpu}" "${cc}" "${cxx}" "${prefix}" "${extra_c_meson}" ""

    # 1. mbedTLS (Apache-2.0; optional — enables FFmpeg HTTPS/TLS at LGPL-3.0-or-later)
    if [ "${ENABLE_MBEDTLS}" = "1" ]; then
        build_cmake_static "mbedtls" "${SRC_DIR}/mbedtls" "${abi_work}/build-mbedtls" "${abi}" "${prefix}" \
            -DENABLE_TESTING=OFF \
            -DENABLE_PROGRAMS=OFF \
            -DUSE_STATIC_MBEDTLS_LIBRARY=ON \
            -DUSE_SHARED_MBEDTLS_LIBRARY=OFF \
            -DMBEDTLS_FATAL_WARNINGS=OFF
    fi

    # 2. dav1d (BSD-2-Clause: high-speed software AV1 decoder)
    echo "  -> dav1d (${abi})"
    meson setup "${abi_work}/build-dav1d" "${SRC_DIR}/dav1d" \
        --cross-file "${crossfile}" \
        --prefix="${prefix}" \
        --libdir=lib \
        -Denable_tools=false \
        -Denable_tests=false \
        -Denable_examples=false \
        -Denable_docs=false \
        -Dstack_alignment=16
    "${NINJA_BIN}" -C "${abi_work}/build-dav1d" -j "${JOBS}"
    "${NINJA_BIN}" -C "${abi_work}/build-dav1d" install

    # 3. libxml2 (MIT: FFmpeg DASH manifest parser)
    build_cmake_static "libxml2" "${SRC_DIR}/libxml2" "${abi_work}/build-libxml2" "${abi}" "${prefix}" \
        -DBUILD_SHARED_LIBS=OFF \
        -DLIBXML2_WITH_PYTHON=OFF \
        -DLIBXML2_WITH_TESTS=OFF \
        -DLIBXML2_WITH_PROGRAMS=OFF \
        -DLIBXML2_WITH_LZMA=OFF \
        -DLIBXML2_WITH_ZLIB=ON \
        -DLIBXML2_WITH_ICONV=OFF \
        -DLIBXML2_WITH_HTTP=OFF \
        -DLIBXML2_WITH_FTP=OFF \
        -DLIBXML2_WITH_HTML=OFF

    # 4. GNU libiconv (LGPL-2.1+: Android API 26-27 bionic lacks iconv; required by mpv uchardet)
    echo "  -> libiconv (${abi})"
    mkdir -p "${abi_work}/build-libiconv"
    (
        cd "${abi_work}/build-libiconv"
        CC="${cc}" AR="${ar}" RANLIB="${ranlib}" NM="${nm}" STRIP="${strip}" \
        CFLAGS="-O2 -fPIC ${extra_cflags}" \
        LDFLAGS="-Wl,-z,max-page-size=16384 ${extra_ldflags}" \
        "${SRC_DIR}/libiconv/configure" \
            --host="${triple}" \
            --prefix="${prefix}" \
            --enable-static \
            --disable-shared \
            --disable-nls \
            --with-pic
        make -j "${JOBS}"
        make install
    )

    # 5. uchardet (MPL-1.1 / LGPL-2.1+: CJK subtitle charset auto-detection)
    build_cmake_static "uchardet" "${SRC_DIR}/uchardet" "${abi_work}/build-uchardet" "${abi}" "${prefix}" \
        -DBUILD_SHARED_LIBS=OFF \
        -DBUILD_BINARY=OFF \
        -DBUILD_STATIC=ON
    if [ -f "${prefix}/lib/pkgconfig/uchardet.pc" ]; then
        sed -i '/^Libs:/ s|$| -lc++_static -lc++abi|' "${prefix}/lib/pkgconfig/uchardet.pc"
    fi

    # 6. libpng (libpng-2.0)
    build_cmake_static "libpng" "${SRC_DIR}/libpng" "${abi_work}/build-libpng" "${abi}" "${prefix}" \
        -DPNG_SHARED=OFF \
        -DPNG_STATIC=ON \
        -DPNG_TESTS=OFF \
        -DPNG_TOOLS=OFF

    # 7. FreeType (FTL)
    echo "  -> freetype (${abi})"
    meson setup "${abi_work}/build-freetype" "${SRC_DIR}/freetype" \
        --cross-file "${crossfile}" \
        --prefix="${prefix}" \
        --libdir=lib \
        -Dpng=enabled \
        -Dzlib=system \
        -Dbzip2=disabled \
        -Dbrotli=disabled \
        -Dharfbuzz=disabled \
        -Dtests=disabled
    "${NINJA_BIN}" -C "${abi_work}/build-freetype" -j "${JOBS}"
    "${NINJA_BIN}" -C "${abi_work}/build-freetype" install

    # 8. FriBidi (LGPL-2.1+)
    echo "  -> fribidi (${abi})"
    meson setup "${abi_work}/build-fribidi" "${SRC_DIR}/fribidi" \
        --cross-file "${crossfile}" \
        --prefix="${prefix}" \
        --libdir=lib \
        -Ddocs=false \
        -Dtests=false \
        -Dbin=false
    "${NINJA_BIN}" -C "${abi_work}/build-fribidi" -j "${JOBS}"
    "${NINJA_BIN}" -C "${abi_work}/build-fribidi" install

    # 9. HarfBuzz (MIT)
    echo "  -> harfbuzz (${abi})"
    meson setup "${abi_work}/build-harfbuzz" "${SRC_DIR}/harfbuzz" \
        --cross-file "${crossfile}" \
        --prefix="${prefix}" \
        --libdir=lib \
        -Dfreetype=enabled \
        -Dglib=disabled \
        -Dgobject=disabled \
        -Dcairo=disabled \
        -Dicu=disabled \
        -Dtests=disabled \
        -Ddocs=disabled \
        -Dutilities=disabled
    "${NINJA_BIN}" -C "${abi_work}/build-harfbuzz" -j "${JOBS}"
    "${NINJA_BIN}" -C "${abi_work}/build-harfbuzz" install

    # 10. libunibreak (Zlib)
    echo "  -> libunibreak (${abi})"
    if [ ! -f "${SRC_DIR}/libunibreak/configure" ]; then
        (cd "${SRC_DIR}/libunibreak" && ./autogen.sh)
    fi
    mkdir -p "${abi_work}/build-libunibreak"
    (
        cd "${abi_work}/build-libunibreak"
        CC="${cc}" AR="${ar}" RANLIB="${ranlib}" NM="${nm}" STRIP="${strip}" \
        CFLAGS="-O2 -fPIC ${extra_cflags}" \
        LDFLAGS="-Wl,-z,max-page-size=16384 ${extra_ldflags}" \
        "${SRC_DIR}/libunibreak/configure" \
            --host="${triple}" \
            --prefix="${prefix}" \
            --enable-static \
            --disable-shared \
            --with-pic
        make -j "${JOBS}"
        make install
    )

    # 11. libass (ISC: full ASS/SSA subtitle renderer)
    echo "  -> libass (${abi})"
    local ass_asm="enabled"
    if [ "${abi}" = "armeabi-v7a" ]; then
        ass_asm="disabled"
    fi
    meson setup "${abi_work}/build-libass" "${SRC_DIR}/libass" \
        --cross-file "${crossfile}" \
        --prefix="${prefix}" \
        --libdir=lib \
        -Dfontconfig=disabled \
        -Ddirectwrite=disabled \
        -Dcoretext=disabled \
        -Dlibunibreak=enabled \
        -Dasm="${ass_asm}" \
        -Dtest=disabled \
        -Dcompare=disabled \
        -Dprofile=disabled \
        -Dfuzz=disabled
    "${NINJA_BIN}" -C "${abi_work}/build-libass" -j "${JOBS}"
    "${NINJA_BIN}" -C "${abi_work}/build-libass" install

    # 12. libplacebo (LGPL-2.1+: OpenGL ES 3 `gpu-next` + Dolby Vision P5/P7/P8 reshaping & HDR tone-mapping)
    echo "  -> libplacebo (${abi})"
    meson setup "${abi_work}/build-libplacebo" "${SRC_DIR}/libplacebo" \
        --cross-file "${crossfile}" \
        --prefix="${prefix}" \
        --libdir=lib \
        -Dopengl=enabled \
        -Ddovi=enabled \
        -Dvulkan=disabled \
        -Dshaderc=disabled \
        -Dglslang=disabled \
        -Dlcms=disabled \
        -Dlibdovi=disabled \
        -Dunwind=disabled \
        -Ddemos=false \
        -Dtests=false \
        -Dbench=false \
        -Dfuzz=false
    "${NINJA_BIN}" -C "${abi_work}/build-libplacebo" -j "${JOBS}"
    "${NINJA_BIN}" -C "${abi_work}/build-libplacebo" install
    # Meson #11300 workaround: static libplacebo requires C++ runtime symbols when linked from C.
    sed -i '/^Libs:/ s|$| -lc++_static -lc++abi|' "${prefix}/lib/pkgconfig/libplacebo.pc"

    # 13. FFmpeg n7.1.6 (strictly non-GPL; full decoders/demuxers/parsers/bsfs + MediaCodec JNI)
    echo "  -> ffmpeg (${abi})"
    local ffmpeg_tls_flags=()
    if [ "${ENABLE_MBEDTLS}" = "1" ]; then
        # FFmpeg lists mbedtls in EXTERNAL_LIBRARY_VERSION3_LIST (Apache-2.0 <-> LGPL-3.0-or-later).
        ffmpeg_tls_flags=(--enable-version3 --enable-mbedtls)
    fi
    if [ "${abi}" = "x86_64" ]; then
        ffmpeg_asm_flags=(--x86asmexe=nasm)
    fi
    mkdir -p "${abi_work}/build-ffmpeg"
    (
        cd "${abi_work}/build-ffmpeg"
        "${SRC_DIR}/ffmpeg/configure" \
            --target-os=android \
            --enable-cross-compile \
            --cross-prefix="${triple}-" \
            --arch="${arch}" \
            --cpu="${cpu}" \
            --cc="${cc}" \
            --cxx="${cxx}" \
            --ar="${ar}" \
            --nm="${nm}" \
            --ranlib="${ranlib}" \
            --strip="${strip}" \
            --pkg-config=pkg-config \
            --pkg-config-flags=--static \
            --prefix="${prefix}" \
            --extra-cflags="-I${prefix}/include -fPIC ${extra_cflags}" \
            --extra-ldflags="-L${prefix}/lib -Wl,-z,max-page-size=16384 ${extra_ldflags}" \
            --disable-gpl \
            --disable-nonfree \
            --enable-static \
            --disable-shared \
            --disable-doc \
            --disable-programs \
            --disable-avdevice \
            --disable-postproc \
            --disable-devices \
            --disable-muxers \
            --disable-encoders \
            --disable-vulkan \
            --disable-iconv \
            --disable-bzlib \
            --disable-stripping \
            --disable-v4l2-m2m \
            --enable-decoders \
            --enable-demuxers \
            --enable-parsers \
            --enable-bsfs \
            --enable-filters \
            --enable-muxer=spdif \
            --enable-encoder=mjpeg,png \
            --enable-jni \
            --enable-mediacodec \
            --enable-hwaccels \
            --enable-runtime-cpudetect \
            --enable-optimizations \
            --enable-small \
            --enable-network \
            --enable-libdav1d \
            --enable-libxml2 \
            ${ffmpeg_tls_flags[@]+"${ffmpeg_tls_flags[@]}"} \
            ${ffmpeg_asm_flags[@]+"${ffmpeg_asm_flags[@]}"}
        make -j "${JOBS}"
        make install
    )

    # 14. libmpv (v0.40.0, strict `-Dgpl=false` LGPL-2.1+, single self-contained shared library)
    echo "  -> mpv (${abi})"
    local mpv_cross="${abi_work}/crossfile-mpv.txt"
    local mpv_ld=", '-Wl,-O1,--icf=safe', '-Wl,-soname,libmpv.so', '-Wl,-u,av_jni_set_java_vm', '-Wl,--export-dynamic-symbol=av_jni_set_java_vm', '-static-libstdc++'"
    if [ -n "${extra_ldflags}" ]; then
        mpv_ld="${mpv_ld}, '${extra_ldflags}'"
    fi
    write_meson_crossfile "${mpv_cross}" "${cpu_family}" "${cpu}" "${cc}" "${cxx}" "${prefix}" "${extra_c_meson}" "${mpv_ld}"

    meson setup "${abi_work}/build-mpv" "${SRC_DIR}/mpv" \
        --cross-file "${mpv_cross}" \
        --prefix="${prefix}" \
        --libdir=lib \
        --default-library=shared \
        --prefer-static \
        -Dgpl=false \
        -Dlibmpv=true \
        -Dcplayer=false \
        -Dlua=disabled \
        -Diconv=enabled \
        -Duchardet=enabled \
        -Dgl=enabled \
        -Degl=enabled \
        -Degl-android=enabled \
        -Dandroid-media-ndk=enabled \
        -Dopensles=enabled \
        -Dvulkan=disabled \
        -Dshaderc=disabled \
        -Dmanpage-build=disabled \
        -Dhtml-build=disabled \
        -Dpdf-build=disabled
    "${NINJA_BIN}" -C "${abi_work}/build-mpv" -j "${JOBS}"
    "${NINJA_BIN}" -C "${abi_work}/build-mpv" install

    # Resolve the built shared library (Meson may install a versioned symlink alongside libmpv.so).
    local built_so
    built_so="$(readlink -f "${prefix}/lib/libmpv.so")"
    "${strip}" --strip-unneeded -o "${OUT_DIR}/${abi}/libmpv.so" "${built_so}"
    echo "  => ${OUT_DIR}/${abi}/libmpv.so ($(du -h "${OUT_DIR}/${abi}/libmpv.so" | cut -f1))"
}

patch_mpv
for abi in "${ABIS[@]}"; do
    build_abi "${abi}"
done
