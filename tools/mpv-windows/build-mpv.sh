#!/usr/bin/env bash
# Cross-compiles a self-contained non-GPL (LGPL-2.1-or-later) `libmpv-2.dll` for Windows x86_64
# on Linux using `llvm-mingw` (UCRT).
#
# Stack built statically into a single `libmpv-2.dll` (only Windows system DLL imports):
#   - zlib 1.3.1 (Zlib)
#   - dav1d (BSD-2-Clause: fast software AV1 decoding)
#   - libxml2 (MIT: FFmpeg DASH demuxer)
#   - GNU libiconv (LGPL-2.1+: mpv `-Diconv=enabled` + uchardet)
#   - uchardet (MPL-1.1 / LGPL-2.1+: CJK subtitle charset auto-detection)
#   - libpng (libpng-2.0), FreeType (FTL), FriBidi (LGPL-2.1+), HarfBuzz (MIT, GDI + DirectWrite),
#     libunibreak (Zlib) -> libass (ISC, DirectWrite system font provider)
#   - SPIRV-Cross (Apache-2.0, patched to static `spirv-cross-c-shared`) +
#     shaderc (Apache-2.0, with glslang / SPIRV-Headers / SPIRV-Tools) ->
#     libplacebo (LGPL-2.1+: D3D11 + OpenGL `gpu-next`, Dolby Vision P5/P7/P8 reshaping & HDR tone-mapping)
#   - FFmpeg n7.1.6 (`--disable-gpl --disable-nonfree --enable-schannel --enable-d3d11va --enable-dxva2`,
#     strict LGPL-2.1-or-later with Windows native Schannel TLS, full LGPL decoders/demuxers/parsers/bsfs)
#   - mpv v0.41.0 (`-Dgpl=false -Dlibmpv=true -Dcplayer=false -Dlua=disabled -Dd3d11=enabled -Dwasapi=enabled`)
#
# Arguments: <work-dir> <src-dir> <out-dir> <toolchain-dir> <cmake-bin> <ninja-bin>
# Output:    <out-dir>/libmpv-2.dll
set -euo pipefail

WORK_DIR="$1"
SRC_DIR="$2"
OUT_DIR="$3"
TOOLCHAIN_DIR="$4"
CMAKE_BIN="$5"
NINJA_BIN="$6"

JOBS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOLCHAIN_BIN="${TOOLCHAIN_DIR}/bin"
TRIPLE="x86_64-w64-mingw32"

export PATH="${TOOLCHAIN_BIN}:${PATH}"

CC="${TOOLCHAIN_BIN}/${TRIPLE}-clang"
CXX="${TOOLCHAIN_BIN}/${TRIPLE}-clang++"
AR="${TOOLCHAIN_BIN}/llvm-ar"
RANLIB="${TOOLCHAIN_BIN}/llvm-ranlib"
NM="${TOOLCHAIN_BIN}/llvm-nm"
STRIP="${TOOLCHAIN_BIN}/llvm-strip"
WINDRES="${TOOLCHAIN_BIN}/${TRIPLE}-windres"

PREFIX="${WORK_DIR}/prefix"
CMAKE_TOOLCHAIN="${WORK_DIR}/toolchain.cmake"
CROSSFILE="${WORK_DIR}/crossfile.txt"

rm -rf "${WORK_DIR}"
mkdir -p "${PREFIX}/lib/pkgconfig" "${PREFIX}/include" "${OUT_DIR}"

export PKG_CONFIG_LIBDIR="${PREFIX}/lib/pkgconfig"
export PKG_CONFIG_SYSROOT_DIR=""
unset PKG_CONFIG_PATH
# Let clang `--print-search-dirs` include `${PREFIX}/lib` so Meson's `--prefer-static`
# `find_library('iconv')` discovers our static `libiconv.a`.
export LIBRARY_PATH="${PREFIX}/lib"
export CPATH="${PREFIX}/include"
TOOLCHAIN_LIB="${TOOLCHAIN_DIR}/${TRIPLE}/lib"

# Applies the static-linking patch to SPIRV-Cross idempotently so libmpv-2.dll has no external spirv-cross DLL.
patch_spirv_cross() {
    local sc_src="${SRC_DIR}/spirv-cross"
    local patch_file="${SCRIPT_DIR}/patches/spirv-cross-static.patch"
    if grep -q "spirv_cross_c_shared SHARED" "${sc_src}/CMakeLists.txt"; then
        git -C "${sc_src}" apply "${patch_file}"
    fi
}

