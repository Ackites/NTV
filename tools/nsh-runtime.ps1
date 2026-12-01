# The patched nsh Android runtime: the prebuilt classes.dex in nsh's install directory is replaced by one patched from tools/nsh-patches/ while libnsh.so is copied as it is.
# It writes .nsh/nsh-runtime, set as NSH_RUNTIME before packaging so nsh package takes the runtime from there (see "nsh patches" in docs_zh/development.md).
#
# How: the Java sources of the same nsh-platform-android crate version are taken from the cargo cache (the same as the prebuilt classes.dex,
# whose 3426 method signatures were compared one by one on 0.7.2 and found identical), copied to a temporary directory, patched and compiled into classes.dex with javac + d8
# (min-api 26, the same as nsh). Only the Java changes: libnsh.so calls it over JNI by class and method signatures, which a patch may not alter.
# When the versions and contents of the nsh CLI, the crate and the patches are unchanged the previous result is reused (.nsh/nsh-runtime/stamp).
#
# The patches are filed upstream with nsh; once a release carrying the fix ships, the patches, this script and the NSH_RUNTIME lines of the packaging scripts go.
#
# Usage: $env:NSH_RUNTIME = (pwsh tools/nsh-runtime.ps1)
# Dependencies: a JDK 17 (javac), platforms;android-36 and build-tools (d8) of the Android SDK, git (for patching) and this crate version in the cargo cache
# (a single nsh check of ext/ntv-player puts it there).
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$out = Join-Path $repo '.nsh/nsh-runtime'

# The nsh version: the CLI, the prebuilt runtime and the crate have to match
$version = ((nsh --version) -split ' ')[1]
if (-not $version) { throw '读不出 nsh 的版本' }
$installed = Join-Path $env:LOCALAPPDATA 'nsh/runtime/android'
foreach ($p in 'release', 'dev') {
    if (-not (Test-Path (Join-Path $installed "$p/lib"))) { throw "找不到 nsh 的 Android 运行时：$installed/$p（nsh component add android）" }
}
$cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
$crate = Get-ChildItem (Join-Path $cargoHome 'registry/src') -Directory |
    ForEach-Object { Join-Path $_.FullName "nsh-platform-android-$version" } |
    Where-Object { Test-Path (Join-Path $_ 'java') } | Select-Object -First 1
if (-not $crate) { throw "cargo 缓存里没有 nsh-platform-android $version（先跑一次 nsh check）" }

$patches = @(Get-ChildItem (Join-Path $PSScriptRoot 'nsh-patches') -Filter '*.patch' | Sort-Object Name)
$stamp = "nsh $version`n" + (($patches | ForEach-Object { (Get-FileHash $_.FullName -Algorithm SHA256).Hash + ' ' + $_.Name }) -join "`n")
$stampFile = Join-Path $out 'stamp'
if ((Test-Path $stampFile) -and (Get-Content $stampFile -Raw) -eq $stamp) { return (Resolve-Path $out).Path }

$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { $env:ANDROID_SDK_ROOT }
$androidJar = Join-Path $sdk 'platforms/android-36/android.jar'
if (-not (Test-Path $androidJar)) { throw "缺少 $androidJar" }
$tools = Get-ChildItem (Join-Path $sdk 'build-tools') -Directory |
    Sort-Object { [version]($_.Name -replace '[^\d.].*$', '') } | Select-Object -Last 1
$d8 = Join-Path $tools.FullName 'd8.bat'
$javac = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin/javac' } else { 'javac' }

# The patches are applied in a temporary directory outside the repository, since git apply run inside one looks for files from the repository root
$work = Join-Path ([IO.Path]::GetTempPath()) "ntv-nsh-runtime-$PID"
Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
try {
    $src = Join-Path $work 'java'
    Copy-Item (Join-Path $crate 'java') $src -Recurse
    foreach ($patch in $patches) {
        # The patches use the nsh repository's paths (a/crates/nsh-platform-android/java/...), so the first 4 segments are dropped
        git -C $src apply -p4 --whitespace=nowarn $patch.FullName
        if ($LASTEXITCODE -ne 0) { throw "补丁打不上：$($patch.Name)（nsh $version 的源码变了？）" }
    }
    $classes = Join-Path $work 'classes'
    $sources = Get-ChildItem $src -Recurse -Filter '*.java' | ForEach-Object { $_.FullName }
    $list = Join-Path $work 'sources.txt'
    Set-Content $list ($sources | ForEach-Object { '"' + ($_ -replace '\\', '/') + '"' }) -Encoding ascii
    & $javac --release 11 -encoding UTF-8 -nowarn -Xlint:-options -classpath $androidJar -d $classes "@$list"
    if ($LASTEXITCODE -ne 0) { throw 'javac 编译失败' }
    $dex = Join-Path $work 'dex'
    New-Item -ItemType Directory $dex | Out-Null
    # d8.bat runs through cmd with a command line of 8191 characters at most, so the two hundred odd class files reach it through a file of arguments
    $classList = Join-Path $work 'classes.txt'
    Set-Content $classList (Get-ChildItem $classes -Recurse -Filter '*.class' | ForEach-Object { $_.FullName -replace '\\', '/' }) -Encoding ascii
    & $d8 --release --min-api 26 --lib $androidJar --output $dex "@$classList"
    if ($LASTEXITCODE -ne 0) { throw 'd8 失败' }

    Remove-Item $out -Recurse -Force -ErrorAction SilentlyContinue
    foreach ($p in 'release', 'dev') {
        $to = Join-Path $out "android/$p"
        New-Item -ItemType Directory $to -Force | Out-Null
        Copy-Item (Join-Path $installed "$p/lib") $to -Recurse
        Copy-Item (Join-Path $dex 'classes.dex') (Join-Path $to 'classes.dex')
    }
    Set-Content $stampFile $stamp -NoNewline
} finally {
    Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
}
(Resolve-Path $out).Path
