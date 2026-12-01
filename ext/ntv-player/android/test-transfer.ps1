# Runs the transfer engine tests (com.ntv.player.transfer, independent of Android) on a desktop JVM against a fake cloud drive on the machine (a Range service throttling per connection),
# checking the bytes, the concurrency speed up, the slow start, resuming after a drop, renewal and the memory budget. See docs_zh/testing.md.
#
# Dependencies: a JDK 11+ (JAVA_HOME or javac/java on the PATH). Only OkHttp, Okio and the Kotlin standard library from android/maven are used.
# Usage: pwsh ext/ntv-player/android/test-transfer.ps1 [test method names...]
$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
$javac = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin/javac' } else { 'javac' }
$java = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin/java' } else { 'java' }

$maven = Join-Path $root 'maven'
$classpath = @(
    (Get-ChildItem $maven -Recurse -Filter 'okhttp-*.jar').FullName
    (Get-ChildItem $maven -Recurse -Filter 'okio-jvm-*.jar').FullName
    (Get-ChildItem $maven -Recurse -Filter 'kotlin-stdlib-*.jar').FullName
) -join [IO.Path]::PathSeparator

$work = Join-Path $root 'build/transfer-test'
Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $work | Out-Null

$sources = @(
    (Get-ChildItem (Join-Path $root 'java/com/ntv/player/transfer') -Filter '*.java').FullName
    # Only the transfer engine tests are compiled: test/ also holds the Blu-ray disc tests (run by test-disc.ps1), which depend on the classes in disc/
    (Get-ChildItem (Join-Path $root 'test/com/ntv/player/transfer') -Recurse -Filter '*.java').FullName
)
& $javac --release 11 -encoding UTF-8 -Xlint:-options -classpath $classpath -d $work $sources
if ($LASTEXITCODE -ne 0) { throw 'javac 编译失败' }

& $java '-Dsun.stdout.encoding=UTF-8' '-Dstdout.encoding=UTF-8' -cp ($work + [IO.Path]::PathSeparator + $classpath) com.ntv.player.transfer.TransferHubTest @args
exit $LASTEXITCODE