# Writes a CMake toolchain file targeting x86_64-w64-mingw32 with llvm-mingw.
write_cmake_toolchain() {
    cat > "${CMAKE_TOOLCHAIN}" <<EOF
set(CMAKE_SYSTEM_NAME Windows)
set(CMAKE_SYSTEM_PROCESSOR x86_64)
set(CMAKE_C_COMPILER "${CC}")
set(CMAKE_CXX_COMPILER "${CXX}")
set(CMAKE_RC_COMPILER "${WINDRES}")
set(CMAKE_AR "${AR}" CACHE FILEPATH "")
set(CMAKE_RANLIB "${RANLIB}" CACHE FILEPATH "")
set(CMAKE_FIND_ROOT_PATH "${PREFIX}" "${TOOLCHAIN_DIR}/${TRIPLE}")
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY BOTH)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE BOTH)
set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE BOTH)
EOF
}

# Writes a Meson cross file targeting Windows x86_64 with llvm-mingw.
write_meson_crossfile() {
    local file="$1"
    local extra_c="$2"
    local extra_ld="$3"

    cat > "${file}" <<EOF
[built-in options]
buildtype = 'release'
default_library = 'static'
wrap_mode = 'nodownload'
c_args = ['-I${PREFIX}/include'${extra_c}]
cpp_args = ['-I${PREFIX}/include'${extra_c}]
c_link_args = ['-L${PREFIX}/lib'${extra_ld}]
cpp_link_args = ['-L${PREFIX}/lib'${extra_ld}]

[binaries]
c = '${CC}'
cpp = '${CXX}'
ar = '${AR}'
nm = '${NM}'
strip = '${STRIP}'
windres = '${WINDRES}'
dlltool = '${TOOLCHAIN_BIN}/${TRIPLE}-dlltool'
nasm = 'nasm'
pkg-config = 'pkg-config'

[host_machine]
system = 'windows'
cpu_family = 'x86_64'
cpu = 'x86-64'
endian = 'little'
EOF
}

build_cmake_static() {
    local name="$1"
    local src="$2"
    local bdir="$3"
    shift 3
    echo "  -> ${name} (windows-x86_64)"
    rm -rf "${bdir}"
    "${CMAKE_BIN}" -S "${src}" -B "${bdir}" -G Ninja \
        -DCMAKE_MAKE_PROGRAM="${NINJA_BIN}" \
        -DCMAKE_TOOLCHAIN_FILE="${CMAKE_TOOLCHAIN}" \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_INSTALL_PREFIX="${PREFIX}" \
        -DCMAKE_INSTALL_LIBDIR=lib \
        -DCMAKE_PREFIX_PATH="${PREFIX}" \
        -DCMAKE_C_FLAGS="-I${PREFIX}/include -O2" \
        -DCMAKE_CXX_FLAGS="-I${PREFIX}/include -O2" \
        "$@"
    "${CMAKE_BIN}" --build "${bdir}" -j "${JOBS}"
    "${CMAKE_BIN}" --install "${bdir}"
}

append_pc_libcxx() {
    local pc="$1"
    if [ -f "${pc}" ]; then
        sed -i "/^Libs:/ s|$| ${TOOLCHAIN_LIB}/libc++.a ${TOOLCHAIN_LIB}/libunwind.a ${TOOLCHAIN_LIB}/libwinpthread.a|" "${pc}"
    fi
}

echo "==================== Building LGPL libmpv-2.dll (windows-x86_64) ===================="
patch_spirv_cross
write_cmake_toolchain
write_meson_crossfile "${CROSSFILE}" "" ""

# 1. zlib (Zlib: static libz.a; built via win32/Makefile.gcc to avoid emitting zlib1.dll)
echo "  -> zlib (windows-x86_64)"
rm -rf "${WORK_DIR}/build-zlib"
cp -R "${SRC_DIR}/zlib" "${WORK_DIR}/build-zlib"
(
    cd "${WORK_DIR}/build-zlib"
    make -f win32/Makefile.gcc \
        PREFIX="${TRIPLE}-" \
        CC="${CC}" \
        AR="${AR}" \
        RANLIB="${RANLIB}" \
        RC="${WINDRES}" \
        CFLAGS="-O3 -Wall" \
        -j "${JOBS}" \
        libz.a
    cp libz.a "${PREFIX}/lib/libz.a"
    cp zlib.h zconf.h "${PREFIX}/include/"
    cat > "${PREFIX}/lib/pkgconfig/zlib.pc" <<EOF
prefix=${PREFIX}
exec_prefix=\${prefix}
libdir=\${prefix}/lib
includedir=\${prefix}/include

Name: zlib
Description: zlib compression library
Version: 1.3.1
Libs: -L\${libdir} -lz
Cflags: -I\${includedir}
EOF
)

