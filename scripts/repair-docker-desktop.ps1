#Requires -Version 7.0
[CmdletBinding()]
param([switch]$Repair)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This recovery applies only to Docker Desktop on Windows.' }
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$docker = (Get-Command docker.exe -ErrorAction Stop).Source
$report = [ordered]@{ schema_version=1; started_at=[DateTime]::UtcNow.ToString('o'); ok=$false; changed=$false; backups=@() }

function Invoke-DockerBounded([string[]]$Arguments, [int]$Seconds=10) {
  $start = [Diagnostics.ProcessStartInfo]::new($docker)
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
  $process = [Diagnostics.Process]::Start($start)
  $stdout = $process.StandardOutput.ReadToEndAsync()
  $stderr = $process.StandardError.ReadToEndAsync()
  try {
    if (-not $process.WaitForExit($Seconds * 1000)) {
      $process.Kill($true)
      $process.WaitForExit()
      return @{ code=-1; stdout=$stdout.GetAwaiter().GetResult(); stderr='Docker CLI probe timed out.' }
    }
    return @{ code=$process.ExitCode; stdout=$stdout.GetAwaiter().GetResult(); stderr=$stderr.GetAwaiter().GetResult() }
  } finally { $process.Dispose() }
}

function Get-ServerVersion {
  $probe = Invoke-DockerBounded @('info','--format','{{.ServerVersion}}')
  if ($probe.code -eq 0 -and $probe.stdout.Trim() -match '^\d+\.\d+\.\d+') { return $probe.stdout.Trim() }
  return $null
}

try {
  $version = Get-ServerVersion
  if ($version) {
    $report.ok=$true; $report.server_version=$version
  } else {
    if (-not $Repair) { throw 'Docker Server API is unavailable. Use -Repair only to recover the known stale-socket startup error.' }
    $localRoot = [IO.Path]::GetFullPath($env:LOCALAPPDATA)
    $log = Join-Path $localRoot 'Docker\log\host\com.docker.backend.exe.log'
    $failure = Select-String -LiteralPath $log -Pattern 'backend crashed.*starting services:' | Select-Object -Last 1
    if (-not $failure -or $failure.Line -notmatch '(sailor-ingest\.sock|dockerInference|docker-secrets-engine[/\\]engine\.sock).*The file cannot be accessed by the system') {
      throw 'The failure does not match the supported stale AF_UNIX startup error; no Docker files were changed.'
    }
    $backend = @(Get-Process -Name 'com.docker.backend' -ErrorAction SilentlyContinue)
    if ($backend.Count) {
      $failureTime = [DateTimeOffset]::Parse(($failure.Line -split '\]')[0].TrimStart('['))
      $started = ($backend | Sort-Object StartTime | Select-Object -First 1).StartTime.ToUniversalTime()
      if ($failureTime.UtcDateTime -lt $started) { throw 'The socket error belongs to an older backend instance; refusing to interrupt the current instance.' }
    }
    $report.cause='stale_AF_UNIX_startup_error_1920'
    $stopped = Invoke-DockerBounded @('desktop','stop','--force','--timeout','10') 15
    if (Get-Process -Name 'Docker Desktop','com.docker.backend' -ErrorAction SilentlyContinue) { throw 'Docker did not stop; runtime folders were not changed.' }
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
    foreach ($relative in @('Docker\run','docker-secrets-engine')) {
      $source = [IO.Path]::GetFullPath((Join-Path $localRoot $relative))
      if (-not $source.StartsWith($localRoot + '\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid socket directory boundary.' }
      for ($attempt=0; $attempt -lt 6 -and [IO.Directory]::Exists($source); $attempt++) {
        $entries = @(Get-ChildItem -LiteralPath $source -Force)
        if (-not $entries.Count) { break }
        if ($entries | Where-Object { $_.PSIsContainer -or $_.Length -ne 0 -or -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or ($_.Name -notlike '*.sock' -and $_.Name -notin @('dockerInference','dockerEthernetVfkit')) }) {
          throw "Non-socket data exists in $source; this directory has been preserved without changes."
        }
        $destination = [IO.Path]::GetFullPath($source + '.preserved-' + $stamp + '-' + $attempt)
        if (-not $destination.StartsWith($source + '.preserved-',[StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid backup boundary.' }
        # Rename only the checked parent, without opening or deleting its socket children.
        [IO.Directory]::Move($source,$destination)
        $report.backups += @{ original=$source; backup=$destination }
        $report.changed=$true
      }
      if ([IO.Directory]::Exists($source) -and @(Get-ChildItem -LiteralPath $source -Force).Count) { throw 'Socket directory remains occupied after bounded recovery.' }
      [IO.Directory]::CreateDirectory($source) | Out-Null
    }
    $desktop = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
    if (-not [IO.File]::Exists($desktop)) { throw 'Docker Desktop executable was not found at its standard installation path.' }
    Start-Process -FilePath $desktop -WindowStyle Hidden
    $deadline = [DateTime]::UtcNow.AddSeconds(90)
    do {
      Start-Sleep -Seconds 2
      $version=Get-ServerVersion
    } while (-not $version -and [DateTime]::UtcNow -lt $deadline)
    if (-not $version) { throw 'Docker Server API did not become ready after socket recovery; backups were retained.' }
    $report.ok=$true; $report.server_version=$version
  }
} catch { $report.error=$_.Exception.Message }
finally {
  $report.completed_at=[DateTime]::UtcNow.ToString('o')
  $directory=Join-Path $repoRoot 'output\docker-desktop-recovery'
  [IO.Directory]::CreateDirectory($directory) | Out-Null
  $reportPath=Join-Path $directory ((Get-Date -Format 'yyyyMMdd-HHmmss-fff')+'.json')
  $report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $reportPath -Encoding utf8
  $report.report=$reportPath
  $report | ConvertTo-Json -Depth 6
}
if (-not $report.ok) { exit 1 }
