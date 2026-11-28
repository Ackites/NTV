# Builds Media3's FFmpeg audio decoding extension (decoder_ffmpeg) into an AAR: ffmpeg/media3-decoder-ffmpeg-<Media3 version>.aar.
#
# Why build it here: Google publishes no prebuilt package of this module and the third-party one (Jellyfin) is GPL-3.0 and behind the Media3 we use.
# This build: Media3's Java and JNI wrappers are Apache-2.0 and FFmpeg only enables the audio decoders below (all LGPL-2.1, with no --enable-gpl),
# at the same pinned version as the app's Media3.
#
# Output:
#   classes.jar                        decoder_ffmpeg's Java classes (without ExperimentalFfmpegVideoRenderer, since no video decoder is built)
#   jni/<ABI>/libffmpegJNI.so          the JNI wrapper plus statically linked FFmpeg, aligned to 16 KB pages
#   AndroidManifest.xml, R.txt
# After changing the Media3 version (android/maven), the FFmpeg version or the decoder list, rerun this script and commit the generated AAR.
#
# Dependencies (see docs_zh/development.md):
#   - MSYS2 (scoop install msys2, then pacman -S make diffutils): FFmpeg's configure and make need a Unix-like environment;
#     it is looked for in scoop's install location by default and MSYS2_ROOT overrides that
#   - the Android NDK (ANDROID_NDK_HOME, or the newest one under ndk/ in the SDK) and the SDK's own CMake (cmake/3.22.1 and up, with ninja)
#   - a JDK with platforms;android-36 (see ../aar.ps1) and git
param(
    # The ABIs to build: nsh packaging's two phone ABIs plus x86_64 for the emulator, since an AAR has to cover every ABI the app is packaged for
    [string[]]$Abis = @('arm64-v8a', 'armeabi-v7a', 'x86_64')
)
$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------- Versions and configuration

# The same as the Media3 in android/maven (checked below)
$Media3Version = '1.11.1'
# Media3 decoder_ffmpeg's README recommends the 6.0 branch; pinned to its newest stable release
$FfmpegTag = 'n6.0.1'
# The audio formats phone system decoders generally lack: AC-3 / E-AC-3 (Dolby Digital, Dolby Digital Plus), DTS (dca, including the DTS-HD core),
# TrueHD / MLP (lossless Blu-ray audio) and ALAC; FLAC, MP3, AAC and PCM mostly come with the system and are built in as a fallback (the same list as Jellyfin's).
# Whatever the system decoders handle stays with them (NtvPlayerView uses EXTENSION_RENDERER_MODE_ON, putting the extensions after the system decoders).
$Decoders = @('flac', 'alac', 'pcm_mulaw', 'pcm_alaw', 'mp3', 'aac', 'ac3', 'eac3', 'dca', 'mlp', 'truehd')
# The same as nsh packaging's minimum API (Android 8)
$MinSdk = 26
# The nullness annotations in Media3's sources (@MonotonicNonNull and the like) are only needed to compile and are not packed into the AAR; pinned by version and SHA-256
$CheckerQualVersion = '4.4.0'
$CheckerQualSha256 = '5FCFCE0AC50F42B17B7D75023D5AFD64211F1BC8EE9A1DEA3B4D9E637AE97E9E'

# ---------------------------------------------------------------- Environment

$android = Split-Path $PSScriptRoot
$repo = Resolve-Path (Join-Path $android '../../..')
. (Join-Path $android 'aar.ps1')
$toolchain = Get-JavaToolchain

$media3Aar = Join-Path $android "maven/androidx.media3/media3-exoplayer-$Media3Version.aar"
if (-not (Test-Path $media3Aar)) { throw "android/maven 里没有 Media3 $Media3Version：升级 Media3 后先改本脚本的 `$Media3Version" }