# 2. dav1d (BSD-2-Clause: fast software AV1 decoder)
echo "  -> dav1d (windows-x86_64)"
meson setup "${WORK_DIR}/build-dav1d" "${SRC_DIR}/dav1d" \
    --cross-file "${CROSSFILE}" \
    --prefix="${PREFIX}" \
    --libdir=lib \
    -Denable_tools=false \
    -Denable_tests=false \
    -Denable_examples=false \
    -Denable_docs=false \
    -Dstack_alignment=16
"${NINJA_BIN}" -C "${WORK_DIR}/build-dav1d" -j "${JOBS}"
"${NINJA_BIN}" -C "${WORK_DIR}/build-dav1d" install

# 3. libxml2 (MIT: FFmpeg DASH manifest parser)
build_cmake_static "libxml2" "${SRC_DIR}/libxml2" "${WORK_DIR}/build-libxml2" \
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

# 4. GNU libiconv (LGPL-2.1+: required by mpv `-Diconv=enabled` + uchardet)
echo "  -> libiconv (windows-x86_64)"
mkdir -p "${WORK_DIR}/build-libiconv"
(
    cd "${WORK_DIR}/build-libiconv"
    CC="${CC}" AR="${AR}" RANLIB="${RANLIB}" NM="${NM}" STRIP="${STRIP}" RC="${WINDRES}" \
    CFLAGS="-O2" \
    "${SRC_DIR}/libiconv/configure" \
        --host="${TRIPLE}" \
        --prefix="${PREFIX}" \
        --enable-static \
        --disable-shared \
        --disable-nls \
        --enable-extra-encodings
    make -j "${JOBS}"
    make install
    # Meson's IconvSystemDependency under `--prefer-static` only searches `clang --print-search-dirs`
    # (`${TOOLCHAIN_LIB}`), ignoring `-L` in `c_link_args` and `iconv.pc`, so expose `libiconv.a` there.
    ln -sf "${PREFIX}/lib/libiconv.a" "${TOOLCHAIN_LIB}/libiconv.a"
    ln -sf "${PREFIX}/include/iconv.h" "${TOOLCHAIN_DIR}/${TRIPLE}/include/iconv.h"
    cat > "${PREFIX}/lib/pkgconfig/iconv.pc" <<EOF
prefix=${PREFIX}
exec_prefix=\${prefix}
libdir=\${exec_prefix}/lib
includedir=\${prefix}/include

Name: iconv
Description: GNU libiconv
Version: 1.18
Libs: -L\${libdir} -liconv
Cflags: -I\${includedir}
EOF
)

# 5. uchardet (MPL-1.1 / LGPL-2.1+: CJK subtitle charset auto-detection)
build_cmake_static "uchardet" "${SRC_DIR}/uchardet" "${WORK_DIR}/build-uchardet" \
    -DBUILD_SHARED_LIBS=OFF \
    -DBUILD_BINARY=OFF \
    -DBUILD_STATIC=ON
append_pc_libcxx "${PREFIX}/lib/pkgconfig/uchardet.pc"

# 6. libpng (libpng-2.0)
build_cmake_static "libpng" "${SRC_DIR}/libpng" "${WORK_DIR}/build-libpng" \
    -DPNG_SHARED=OFF \
    -DPNG_STATIC=ON \
    -DPNG_TESTS=OFF \
    -DPNG_TOOLS=OFF \
    -DZLIB_LIBRARY="${PREFIX}/lib/libz.a" \
    -DZLIB_INCLUDE_DIR="${PREFIX}/include"

