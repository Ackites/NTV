# Builds the Android release packages signed with the release key: one APK per ABI, written to build/ with the intermediate output deleted afterwards.
#
# The output (build/ is cleared first each time, keeping only this run's):
#   build/NTV-<version>-arm64-v8a.apk
#   build/NTV-<version>-armeabi-v7a.apk
#   build/NTV-<version>-x86_64.apk        (the emulator)
# Each ABI's nsh package output goes to .nsh/release/<abi> and the whole .nsh/release is deleted once the APKs are taken out (on a failure too).
# The Rust and cargo build caches (.nsh/rust, target) stay for an incremental build next time.
#
# It uses this machine's keys/ntv-release.p12 and the keystore password file beside it by default (not in Git, put back from a backup after cloning, see docs_zh/release.md).
# The password is read from that file, handed to this run's nsh package through an environment variable only, cleared right after and never printed or put on a command line.
# Changing the key makes an installed app impossible to update in place, so keys/ must not be deleted or edited.
#
# Usage: pwsh tools/release-android.ps1 [-Abi arm64-v8a,x86_64] [-Keystore <path>] [-PasswordFile <path>] [-Alias <alias>] [-Install [-Serial <device>]]
param(
    # The ABIs to build, one APK each
    [string[]]$Abi = @('arm64-v8a', 'armeabi-v7a', 'x86_64'),
    [string]$Keystore = (Join-Path $PSScriptRoot '../keys/ntv-release.p12'),
    [string]$PasswordFile = (Join-Path $PSScriptRoot '../keys/ntv-release.password'),
    [string]$Alias = 'ntv',
    # After packaging, adb installs the APK matching the device's ABI over the existing one
    [switch]$Install,
    # Which device to install on (required with several connected); NTV_ADB_SERIAL first and ANDROID_SERIAL after
    [string]$Serial = $(if ($env:NTV_ADB_SERIAL) { $env:NTV_ADB_SERIAL } else { $env:ANDROID_SERIAL })
)
$ErrorActionPreference = 'Stop'
foreach ($f in $Keystore, $PasswordFile) { if (-not (Test-Path $f)) { throw "找不到 $f（keys/ 不在 Git 里，从备份放回，见 docs_zh/release.md）" } }
$Keystore = (Resolve-Path $Keystore).Path
$PasswordFile = (Resolve-Path $PasswordFile).Path
Set-Location (Join-Path $PSScriptRoot '..')
if (-not $env:LIBCLANG_PATH -and (Test-Path 'C:/Program Files/LLVM/bin')) { $env:LIBCLANG_PATH = 'C:/Program Files/LLVM/bin' }

$version = (Get-Content nsh.json -Raw | ConvertFrom-Json).version
$build = 'build'
$staging = '.nsh/release'
$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { $env:ANDROID_SDK_ROOT }
$tools = Get-ChildItem (Join-Path $sdk 'build-tools') -Directory |
    Sort-Object { [version]($_.Name -replace '[^\d.].*$', '') } | Select-Object -Last 1
$apksigner = Join-Path $tools.FullName 'apksigner.bat'

# Verifies the signature and prints the certificate, which should be CN=NTV rather than the debug key's CN=Android Debug
function Assert-ReleaseSigned([string]$apk) {
    $certs = & $apksigner verify --print-certs $apk
    if ($LASTEXITCODE -ne 0) { throw "签名校验失败：$apk" }
    if ($certs -match 'CN=Android Debug') { throw "仍是调试签名：$apk" }
    $certs | Where-Object { $_ -match 'DN:|SHA-256' } | Select-Object -First 2
}

# nsh packaging only takes ready-made jars and compiles no Java source, so the player glue jar is regenerated first
& ext/ntv-player/android/build-glue.ps1
# nsh's Android runtime is swapped for the patched one (tools/nsh-patches/, see "nsh patches" in docs_zh/development.md)
$env:NSH_RUNTIME = (& tools/nsh-runtime.ps1 | Select-Object -Last 1)

Remove-Item $build, $staging -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory $build | Out-Null
try {
    Set-Item -Path Env:NSH_KEYSTORE_PASSWORD -Value (Get-Content $PasswordFile -Raw).Trim()
    foreach ($a in $Abi) {
        $out = Join-Path $staging $a
        nsh package --target android --abi $a --out $out --keystore $Keystore --key-alias $Alias
        if ($LASTEXITCODE -ne 0) { throw "$a 打包失败（退出码 $LASTEXITCODE）" }
        $apk = Join-Path $build "NTV-$version-$a.apk"
        Move-Item (Join-Path $out 'NTV.apk') $apk
        Assert-ReleaseSigned $apk
    }
} finally {
    Remove-Item Env:NSH_KEYSTORE_PASSWORD -ErrorAction SilentlyContinue
    Remove-Item Env:NSH_RUNTIME -ErrorAction SilentlyContinue
    Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Output '已生成正式包：'
Get-ChildItem $build | ForEach-Object { '  {0}（{1:N1} MB）' -f $_.FullName, ($_.Length / 1MB) }

if ($Install) {
    $adb = Join-Path $sdk 'platform-tools/adb.exe'
    $target = if ($Serial) { @('-s', $Serial) } else { @() }
    # The APK built this time is picked by the ABIs the device supports (preferred first)
    $deviceAbis = ((& $adb @target shell getprop ro.product.cpu.abilist) -join '').Trim() -split ','
    $pick = $deviceAbis | Where-Object { $Abi -contains $_ } | Select-Object -First 1
    if (-not $pick) { throw "没有适合该设备的 APK（设备支持 $($deviceAbis -join ', ')）" }
    $apk = (Resolve-Path (Join-Path $build "NTV-$version-$pick.apk")).Path
    $out = & $adb @target install -r $apk 2>&1
    $out | Select-Object -Last 2
    if ($LASTEXITCODE -ne 0) {
        # INSTALL_FAILED_UPDATE_INCOMPATIBLE: the device holds a debug signed app of the same package, which has to be uninstalled first (clearing its data)
        throw "安装失败：$($out | Select-Object -Last 1)"
    }
    Write-Output "已安装 $pick 包：$apk"
}