$msys = if ($env:MSYS2_ROOT) { $env:MSYS2_ROOT } else { Join-Path $env:USERPROFILE 'scoop/apps/msys2/current' }
$bash = Join-Path $msys 'usr/bin/bash.exe'
if (-not (Test-Path $bash)) { throw "未找到 MSYS2（$msys）：scoop install msys2，或设置 MSYS2_ROOT" }

$ndk = if ($env:ANDROID_NDK_HOME) { $env:ANDROID_NDK_HOME } else {
    (Get-ChildItem (Join-Path $toolchain.Sdk 'ndk') -Directory -ErrorAction SilentlyContinue | Sort-Object { [version]$_.Name } | Select-Object -Last 1).FullName
}
if (-not $ndk -or -not (Test-Path (Join-Path $ndk 'build/cmake/android.toolchain.cmake'))) { throw '未找到 Android NDK：请设置 ANDROID_NDK_HOME' }

$cmakeDir = Get-ChildItem (Join-Path $toolchain.Sdk 'cmake') -Directory -ErrorAction SilentlyContinue |
    Where-Object { [version]$_.Name -ge [version]'3.21' } | Sort-Object { [version]$_.Name } | Select-Object -Last 1
if (-not $cmakeDir) { throw '未找到 SDK 自带的 CMake 3.21 以上：sdkmanager "cmake;3.22.1"' }
$cmake = Join-Path $cmakeDir.FullName 'bin/cmake.exe'
$ninja = Join-Path $cmakeDir.FullName 'bin/ninja.exe'

