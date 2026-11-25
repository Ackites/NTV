# The adb helpers used to verify on a real device (see docs_zh/testing.md). Usage: . tools/adb.ps1; the device defaults to 127.0.0.1:16448 and $env:NTV_ADB_SERIAL overrides it.
$script:adb = "$env:ANDROID_HOME/platform-tools/adb.exe"
$script:s = if ($env:NTV_ADB_SERIAL) { $env:NTV_ADB_SERIAL } else { '127.0.0.1:16448' }
Set-Location (Join-Path $PSScriptRoot '..')
New-Item -ItemType Directory -Force .nsh/shots | Out-Null

function A { & $script:adb -s $script:s @args }
function Shot($name) { A shell screencap -p "/sdcard/$name.png"; A pull "/sdcard/$name.png" ".nsh/shots/$name.png" 2>&1 | Out-Null; Write-Output "saved $name" }
function Dump { A shell uiautomator dump /sdcard/ui.xml 2>&1 | Out-Null; A pull /sdcard/ui.xml .nsh/shots/ui.xml 2>&1 | Out-Null; [xml](Get-Content .nsh/shots/ui.xml -Raw -Encoding UTF8) }
function Nodes($x) { @($x.SelectNodes('//node')) }
function Find($x, $label) { Nodes $x | Where-Object { $_.'content-desc' -eq $label -or $_.text -eq $label } | Select-Object -First 1 }
function Center($node) { if ($node.bounds -match '\[(\d+),(\d+)\]\[(\d+),(\d+)\]') { return @([int](([int]$matches[1] + [int]$matches[3]) / 2), [int](([int]$matches[2] + [int]$matches[4]) / 2)) } }
function TapNode($node) { if ($node) { $c = Center $node; A shell input tap $c[0] $c[1]; return $true }; return $false }
function TapLabel($label) { $n = Find (Dump) $label; if (TapNode $n) { Write-Output "tapped $label" } else { Write-Output "NOT FOUND $label" } }
# Poster cards: among the tappable nodes with a screen reader label, the ones vertically inside the poster wall's area
function Posters($x) { Nodes $x | Where-Object { $_.clickable -eq 'true' -and $_.'content-desc' -and $_.bounds -match '\[\d+,(\d+)\]' -and [int]$matches[1] -gt 480 -and [int]$matches[1] -lt 1720 } | ForEach-Object { $_.'content-desc' } }
function Rot { $l = A shell dumpsys window displays | Select-String 'mRotation=' | Select-Object -First 1; if ("$l" -match 'mRotation=(\w+)') { $matches[1] } }
function AppCrash { A logcat -d -b crash | Select-String -Pattern 'com.ntv.app' | Select-Object -Last 5 }
function Restart { A shell am force-stop com.ntv.app; A shell monkey -p com.ntv.app -c android.intent.category.LAUNCHER 1 2>&1 | Out-Null }
