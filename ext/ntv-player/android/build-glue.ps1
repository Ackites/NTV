# Compiles ntv-player's Java glue code into an Android library (an AAR: classes.jar + AndroidManifest.xml + an empty R.txt).
#
# NSH packaging only takes ready-made jar/aar/dex files and compiles no Java source, so after changing android/java or android/AndroidManifest.xml
# rerun this script and commit the generated android/glue/ntv-player-glue.aar.
# An AAR rather than a jar, because nsh merges the <service>, <provider> and permission entries of an AAR manifest into the app's manifest (the download foreground service and the start-up initialization).
#
# Dependencies: see aar.ps1.
$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
. (Join-Path $root 'aar.ps1')
$toolchain = Get-JavaToolchain

$work = Join-Path $root 'build'
Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue

try {
    $classpath = Get-CompileClasspath (Join-Path $root 'maven') $work $toolchain
    $classes = Join-Path $work 'classes'
    Invoke-Javac $toolchain $classpath (Get-ChildItem (Join-Path $root 'java') -Recurse -Filter '*.java').FullName $classes

    $out = Join-Path $root 'glue/ntv-player-glue.aar'
    New-Aar $toolchain $classes (Join-Path $root 'AndroidManifest.xml') (Join-Path $work 'aar') $out
    Write-Output "已生成 $out"
} finally {
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