# 7. FreeType (FTL)
echo "  -> freetype (windows-x86_64)"
meson setup "${WORK_DIR}/build-freetype" "${SRC_DIR}/freetype" \
    --cross-file "${CROSSFILE}" \
    --prefix="${PREFIX}" \
    --libdir=lib \
    -Dpng=enabled \
    -Dzlib=system \
    -Dbzip2=disabled \
    -Dbrotli=disabled \
    -Dharfbuzz=disabled \
    -Dtests=disabled
"${NINJA_BIN}" -C "${WORK_DIR}/build-freetype" -j "${JOBS}"
"${NINJA_BIN}" -C "${WORK_DIR}/build-freetype" install

# 8. FriBidi (LGPL-2.1+)
echo "  -> fribidi (windows-x86_64)"
meson setup "${WORK_DIR}/build-fribidi" "${SRC_DIR}/fribidi" \
    --cross-file "${CROSSFILE}" \
    --prefix="${PREFIX}" \
    --libdir=lib \
    -Ddocs=false \
    -Dtests=false \
    -Dbin=false
"${NINJA_BIN}" -C "${WORK_DIR}/build-fribidi" -j "${JOBS}"
"${NINJA_BIN}" -C "${WORK_DIR}/build-fribidi" install

# 9. HarfBuzz (MIT: FreeType + Windows GDI & DirectWrite)
echo "  -> harfbuzz (windows-x86_64)"
meson setup "${WORK_DIR}/build-harfbuzz" "${SRC_DIR}/harfbuzz" \
    --cross-file "${CROSSFILE}" \
    --prefix="${PREFIX}" \
    --libdir=lib \
    -Dfreetype=enabled \
    -Dgdi=enabled \
    -Ddirectwrite=enabled \
    -Dglib=disabled \
    -Dgobject=disabled \
    -Dcairo=disabled \
    -Dicu=disabled \
    -Dtests=disabled \
    -Ddocs=disabled \
    -Dutilities=disabled
"${NINJA_BIN}" -C "${WORK_DIR}/build-harfbuzz" -j "${JOBS}"
"${NINJA_BIN}" -C "${WORK_DIR}/build-harfbuzz" install
append_pc_libcxx "${PREFIX}/lib/pkgconfig/harfbuzz.pc"

# 10. libunibreak (Zlib)
echo "  -> libunibreak (windows-x86_64)"
if [ ! -f "${SRC_DIR}/libunibreak/configure" ]; then
    (cd "${SRC_DIR}/libunibreak" && autoreconf -fi)
fi
mkdir -p "${WORK_DIR}/build-libunibreak"
(
    cd "${WORK_DIR}/build-libunibreak"
    CC="${CC}" AR="${AR}" RANLIB="${RANLIB}" NM="${NM}" STRIP="${STRIP}" \
    CFLAGS="-O2" \
    "${SRC_DIR}/libunibreak/configure" \
        --host="${TRIPLE}" \
        --prefix="${PREFIX}" \
        --enable-static \
        --disable-shared
    make -j "${JOBS}"
    make install
)

# 11. libass (ISC: full ASS/SSA subtitle renderer with Windows DirectWrite font provider)
echo "  -> libass (windows-x86_64)"
meson setup "${WORK_DIR}/build-libass" "${SRC_DIR}/libass" \
    --cross-file "${CROSSFILE}" \
    --prefix="${PREFIX}" \
    --libdir=lib \
    -Dfontconfig=disabled \
    -Ddirectwrite=enabled \
    -Dcoretext=disabled \
    -Dlibunibreak=enabled \
    -Dasm=enabled \
    -Dtest=disabled \
    -Dcheckasm=disabled \
    -Dcompare=disabled \
    -Dprofile=disabled \
    -Dfuzz=disabled
"${NINJA_BIN}" -C "${WORK_DIR}/build-libass" -j "${JOBS}"
"${NINJA_BIN}" -C "${WORK_DIR}/build-libass" install

# 12. SPIRV-Cross (Apache-2.0: patched to build spirv-cross-c-shared as a static archive)
build_cmake_static "spirv-cross" "${SRC_DIR}/spirv-cross" "${WORK_DIR}/build-spirv-cross" \
    -DBUILD_SHARED_LIBS=OFF \
    -DSPIRV_CROSS_STATIC=OFF \
    -DSPIRV_CROSS_SHARED=ON \
    -DSPIRV_CROSS_CLI=OFF \
    -DSPIRV_CROSS_ENABLE_TESTS=OFF \
    -DSPIRV_CROSS_ENABLE_GLSL=ON \
    -DSPIRV_CROSS_ENABLE_HLSL=ON \
    -DSPIRV_CROSS_ENABLE_MSL=OFF \
    -DSPIRV_CROSS_ENABLE_CPP=OFF \
    -DSPIRV_CROSS_ENABLE_REFLECT=OFF \
    -DSPIRV_CROSS_ENABLE_UTIL=OFF \
    -DCMAKE_CXX_FLAGS="-I${PREFIX}/include -O2 -D__USE_MINGW_ANSI_STDIO"
