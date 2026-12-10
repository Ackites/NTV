# NTV `libmpv` Android AAR & C ABI Reference

This directory packages a single self-contained, non-GPL (LGPL) `libmpv.so` for all three Android ABIs NSH packages (`arm64-v8a`, `armeabi-v7a`, `x86_64`) into `ext/ntv-player/android/mpv/ntv-libmpv.aar`.

## Binary Provenance

Two reproducible pipelines emit the exact same AAR structure (`AndroidManifest.xml`, `R.txt`, empty `classes.jar`, `META-INF/ntv-mpv-metadata.json`, `jni/{arm64-v8a,armeabi-v7a,x86_64}/libmpv.so`):

1. **Audited LGPL prebuilt (`node ext/ntv-player/android/mpv/pack-aar.mjs --prebuilt`)** — committed now for immediate local Windows packaging and emulator testing:
   - Source: `media-kit/libmpv-android-video-build` `v1.1.11` **`full`** flavor (SHA-256 verified; `libmediakitandroidhelper.so` stripped out).
   - License: strictly non-GPL (`mpv` LGPL-2.1+, `FFmpeg n6.0` LGPL-3.0+ via `--disable-gpl --disable-nonfree --enable-version3`; Apache-2.0 compatible).
   - `mpv_client_api_version()`: `0x00020002` (**API 2.2**).
   - Codecs/demuxers: full FFmpeg `--enable-decoders --enable-demuxers --enable-parsers` (TrueHD/MLP, DTS/DCA, AC-3/E-AC-3, RealVideo RV10–40, RealAudio Cook/Sipro, VC-1, WMV1/2/3, ProRes, Theora, VP6/8/9, H.264 8/10-bit, HEVC 8/10/12-bit, AV1 via `dav1d`, PGS/VobSub/DVB/ASS/SRT/VTT, RM, ASF, Matroska, MOV/MP4, MPEG-TS/PS, Ogg, FLV, AVI, HLS, DASH via `libxml2`, RTSP, HTTPS via `mbedTLS`, MediaCodec JNI).
   - Known gaps vs. CI self-build (solved by running `.github/workflows/mpv.yml`):
     - `-Dlibplacebo=disabled -Dvulkan=disabled`: no `vo=gpu-next` / Dolby Vision Profile 5 IPT-PQ reshaping yet (uses `vo=gpu` OpenGL ES + HDR->SDR tone-mapping shaders with zero-copy `hwdec=mediacodec` via NDK `hwdec_aimagereader` / `hwdec=mediacodec-copy` / `hwdec=no`, plus `vo=mediacodec_embed`).
     - `-Diconv=disabled`, no `uchardet`: non-UTF-8 external subtitles should be transcoded to UTF-8 (e.g. via Rust `encoding_rs`) until the CI self-build replaces the AAR.
     - FFmpeg `n6.0`: no native `vvc` (H.266) decoder or FFmpeg 7.1 Enhanced-FLV updates.
2. **Reproducible CI self-build (`.github/workflows/mpv.yml` -> `node ext/ntv-player/android/mpv/build.mjs`)**:
   - Ubuntu 24.04, NDK r27b (`27.1.12297006`), 16 KB alignment (`-Wl,-z,max-page-size=16384`).
   - `mpv v0.40.0` (API **2.5**, strictly 2.x ABI compatible with 2.2), `FFmpeg n7.1.6` (adds VVC + Enhanced-FLV), `libplacebo v7.351.0` (`gpu-next` + `dovi` Dolby Vision P5/P7/P8 reshaping), `dav1d 1.5.5`, `libass 0.17.5`, `uchardet 0.0.8` + `libiconv 1.18`, `libxml2 2.13.9`, `mbedTLS 3.6.8` (optional `--no-mbedtls` for strict LGPL-2.1-or-later).

## Runtime Loading & Linker Contract

