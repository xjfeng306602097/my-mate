const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

async function stopBrowserProfileProcesses(profile, executable) {
  if (process.platform !== 'win32' || !executable) return;
  const script = `
$cleanupProfile = $env:MY_MATE_BROWSER_CLEANUP_PROFILE
$cleanupExecutable = $env:MY_MATE_BROWSER_CLEANUP_EXECUTABLE
$argument = '(?:^|\\s)--user-data-dir=(?:"' + [regex]::Escape($cleanupProfile) + '"|' + [regex]::Escape($cleanupProfile) + ')(?:\\s|$)'
$owned = Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
  $_.ExecutablePath -eq $cleanupExecutable -and $_.CommandLine -match $argument -and
  $_.CommandLine -match '(?:^|\\s)--remote-debugging-address=127\\.0\\.0\\.1(?:\\s|$)'
}
foreach ($process in $owned) {
  $current = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $process.ProcessId)
  if ($current.CreationDate -ne $process.CreationDate -or $current.CommandLine -ne $process.CommandLine) { continue }
  & taskkill.exe /PID $process.ProcessId /T /F | Out-Null
  if ($LASTEXITCODE -ne 0 -and (Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue)) { throw 'Dedicated browser process could not be stopped.' }
}
`;
  await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 15_000,
    env: { ...process.env, MY_MATE_BROWSER_CLEANUP_PROFILE: profile, MY_MATE_BROWSER_CLEANUP_EXECUTABLE: executable },
  });
}

module.exports = { stopBrowserProfileProcesses };