append_pc_libcxx "${PREFIX}/lib/pkgconfig/spirv-cross-c-shared.pc"

# 13. shaderc (Apache-2.0: GLSL -> SPIR-V compiler for D3D11 + libplacebo, static combined archive)
echo "  -> shaderc (windows-x86_64)"
ln -sfn "${SRC_DIR}/glslang" "${SRC_DIR}/shaderc/third_party/glslang"
ln -sfn "${SRC_DIR}/spirv-headers" "${SRC_DIR}/shaderc/third_party/spirv-headers"
ln -sfn "${SRC_DIR}/spirv-tools" "${SRC_DIR}/shaderc/third_party/spirv-tools"
rm -rf "${WORK_DIR}/build-shaderc"
"${CMAKE_BIN}" -S "${SRC_DIR}/shaderc" -B "${WORK_DIR}/build-shaderc" -G Ninja \
    -DCMAKE_MAKE_PROGRAM="${NINJA_BIN}" \
    -DCMAKE_TOOLCHAIN_FILE="${CMAKE_TOOLCHAIN}" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="${PREFIX}" \
    -DCMAKE_INSTALL_LIBDIR=lib \
    -DCMAKE_INSTALL_INCLUDEDIR=include \
    -DBUILD_SHARED_LIBS=OFF \
    -DSHADERC_SKIP_TESTS=ON \
    -DSHADERC_SKIP_EXAMPLES=ON \
    -DSHADERC_SKIP_COPYRIGHT_CHECK=ON \
    -DSPIRV_SKIP_EXECUTABLES=ON \
    -DSPIRV_SKIP_TESTS=ON \
    -DENABLE_GLSLANG_BINARIES=OFF \
    -DSPIRV_TOOLS_BUILD_STATIC=ON \
    -DSPIRV_TOOLS_LIBRARY_TYPE=STATIC \
    -DCMAKE_CXX_FLAGS="-I${PREFIX}/include -O2 -std=c++17"
"${CMAKE_BIN}" --build "${WORK_DIR}/build-shaderc" --target shaderc_combined shaderc_combined-pkg-config -j "${JOBS}"
mkdir -p "${PREFIX}/include/shaderc"
cp -R "${SRC_DIR}/shaderc/libshaderc/include/shaderc/." "${PREFIX}/include/shaderc/"
cp "${WORK_DIR}/build-shaderc/libshaderc/libshaderc_combined.a" "${PREFIX}/lib/libshaderc_combined.a"
cp "${WORK_DIR}/build-shaderc/shaderc_combined.pc" "${PREFIX}/lib/pkgconfig/shaderc.pc"
append_pc_libcxx "${PREFIX}/lib/pkgconfig/shaderc.pc"

# 14. libplacebo (LGPL-2.1+: Direct3D 11 + OpenGL `gpu-next` + Dolby Vision P5/P7/P8 & HDR tone-mapping)
echo "  -> libplacebo (windows-x86_64)"
meson setup "${WORK_DIR}/build-libplacebo" "${SRC_DIR}/libplacebo" \
    --cross-file "${CROSSFILE}" \
    --prefix="${PREFIX}" \
    --libdir=lib \
    -Dd3d11=enabled \
    -Dshaderc=enabled \
    -Dopengl=enabled \
    -Ddovi=enabled \
    -Dvulkan=disabled \
    -Dglslang=disabled \
    -Dlcms=disabled \
    -Dlibdovi=disabled \
    -Dunwind=disabled \
    -Ddemos=false \
    -Dtests=false \
    -Dbench=false \
    -Dfuzz=false
"${NINJA_BIN}" -C "${WORK_DIR}/build-libplacebo" -j "${JOBS}"
"${NINJA_BIN}" -C "${WORK_DIR}/build-libplacebo" install
append_pc_libcxx "${PREFIX}/lib/pkgconfig/libplacebo.pc"

