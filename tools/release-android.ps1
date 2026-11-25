#
# The password is read from that file, handed to this run's nsh package through an environment variable only, cleared right after and never printed or put on a command line.
#
param(
    [string]$Keystore = (Join-Path $PSScriptRoot '../keys/ntv-release.p12'),
    [string]$PasswordFile = (Join-Path $PSScriptRoot '../keys/ntv-release.password'),
    [string]$Alias = 'ntv',
    [switch]$Install
)
$ErrorActionPreference = 'Stop'
foreach ($f in $Keystore, $PasswordFile) { if (-not (Test-Path $f)) { throw "找不到 $f" } }
$Keystore = (Resolve-Path $Keystore).Path
$PasswordFile = (Resolve-Path $PasswordFile).Path
Set-Location (Join-Path $PSScriptRoot '..')
if (-not $env:LIBCLANG_PATH -and (Test-Path 'C:/Program Files/LLVM/bin')) { $env:LIBCLANG_PATH = 'C:/Program Files/LLVM/bin' }

# nsh packaging only takes ready-made jars and compiles no Java source, so the player glue jar is regenerated first
& ext/ntv-player/android/build-glue.ps1

try {
    Set-Item -Path Env:NSH_KEYSTORE_PASSWORD -Value (Get-Content $PasswordFile -Raw).Trim()
    nsh package --target android --keystore $Keystore --key-alias $Alias
    if ($LASTEXITCODE -ne 0) { throw "打包失败（退出码 $LASTEXITCODE）" }
} finally {
    Remove-Item Env:NSH_KEYSTORE_PASSWORD -ErrorAction SilentlyContinue
}

# Verifies the signature and prints the certificate, which should be CN=NTV rather than the debug key's CN=Android Debug
$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { $env:ANDROID_SDK_ROOT }
$tools = Get-ChildItem (Join-Path $sdk 'build-tools') -Directory |
    Sort-Object { [version]($_.Name -replace '[^\d.].*$', '') } | Select-Object -Last 1
$apk = (Resolve-Path .nsh/out/NTV.apk).Path
$certs = & (Join-Path $tools.FullName 'apksigner.bat') verify --print-certs $apk
if ($LASTEXITCODE -ne 0) { throw '签名校验失败' }
$certs | Where-Object { $_ -match 'DN:|SHA-256' }
if ($certs -match 'CN=Android Debug') { throw '仍是调试签名' }
Write-Output "已生成正式包：$apk"

if ($Install) {
    $adb = Join-Path $sdk 'platform-tools/adb.exe'
    & $adb install -r $apk
    if ($LASTEXITCODE -ne 0) { throw '安装失败：若设备上装着调试签名的同包名应用，先卸载它' }
}
