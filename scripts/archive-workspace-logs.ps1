#Requires -Version 7.0
[CmdletBinding()]
param([switch]$Archive)
$ErrorActionPreference='Stop'
$root=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$directory=[IO.Path]::GetFullPath((Join-Path $root ('output\archived-root-logs\'+(Get-Date -Format 'yyyyMMdd-HHmmss-fff'))))
if(-not $directory.StartsWith((Join-Path $root 'output')+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Invalid archive boundary.'}
$report=[ordered]@{schema_version=1;archived=@();retained=@();errors=@();dry_run=(-not $Archive)}
foreach($file in Get-ChildItem -LiteralPath $root -File -Filter '*.log'){
  # Do not interrupt the running desktop to move its active output streams.
  if($file.Name -in @('.codex-desktop-dev.stdout.log','.codex-desktop-dev.stderr.log')){$report.retained+=$file.Name;continue}
  $source=[IO.Path]::GetFullPath($file.FullName)
  if([IO.Path]::GetDirectoryName($source) -ne $root -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Invalid archive source.'}
  $destination=[IO.Path]::GetFullPath((Join-Path $directory $file.Name))
  if(-not $destination.StartsWith($directory+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Invalid archive destination.'}
  try{
    if($Archive){[IO.Directory]::CreateDirectory($directory)|Out-Null;Move-Item -LiteralPath $source -Destination $destination}
    $report.archived+=@{source=$source;destination=$destination}
  }catch{$report.errors+=@{source=$source;error=$_.Exception.Message}}
}
if($Archive){
  [IO.Directory]::CreateDirectory($directory)|Out-Null
  $report|ConvertTo-Json -Depth 6|Set-Content -LiteralPath (Join-Path $directory 'manifest.json') -Encoding utf8
}
$report|ConvertTo-Json -Depth 6
if($report.errors.Count){exit 1}