# 15. FFmpeg n7.1.6 (strictly LGPL-2.1-or-later: native Windows Schannel TLS, d3d11va + dxva2 hwdec)
echo "  -> ffmpeg (windows-x86_64)"
mkdir -p "${WORK_DIR}/build-ffmpeg"
(
    cd "${WORK_DIR}/build-ffmpeg"
    "${SRC_DIR}/ffmpeg/configure" \
        --target-os=mingw32 \
        --enable-cross-compile \
        --cross-prefix="${TRIPLE}-" \
        --arch=x86_64 \
        --cc="${CC}" \
        --cxx="${CXX}" \
        --ar="${AR}" \
        --nm="${NM}" \
        --ranlib="${RANLIB}" \
        --strip="${STRIP}" \
        --windres="${WINDRES}" \
        --x86asmexe=nasm \
        --pkg-config=pkg-config \
        --pkg-config-flags=--static \
        --prefix="${PREFIX}" \
        --extra-cflags="-I${PREFIX}/include" \
        --extra-ldflags="-L${PREFIX}/lib" \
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
        --enable-decoders \
        --enable-demuxers \
        --enable-parsers \
        --enable-bsfs \
        --enable-filters \
        --enable-muxer=spdif \
        --enable-encoder=mjpeg,png \
        --enable-d3d11va \
        --enable-dxva2 \
        --enable-hwaccels \
        --enable-runtime-cpudetect \
        --enable-optimizations \
        --enable-small \
        --enable-network \
        --enable-schannel \
        --enable-libdav1d \
        --enable-libxml2
    make -j "${JOBS}"
    make install
)

# 16. libmpv v0.41.0 (strict `-Dgpl=false` LGPL-2.1-or-later, single self-contained `libmpv-2.dll`)
echo "  -> mpv (windows-x86_64)"
MPV_CROSS="${WORK_DIR}/crossfile-mpv.txt"
MPV_LD=", '${TOOLCHAIN_LIB}/libc++.a', '${TOOLCHAIN_LIB}/libunwind.a', '${TOOLCHAIN_LIB}/libwinpthread.a'"
write_meson_crossfile "${MPV_CROSS}" ", '-Wno-error=int-conversion'" "${MPV_LD}"

meson setup "${WORK_DIR}/build-mpv" "${SRC_DIR}/mpv" \
    --cross-file "${MPV_CROSS}" \
    --prefix="${PREFIX}" \
    --libdir=lib \
    --default-library=shared \
    --prefer-static \
    -Dgpl=false \
    -Dlibmpv=true \
    -Dcplayer=false \
    -Dlua=disabled \
    -Diconv=enabled \
    -Duchardet=enabled \
    -Dd3d11=enabled \
    -Dd3d-hwaccel=enabled \
    -Dd3d9-hwaccel=enabled \
    -Dgl=enabled \
    -Dgl-win32=enabled \
    -Dgl-dxinterop=enabled \
    -Dwasapi=enabled \
    -Dshaderc=enabled \
    -Dspirv-cross=enabled \
    -Dvulkan=disabled \
    -Dwin32-smtc=disabled \
    -Dmanpage-build=disabled \
    -Dhtml-build=disabled \
    -Dpdf-build=disabled || {
        tail -n 80 "${WORK_DIR}/build-mpv/meson-logs/meson-log.txt" >&2
        exit 1
    }
"${NINJA_BIN}" -C "${WORK_DIR}/build-mpv" -j "${JOBS}"
"${NINJA_BIN}" -C "${WORK_DIR}/build-mpv" install

BUILT_DLL="${PREFIX}/bin/libmpv-2.dll"
if [ ! -f "${BUILT_DLL}" ]; then
    BUILT_DLL="$(find "${WORK_DIR}/build-mpv" "${PREFIX}" -maxdepth 3 -name 'libmpv-2.dll' | head -n 1)"
fi
if [ -z "${BUILT_DLL}" ] || [ ! -f "${BUILT_DLL}" ]; then
    echo "libmpv-2.dll was not produced by meson install" >&2
    exit 1
fi

"${STRIP}" --strip-unneeded -o "${OUT_DIR}/libmpv-2.dll" "${BUILT_DLL}"
echo "  => ${OUT_DIR}/libmpv-2.dll ($(du -h "${OUT_DIR}/libmpv-2.dll" | cut -f1))"
