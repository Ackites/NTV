# Runs the disc format tests (the parts of com.ntv.player.disc independent of Android and Media3: the M2TS conversion, the UDF and the format detection) on a desktop JVM,
# with the samples in ext/ntv-player/tests/fixtures/disc. See docs_zh/testing.md.
#
# Dependencies: a JDK 11+ (JAVA_HOME or javac/java on the PATH). Usage: pwsh ext/ntv-player/android/test-disc.ps1
$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
$javac = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin/javac' } else { 'javac' }
$java = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin/java' } else { 'java' }

$work = Join-Path $root 'build/disc-test'
Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $work | Out-Null

$disc = Join-Path $root 'java/com/ntv/player/disc'
$sources = @('Bytes', 'DiscException', 'M2ts', 'Udf', 'DiscLayout' | ForEach-Object { Join-Path $disc "$_.java" }) +
    (Join-Path $root 'test/com/ntv/player/disc/DiscTest.java')
& $javac --release 11 -encoding UTF-8 -Xlint:-options -d $work $sources
if ($LASTEXITCODE -ne 0) { throw 'javac 编译失败' }

$fixtures = Join-Path $root '../tests/fixtures/disc'
& $java '-Dsun.stdout.encoding=UTF-8' '-Dstdout.encoding=UTF-8' -cp $work com.ntv.player.disc.DiscTest $fixtures
exit $LASTEXITCODE
