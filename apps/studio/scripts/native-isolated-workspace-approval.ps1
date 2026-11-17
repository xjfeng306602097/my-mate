param(
  [Parameter(Mandatory=$true)][int]$DesktopProcessId,
  [Parameter(Mandatory=$true)][string]$ScreenshotPath
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
$process = Get-Process -Id $DesktopProcessId
if ($process.ProcessName -ne 'electron') { throw 'Expected the isolated Electron process.' }
$condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $DesktopProcessId)
$deadline = (Get-Date).AddSeconds(30)
$dialog = $null
while ((Get-Date) -lt $deadline -and -not $dialog) {
  $windows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)
  $dialog = @($windows | Where-Object { $_.Current.Name -eq 'Allow isolated workspace changes' }) | Select-Object -First 1
  if (-not $dialog) { Start-Sleep -Milliseconds 200 }
}
if (-not $dialog) { throw 'The native isolated-workspace permission dialog did not appear.' }
$textCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)
$texts = $dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, $textCondition)
if (-not (@($texts | ForEach-Object { $_.Current.Name }) -contains 'Allow this task to modify an isolated Docker copy of test-workspace?')) {
  throw 'Refusing permission for a workspace other than the isolated test-workspace.'
}
$rect = $dialog.Current.BoundingRectangle
$bitmap = New-Object System.Drawing.Bitmap([int]$rect.Width, [int]$rect.Height)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
try {
  $graphics.CopyFromScreen([int]$rect.Left, [int]$rect.Top, 0, 0, $bitmap.Size)
  $bitmap.Save($ScreenshotPath)
} finally {
  $graphics.Dispose()
  $bitmap.Dispose()
}
$button = $null
$deadline = (Get-Date).AddSeconds(10)
while ((Get-Date) -lt $deadline -and -not $button) {
  $button = @($dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) | Where-Object {
    $_.Current.Name -eq 'Allow for this task' -and $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button
  }) | Select-Object -First 1
  if (-not $button) { Start-Sleep -Milliseconds 200 }
}
if (-not $button) { throw 'The native workspace approval button was not available.' }
$button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
Write-Output 'Granted the isolated test-workspace through its actual native permission dialog; no renderer bypass or auto-approval flag.'
