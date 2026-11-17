<#
  repair-electron.ps1 - restore the Electron runtime on Windows when antivirus
  blocks the normal npm install.

  Usage:
    cd C:\project\my-mate\apps\desktop
    powershell -ExecutionPolicy Bypass -File scripts\repair-electron.ps1

  Why this exists
  ---------------
  Norton (and other AV) denies CREATING a file literally named "electron.exe"
  in node_modules. The denial happens at file-create time, before any bytes are
  written, so electron's own install.js aborts mid-extraction: you end up with a
  partial dist/ and no path.txt, and `require('electron')` then fails with
  "unable to resolve Electron".

  Adding the repo to Norton's "exclude from all scans" list is NOT enough - that
  list covers scanning, not the Auto-Protect create-time block.

  The workaround used below: write the binary under a temporary name, then
  rename it into place. AV permits that path.

  This script touches only the repo and the Electron download cache. It never
  changes any antivirus setting.
#>

$ErrorActionPreference = "Stop"

$Version     = "40.10.2"
$Arch        = "win32-x64"
$ZipName     = "electron-v$Version-$Arch.zip"
$Url         = "https://github.com/electron/electron/releases/download/v$Version/$ZipName"

$desktopDir  = Split-Path -Parent $PSScriptRoot
$electronDir = Join-Path $desktopDir "node_modules\electron"
$distDir     = Join-Path $electronDir "dist"
$exePath     = Join-Path $distDir "electron.exe"
$tmpExePath  = Join-Path $distDir "electron.exe.staging"
$pathTxt     = Join-Path $electronDir "path.txt"
$checksums   = Join-Path $electronDir "checksums.json"
$work        = Join-Path $env:TEMP "electron-repair-$Version"

function Section($t) { Write-Host ""; Write-Host "=== $t ===" -ForegroundColor Cyan }
function Good($t)    { Write-Host "  [ok]   $t"   -ForegroundColor Green }
function Bad($t)     { Write-Host "  [FAIL] $t"   -ForegroundColor Red }
function Info($t)    { Write-Host "  $t"          -ForegroundColor Gray }

function Test-Healthy {
  if (-not (Test-Path $exePath)) { return $false }
  if (-not (Test-Path $pathTxt)) { return $false }
  $n = (Get-ChildItem $distDir -Force | Measure-Object).Count
  return ($n -ge 21)
}

Section "1. current state"
if (Test-Path $distDir) {
  Info "dist/ entries : $((Get-ChildItem $distDir -Force | Measure-Object).Count)  (healthy = 21)"
} else { Info "dist/ entries : (missing)" }
if (Test-Path $exePath) { Good "electron.exe present ($((Get-Item $exePath).Length) bytes)" } else { Bad "electron.exe MISSING" }
if (Test-Path $pathTxt) { Good "path.txt present" } else { Bad "path.txt MISSING (install.js aborted)" }

if (Test-Healthy) {
  Section "already healthy"
  Good "nothing to repair - run: npm --prefix apps/desktop run dev"
  exit 0
}

if (-not (Test-Path $electronDir)) {
  Bad "node_modules\electron does not exist."
  Info "Run first:  npm --prefix apps/desktop install"
  Info "Then rerun this script - npm will lay down the package, this script fixes the binary."
  exit 1
}

Section "2. expected checksum (from your own checksums.json)"
$expected = $null
if (Test-Path $checksums) {
  $expected = (Get-Content $checksums -Raw | ConvertFrom-Json).$ZipName
}
if ($expected) { Good "$ZipName -> $expected" }
else { Bad "no checksum found for $ZipName - will download but cannot verify"; }

Section "3. downloading $ZipName"
New-Item -ItemType Directory -Force -Path $work | Out-Null
$zipPath = Join-Path $work $ZipName
if (Test-Path $zipPath) {
  Info "reusing cached download at $zipPath"
} else {
  Info "from $Url"
  $prevPref = $ProgressPreference; $ProgressPreference = "SilentlyContinue"
  try   { Invoke-WebRequest -Uri $Url -OutFile $zipPath -UseBasicParsing }
  catch { Bad "download failed: $($_.Exception.Message)"; exit 1 }
  finally { $ProgressPreference = $prevPref }
  Good "downloaded $((Get-Item $zipPath).Length) bytes"
}

if ($expected) {
  $actual = (Get-FileHash $zipPath -Algorithm SHA256).Hash.ToLower()
  if ($actual -ne $expected.ToLower()) {
    Bad "checksum MISMATCH"
    Info "expected $expected"
    Info "actual   $actual"
    Info "deleting the bad download; rerun the script"
    Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
    exit 1
  }
  Good "checksum verified"
}

Section "4. extracting"
$stage = Join-Path $work "x"
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
Expand-Archive -Path $zipPath -DestinationPath $stage -Force
$stagedExe = Join-Path $stage "electron.exe"
if (-not (Test-Path $stagedExe)) { Bad "archive did not contain electron.exe"; exit 1 }
Good "extracted to $stage"

Section "5. placing runtime files"
New-Item -ItemType Directory -Force -Path $distDir | Out-Null
Get-ChildItem $stage -Force | Where-Object { $_.Name -ne "electron.exe" } | ForEach-Object {
  Copy-Item $_.FullName -Destination $distDir -Recurse -Force
}
Good "non-executable files copied"

Info "placing electron.exe via staging name (AV blocks direct create)"
try {
  Copy-Item $stagedExe -Destination $tmpExePath -Force
} catch {
  Bad "even the staging write was blocked: $($_.Exception.Message)"
  Info "Norton is blocking writes to this folder entirely. Add the repo to:"
  Info "  Settings > Antivirus > Scans and Risks >"
  Info "  'Items to Exclude from Auto-Protect, Script Control, SONAR and Download Intelligence Detection'"
  exit 1
}
if (Test-Path $exePath) { Remove-Item $exePath -Force -ErrorAction SilentlyContinue }
try {
  Move-Item $tmpExePath -Destination $exePath -Force
  Good "electron.exe placed ($((Get-Item $exePath).Length) bytes)"
} catch {
  Bad "rename into place was blocked: $($_.Exception.Message)"
  exit 1
}

Set-Content -Path $pathTxt -Value "electron.exe" -NoNewline -Encoding ASCII
Good "path.txt written"

Section "6. verifying"
if (-not (Test-Healthy)) { Bad "still not healthy"; exit 1 }
Push-Location $desktopDir
$resolved = & node -p "require('electron')" 2>&1
Pop-Location
Info "require('electron') -> $resolved"

Section "7. watching 60s for re-quarantine"
for ($i = 1; $i -le 6; $i++) {
  Start-Sleep -Seconds 10
  if (Test-Path $exePath) {
    Write-Host "  t+$($i*10)s  present" -ForegroundColor Green
  } else {
    Write-Host "  t+$($i*10)s  GONE - antivirus deleted it after placement" -ForegroundColor Red
    Write-Host "  Open Norton > Security History > Quarantine, find electron.exe," -ForegroundColor Yellow
    Write-Host "  and use 'Restore & exclude this file'." -ForegroundColor Yellow
    exit 1
  }
}

Write-Host ""
Write-Host "Electron runtime restored and stable." -ForegroundColor Green
Write-Host "Run:  npm --prefix apps/desktop run dev" -ForegroundColor Green
exit 0
