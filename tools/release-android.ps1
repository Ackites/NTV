#
#
param(
    [string]$Keystore = (Join-Path $env:USERPROFILE '.ntv-keys/ntv-release.p12'),
    [string]$Alias = 'ntv'
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $Keystore)) { throw "找不到 keystore：$Keystore" }
Set-Location (Join-Path $PSScriptRoot '..')
if (-not $env:LIBCLANG_PATH -and (Test-Path 'C:/Program Files/LLVM/bin')) { $env:LIBCLANG_PATH = 'C:/Program Files/LLVM/bin' }

# nsh packaging only takes ready-made jars and compiles no Java source, so the player glue jar is regenerated first
& ext/ntv-player/android/build-glue.ps1

$secure = Read-Host -AsSecureString 'keystore 密码'
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
    $env:NSH_KEYSTORE_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    nsh package --target android --keystore $Keystore --key-alias $Alias
    if ($LASTEXITCODE -ne 0) { throw "打包失败（退出码 $LASTEXITCODE）" }
} finally {
    Remove-Item Env:NSH_KEYSTORE_PASSWORD -ErrorAction SilentlyContinue
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}

$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { $env:ANDROID_SDK_ROOT }
$tools = Get-ChildItem (Join-Path $sdk 'build-tools') -Directory |
    Sort-Object { [version]($_.Name -replace '[^\d.].*$', '') } | Select-Object -Last 1
& (Join-Path $tools.FullName 'apksigner.bat') verify --print-certs .nsh/out/NTV.apk
if ($LASTEXITCODE -ne 0) { throw '签名校验失败' }
Write-Output "已生成正式包：$((Resolve-Path .nsh/out/NTV.apk).Path)"