- **Single shared library**: `libmpv.so` (`SONAME: libmpv.so`).
- **`DT_NEEDED`**: Android NDK system libraries only (`libm.so`, `libandroid.so`, `libOpenSLES.so`, `libEGL.so`, `libdl.so`, `libc.so`). No `libc++_shared.so`, no separate `libav*.so`, no manual load-order chain.
- **Loading from Rust**: `dlopen("libmpv.so", RTLD_NOW | RTLD_LOCAL)` (or via `libloading` / `libc::dlopen`) OR from Java `System.loadLibrary("mpv")`.
- **16 KB page alignment**: Every `PT_LOAD` segment across `arm64-v8a`, `armeabi-v7a`, and `x86_64` is verified `Align >= 0x4000` (16384 bytes) by `pack-aar.mjs --check`.

## Essential C ABI Notes for `ext/ntv-player`

1. **JVM registration (MANDATORY ALWAYS — even when `hwdec=no`)**:
   - Both `av_jni_set_java_vm(JavaVM *vm, void *log_ctx) -> int` and `mpv_lavc_set_java_vm(JavaVM *vm) -> int` are dynamically exported in both the prebuilt AAR and the CI self-build.
   - `mpv`'s `video/out/android_common.c` calls `MP_JNI_GET_ENV` (which queries `av_jni_get_java_vm`) during `vo_android_init()` to convert `wid` (`jobject` Surface) via `ANativeWindow_fromSurface`, and `ao_audiotrack` / `MediaCodec` also require the registered `JavaVM*`.
   - Call `av_jni_set_java_vm(java_vm, std::ptr::null_mut())` once at startup (or before the first `mpv_initialize`).
2. **SurfaceView rendering (`wid`), resize (`android-surface-size`), and VO fallback**:
   - Verified from `video/out/android_common.c`: `wid` MUST be a **JNI `GlobalRef` to `android.view.Surface`** cast to `int64_t` (`(intptr_t)(jobject)surface_global_ref`) — **NOT** `ANativeWindow*`!
   - On `surfaceCreated`: create a `GlobalRef` to the `Surface`, set `wid` (`MPV_FORMAT_INT64`) and `vo=gpu-next,gpu` (automatically uses `gpu-next` + `libplacebo` once the CI self-build AAR lands, and transparently falls back to `vo=gpu` OpenGL ES on the `v1.1.11` prebuilt AAR).
   - On `surfaceChanged(w, h)`: set `android-surface-size` to `"{w}x{h}"`.
   - On `surfaceDestroyed`: synchronously set `vo=null` and `wid=0` **before** deleting the `Surface` `GlobalRef` and returning from `surfaceDestroyed`.
   - Set `gpu-context=android` and `opengl-es=yes` for `vo=gpu` / `vo=gpu-next` over EGL.
   - Audio output: `ao=audiotrack,opensles`.
3. **Decoding mode (`decoderMode`)**:
   - `"auto"`: `hwdec=mediacodec,mediacodec-copy` with `vd-lavc-software-fallback=yes` (3-tier fallback: zero-copy `mediacodec` via NDK `AImageReader` + `AHardwareBuffer` EGL interop first, `mediacodec-copy` frame-copy fallback when zero-copy is unavailable, and automatic FFmpeg/`dav1d` CPU software fallback when MediaCodec rejects a codec/profile/10-bit/Hi10P stream).
   - `"software"`: `hwdec=no` (100% FFmpeg + `dav1d` CPU software decoding, zero OS MediaCodec dependency).
4. **Custom Seekable Data Source (`mpv_stream_cb_add_ro`)**:
   - Exported in both prebuilt (API 2.2) and self-build (API 2.5).
   - Immediately after `open_fn`, libmpv calls `seek_fn(cookie, 0)` to probe seekability; returning `< 0` marks the stream non-seekable. Always return `0` for `seek(0)` on seekable sources (`TransferDataSource`, `SmbDataSource`, `CacheDataSource`, `DiscDataSource`).
5. **`ext/ntv-player/Cargo.toml` Integration Delta (for `player-engineer`)**:
   - Add `"android/mpv/ntv-libmpv.aar"` to `[package.metadata.nsh.android] libraries`.
   - Remove `"android/ffmpeg/media3-decoder-ffmpeg-1.11.1.aar"`, `"android/maven/io.github.peerless2012/ass-media-0.6.0-beta01.aar"`, and `"android/maven/io.github.peerless2012/ass-kt-0.6.0-beta01.aar"` (and run `node tools/licenses.mjs` to refresh `THIRD_PARTY_NOTICES.md` and `assets/licenses.json`).
