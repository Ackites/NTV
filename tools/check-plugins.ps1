# The plugins' type check: the built-in plugins (ext/ntv-native/plugins) and the example one (plugin-sdk/examples, Quark) against plugin-sdk/ntv-plugin.d.ts.
# It uses the native TypeScript compiler nsh check downloads (run nsh check once first), and $env:NTV_TSC can name another.
# Usage: pwsh tools/check-plugins.ps1, exiting non-zero on errors.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Set-Location (Join-Path $PSScriptRoot '..')

$tsc = $env:NTV_TSC
if (-not $tsc) {
    $cache = Join-Path $env:LOCALAPPDATA 'nsh'
    $tsc = Get-ChildItem -Path $cache -Directory -Filter 'typescript-*' -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending |
        ForEach-Object { Join-Path $_.FullName 'package/lib/tsc.exe' } |
        Where-Object { Test-Path $_ } |
        Select-Object -First 1
}
if (-not $tsc) {
    Write-Error '找不到 TypeScript 编译器：先运行一次 nsh check（它会下载），或设置 $env:NTV_TSC'
}

& $tsc -p docs/plugins/tsconfig.json
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Output '插件类型检查通过'
