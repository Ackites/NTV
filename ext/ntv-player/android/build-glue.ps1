#
#
$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { $env:ANDROID_SDK_ROOT }
if (-not $sdk) { throw '未找到 Android SDK：请设置 ANDROID_HOME' }
$androidJar = Join-Path $sdk 'platforms/android-36/android.jar'
if (-not (Test-Path $androidJar)) { throw "缺少 $androidJar：请安装 platforms;android-36" }

$javac = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin/javac' } else { 'javac' }
$jar = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin/jar' } else { 'jar' }

$work = Join-Path $root 'build'
Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force (Join-Path $work 'classpath'), (Join-Path $work 'classes') | Out-Null

try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $classpath = @($androidJar)
    foreach ($file in Get-ChildItem (Join-Path $root 'maven') -Recurse -File) {
        if ($file.Extension -eq '.jar') {
            $classpath += $file.FullName
        } elseif ($file.Extension -eq '.aar') {
            $zip = [IO.Compression.ZipFile]::OpenRead($file.FullName)
            try {
                $entry = $zip.GetEntry('classes.jar')
                if ($entry) {
                    $out = Join-Path $work "classpath/$($file.BaseName).jar"
                    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $out, $true)
                    $classpath += $out
                }
            } finally {
                $zip.Dispose()
            }
        }
    }

    $sources = (Get-ChildItem (Join-Path $root 'java') -Recurse -Filter '*.java').FullName
    & $javac --release 11 -encoding UTF-8 -Xlint:-options -classpath ($classpath -join ';') -d (Join-Path $work 'classes') $sources
    if ($LASTEXITCODE -ne 0) { throw 'javac 编译失败' }

    $glue = Join-Path $root 'glue'
    New-Item -ItemType Directory -Force $glue | Out-Null
    & $jar --create --file (Join-Path $glue 'ntv-player-glue.jar') --date '1980-01-02T00:00:00Z' -C (Join-Path $work 'classes') .
    if ($LASTEXITCODE -ne 0) { throw 'jar 打包失败' }
    Write-Output "已生成 $(Join-Path $glue 'ntv-player-glue.jar')"
} finally {
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
