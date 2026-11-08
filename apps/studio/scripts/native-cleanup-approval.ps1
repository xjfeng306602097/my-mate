param([string]$FixturePath, [ValidateSet('approve','reject','observe')][string]$Decision, [string]$ScreenshotPath)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class CleanupTestInput {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool IsChild(IntPtr parent, IntPtr child);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr handle, uint message, UIntPtr wParam, IntPtr lParam, uint flags, uint timeout, out UIntPtr result);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr handle, IntPtr context, uint flags);
}
'@
[CleanupTestInput]::SetProcessDPIAware() | Out-Null
if (-not $FixturePath -or -not (Split-Path -Leaf $FixturePath).StartsWith('my-mate-cleanup-e2e-')) { throw 'Only disposable cleanup test fixtures may be approved.' }
$deadline = (Get-Date).AddMinutes(3)
while ((Get-Date) -lt $deadline) {
  $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, 'Delete old Windows cleanup files?')
  $dialog = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $condition)
  if ($dialog) {
    $elements = $dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $names = @($elements | ForEach-Object { $_.Current.Name })
    if (-not (($names -join "`n").Contains($FixturePath))) { throw 'Native dialog does not name the disposable fixture; refusing approval.' }
    $label = if ($Decision -eq 'approve') { 'Delete inspected files' } else { 'Cancel' }
    $button = $elements | Where-Object { $_.Current.Name.Replace('&','') -eq $label -and $_.Current.ControlType -in @([System.Windows.Automation.ControlType]::Button, [System.Windows.Automation.ControlType]::Pane) } | Select-Object -First 1
    if (-not $button) { throw "Native button not found: $label. Names: $($names -join '; ')" }
    if ($ScreenshotPath) {
      $bounds = $dialog.Current.BoundingRectangle
      $bitmap = [System.Drawing.Bitmap]::new([int]$bounds.Width, [int]$bounds.Height)
      $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
      $context = $graphics.GetHdc()
      [CleanupTestInput]::PrintWindow([IntPtr]$dialog.Current.NativeWindowHandle, $context, 2) | Out-Null
      $graphics.ReleaseHdc($context)
      $bitmap.Save($ScreenshotPath, [System.Drawing.Imaging.ImageFormat]::Png)
      $graphics.Dispose()
      $bitmap.Dispose()
    }
    if ($Decision -eq 'observe') {
      @{decision='observe'; fixture=$FixturePath; dialog=$dialog.Current.Name; input='read-only native observation'; screenshot=$ScreenshotPath} | ConvertTo-Json -Compress
      exit 0
    }
    $currentDialog = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $condition)
    if (-not $currentDialog) { throw 'Native cleanup dialog closed before the explicit decision was invoked.' }
    $currentElements = $currentDialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $currentButton = $currentElements | Where-Object { $_.Current.Name.Replace('&','') -eq $label -and $_.Current.IsEnabled } | Select-Object -First 1
    if (-not $currentButton) {
      $description = @($currentElements | Where-Object { $_.Current.Name -match 'Cancel|Delete inspected' } | ForEach-Object { "name=$($_.Current.Name) enabled=$($_.Current.IsEnabled) type=$($_.Current.ControlType.ProgrammaticName) same=$($_.Current.Name.Replace('&','') -eq $label)" }) -join '; '
      throw "No selectable native button: $description"
    }
    if (-not $currentButton) { Start-Sleep -Milliseconds 300; continue }
    $handle = [IntPtr]$currentDialog.Current.NativeWindowHandle
    $buttonHandle = [IntPtr]$currentButton.Current.NativeWindowHandle
    if (-not $buttonHandle -or -not [CleanupTestInput]::IsChild($handle, $buttonHandle)) { throw "No verified native child handle: dialog=$handle button=$buttonHandle" }
    $dialogTitle = $currentDialog.Current.Name
    $result = [UIntPtr]::Zero
    $sent = [CleanupTestInput]::SendMessageTimeout($buttonHandle, 0x00F5, [UIntPtr]::Zero, [IntPtr]::Zero, 2, 5000, [ref]$result)
    if ($sent -eq [IntPtr]::Zero) { throw 'The verified native test button did not accept BM_CLICK.' }
    @{decision=$Decision; fixture=$FixturePath; dialog=$dialogTitle; button=$label; input='native-button-BM_CLICK'; screenshot=$ScreenshotPath} | ConvertTo-Json -Compress
    exit 0
  }
  Start-Sleep -Milliseconds 300
}
throw 'Native cleanup confirmation was not observed.'
