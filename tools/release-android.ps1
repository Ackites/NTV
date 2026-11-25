#
# The password is read from that file, handed to this run's nsh package through an environment variable only, cleared right after and never printed or put on a command line.
# Changing the key makes an installed app impossible to update in place, so keys/ must not be deleted or edited.
#
param(
    [string]$Keystore = (Join-Path $PSScriptRoot '../keys/ntv-release.p12'),
    [string]$PasswordFile = (Join-Path $PSScriptRoot '../keys/ntv-release.password'),
    [string]$Alias = 'ntv',
    [switch]$Install,
    # Which device to install on (required with several connected); NTV_ADB_SERIAL first and ANDROID_SERIAL after
    [string]$Serial = $(if ($env:NTV_ADB_SERIAL) { $env:NTV_ADB_SERIAL } else { $env:ANDROID_SERIAL })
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
    $target = if ($Serial) { @('-s', $Serial) } else { @() }
    $out = & $adb @target install -r $apk 2>&1
    $out | Select-Object -Last 2
    if ($LASTEXITCODE -ne 0) {
        # INSTALL_FAILED_UPDATE_INCOMPATIBLE: the device holds a debug signed app of the same package, which has to be uninstalled first (clearing its data)
        throw "安装失败：$($out | Select-Object -Last 1)"
    }
}