# A Windows path → an MSYS2 path (E:\a\b → /e/a/b)
function ConvertTo-MsysPath([string]$path) {
    $full = [IO.Path]::GetFullPath($path)
    '/' + $full.Substring(0, 1).ToLower() + $full.Substring(2).Replace('\', '/')
}

# ---------------------------------------------------------------- Sources (cached in .nsh/ffmpeg, not in Git)

$work = Join-Path $repo '.nsh/ffmpeg'
$media = Join-Path $work "media-$Media3Version"
$ffmpeg = Join-Path $work "ffmpeg-$FfmpegTag"
New-Item -ItemType Directory -Force $work | Out-Null

if (-not (Test-Path $media)) {
    Write-Output "==> 取 Media3 $Media3Version 的 decoder_ffmpeg"
    git clone --quiet --depth 1 --branch $Media3Version --filter=blob:none --sparse https://github.com/androidx/media.git $media
    if ($LASTEXITCODE -ne 0) { throw '取 Media3 源码失败' }
    git -C $media sparse-checkout set libraries/decoder_ffmpeg
    if ($LASTEXITCODE -ne 0) { throw '取 Media3 源码失败' }
}
if (-not (Test-Path $ffmpeg)) {
    Write-Output "==> 取 FFmpeg $FfmpegTag"
    # LF line endings are kept: configure is a shell script
    git -c core.autocrlf=false clone --quiet --depth 1 --branch $FfmpegTag https://github.com/FFmpeg/FFmpeg.git $ffmpeg
    if ($LASTEXITCODE -ne 0) { throw '取 FFmpeg 源码失败' }
}
$module = Join-Path $media 'libraries/decoder_ffmpeg/src/main'
$checkerQual = Join-Path $work "checker-qual-$CheckerQualVersion.jar"
if (-not (Test-Path $checkerQual)) {
    Write-Output "==> 取 checker-qual $CheckerQualVersion"
    $url = "https://repo1.maven.org/maven2/org/checkerframework/checker-qual/$CheckerQualVersion/checker-qual-$CheckerQualVersion.jar"
    Invoke-WebRequest $url -OutFile "$checkerQual.part"
    if ((Get-FileHash "$checkerQual.part" -Algorithm SHA256).Hash -ne $CheckerQualSha256) {
        Remove-Item "$checkerQual.part"
        throw "checker-qual $CheckerQualVersion 的 SHA-256 不对"
    }
    Move-Item "$checkerQual.part" $checkerQual
}

# ---------------------------------------------------------------- Building

$build = Join-Path $work 'build'
Remove-Item -Recurse -Force $build -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $build | Out-Null

try {
    # 1. FFmpeg's static libraries (MSYS2)
    Remove-Item -Recurse -Force (Join-Path $ffmpeg 'android-libs') -ErrorAction SilentlyContinue
    $script = ConvertTo-MsysPath (Join-Path $PSScriptRoot 'build-ffmpeg.sh')
    $env:MSYSTEM = 'MSYS'
    $env:CHERE_INVOKING = '1'
    & $bash -lc ("'{0}' '{1}' '{2}' {3} '{4}' {5}" -f $script, (ConvertTo-MsysPath $ffmpeg), (ConvertTo-MsysPath $ndk), $MinSdk, ($Abis -join ','), ($Decoders -join ' '))
    if ($LASTEXITCODE -ne 0) { throw 'FFmpeg 编译失败' }

    # 2. The JNI wrapper (Media3's CMakeLists.txt unchanged, taking the headers and android-libs from ffmpeg/ beside it)
    $jni = Join-Path $build 'jni'
    Copy-Item -Recurse (Join-Path $module 'jni') $jni
    New-Item -ItemType Junction -Path (Join-Path $jni 'ffmpeg') -Target $ffmpeg | Out-Null
    $staging = Join-Path $build 'aar'
    $strip = Join-Path $ndk 'toolchains/llvm/prebuilt/windows-x86_64/bin/llvm-strip.exe'
    foreach ($abi in $Abis) {
        Write-Output "==> libffmpegJNI.so $abi"
        $out = Join-Path $build "cmake-$abi"
        & $cmake -S $jni -B $out -G Ninja "-DCMAKE_MAKE_PROGRAM=$ninja" `
            "-DCMAKE_TOOLCHAIN_FILE=$ndk/build/cmake/android.toolchain.cmake" `
            "-DANDROID_ABI=$abi" "-DANDROID_PLATFORM=android-$MinSdk" `
            '-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON' '-DCMAKE_BUILD_TYPE=Release' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "CMake 配置失败（$abi）" }
        & $cmake --build $out
        if ($LASTEXITCODE -ne 0) { throw "libffmpegJNI.so 编译失败（$abi）" }
        $lib = Join-Path $staging "jni/$abi"
        New-Item -ItemType Directory -Force $lib | Out-Null
        & $strip --strip-unneeded -o (Join-Path $lib 'libffmpegJNI.so') (Join-Path $out 'libffmpegJNI.so')
        if ($LASTEXITCODE -ne 0) { throw "strip 失败（$abi）" }
    }

    # 3. The Java classes
    $sources = Get-ChildItem (Join-Path $module 'java') -Recurse -Filter '*.java' |
        Where-Object { $_.Name -ne 'ExperimentalFfmpegVideoRenderer.java' }
    $classpath = @(Get-CompileClasspath (Join-Path $android 'maven') $build $toolchain) + $checkerQual
    $classes = Join-Path $build 'classes'
    Invoke-Javac $toolchain $classpath $sources.FullName $classes

    # 4. AAR
    $aar = Join-Path $PSScriptRoot "media3-decoder-ffmpeg-$Media3Version.aar"
    Get-ChildItem $PSScriptRoot -Filter 'media3-decoder-ffmpeg-*.aar' | Where-Object { $_.FullName -ne $aar } | Remove-Item
    New-Aar $toolchain $classes (Join-Path $PSScriptRoot 'AndroidManifest.xml') $staging $aar
    Write-Output "已生成 $aar（Media3 $Media3Version，FFmpeg $FfmpegTag，$($Abis -join ' / ')）"
} finally {
    # Only the build directory is removed, keeping the source cache
    if (Test-Path (Join-Path $build 'jni/ffmpeg')) { (Get-Item (Join-Path $build 'jni/ffmpeg')).Delete() }
    Remove-Item -Recurse -Force $build -ErrorAction SilentlyContinue
}
