# The shared functions for building an Android library (AAR): both build-glue.ps1 (the Java glue) and ffmpeg/build.ps1 (the FFmpeg audio decoding extension) dot-source them (. aar.ps1).
#
# NSH packaging only takes ready-made jar / aar / dex files, compiling no Java source and running no Gradle, so these scripts build the libraries with javac / jar, pack them into AARs and commit those.
# Dependencies: a JDK (JAVA_HOME or javac / jar on the PATH) and platforms;android-36 of the Android SDK (ANDROID_HOME or ANDROID_SDK_ROOT).

# The JDK tools and android.jar used for compiling.
function Get-JavaToolchain {
    $sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { $env:ANDROID_SDK_ROOT }
    if (-not $sdk) { throw '未找到 Android SDK：请设置 ANDROID_HOME' }
    $androidJar = Join-Path $sdk 'platforms/android-36/android.jar'
    if (-not (Test-Path $androidJar)) { throw "缺少 $androidJar：请安装 platforms;android-36" }
    [pscustomobject]@{
        Sdk        = $sdk
        AndroidJar = $androidJar
        Javac      = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin/javac' } else { 'javac' }
        Jar        = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin/jar' } else { 'jar' }
    }
}

# The compile-time classpath: android.jar, the jars nsh-maven downloads and the classes.jar inside each aar (unpacked under $work/classpath).
function Get-CompileClasspath([string]$mavenDir, [string]$work, $toolchain) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $dir = Join-Path $work 'classpath'
    New-Item -ItemType Directory -Force $dir | Out-Null
    $classpath = @($toolchain.AndroidJar)
    foreach ($file in Get-ChildItem $mavenDir -Recurse -File) {
        if ($file.Extension -eq '.jar') {
            $classpath += $file.FullName
        } elseif ($file.Extension -eq '.aar') {
            $zip = [IO.Compression.ZipFile]::OpenRead($file.FullName)
            try {
                $entry = $zip.GetEntry('classes.jar')
                if ($entry) {
                    $out = Join-Path $dir "$($file.BaseName).jar"
                    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $out, $true)
                    $classpath += $out
                }
            } finally {
                $zip.Dispose()
            }
        }
    }
    $classpath
}

# Compiles the Java sources into $classes (Java 11 bytecode, the same as nsh's d8).
function Invoke-Javac($toolchain, [string[]]$classpath, [string[]]$sources, [string]$classes) {
    New-Item -ItemType Directory -Force $classes | Out-Null
    & $toolchain.Javac --release 11 -encoding UTF-8 -Xlint:-options -classpath ($classpath -join ';') -d $classes $sources
    if ($LASTEXITCODE -ne 0) { throw 'javac 编译失败' }
}

# Packs $classes into classes.jar and, with the manifest, an empty R.txt and whatever else is already in $staging (such as jni/), into an AAR.
# The entry timestamps are fixed, so unchanged inputs produce byte-identical files that never show up as modified in git after a rebuild.
function New-Aar($toolchain, [string]$classes, [string]$manifest, [string]$staging, [string]$out) {
    $date = '1980-01-02T00:00:00Z'
    New-Item -ItemType Directory -Force $staging | Out-Null
    & $toolchain.Jar --create --file (Join-Path $staging 'classes.jar') --date $date -C $classes .
    if ($LASTEXITCODE -ne 0) { throw 'jar 打包失败' }
    Copy-Item $manifest (Join-Path $staging 'AndroidManifest.xml')
    New-Item -ItemType File -Force (Join-Path $staging 'R.txt') | Out-Null
    New-Item -ItemType Directory -Force (Split-Path $out) | Out-Null
    & $toolchain.Jar --create --no-manifest --file $out --date $date -C $staging .
    if ($LASTEXITCODE -ne 0) { throw 'aar 打包失败' }
}
