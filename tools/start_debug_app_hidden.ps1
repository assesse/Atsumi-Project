[CmdletBinding()]
param(
  [switch]$CheckOnly
)

$ErrorActionPreference = "Stop"
# This launcher runs Windows PowerShell 5.1 even when started by a PowerShell 7
# host. Prefer its own built-in modules; an inherited PS7 Utility module can
# otherwise make Get-FileHash unavailable during media-tool verification.
# This changes only this launcher/child environment, not user or system settings.
$launcherBuiltinModules = [System.IO.Path]::Combine($PSHOME, "Modules")
$env:PSModulePath = (@($launcherBuiltinModules) + @(
  $env:PSModulePath -split ";" | Where-Object { $_ -and $_ -ne $launcherBuiltinModules }
)) -join ";"
$projectRoot = Split-Path -Parent $PSScriptRoot
$frontendRunner = Join-Path $PSScriptRoot "run_frontend.ps1"
$developmentRunner = Join-Path $PSScriptRoot "run_tauri_dev.ps1"
$runtimeDirectory = Join-Path $projectRoot ".runtime"
$logPath = Join-Path $runtimeDirectory "debug-launch.log"
$standardOutput = Join-Path $runtimeDirectory "debug-app.stdout.log"
$standardError = Join-Path $runtimeDirectory "debug-app.stderr.log"

function Show-AtsumiLaunchFailure {
  param([string]$Detail)
  # This launcher has no console. A failed dev server must be actionable,
  # not look like a desktop shortcut that did nothing. Never kill its owner.
  $hint = if ($Detail -match 'EACCES|permission denied|No available Atsumi development port') {
    "Windows blocked the development server port. See the endpoint and error in the launch logs. No existing app or recording was stopped."
  } elseif ($Detail -match 'Port \d+ is already in use|EADDRINUSE') {
    "Another server took the development port during launch. Try again to select an available port. No existing app or recording was stopped."
  } else {
    "The development app could not start. See the launch logs for details."
  }
  Add-Type -AssemblyName System.Windows.Forms
  [void][System.Windows.Forms.MessageBox]::Show(
    "$hint`r`n`r`n$logPath`r`n$standardError",
    "Atsumi - launch failed", [System.Windows.Forms.MessageBoxButtons]::OK,
    [System.Windows.Forms.MessageBoxIcon]::Error
  )
}

New-Item -ItemType Directory -Force -Path $runtimeDirectory | Out-Null

if (-not (Test-Path -LiteralPath $frontendRunner -PathType Leaf)) {
  "Missing tools\run_frontend.ps1" | Add-Content -LiteralPath $logPath -Encoding UTF8
  exit 1
}

if (-not (Test-Path -LiteralPath (Join-Path $projectRoot "node_modules\@tauri-apps\cli\tauri.js") -PathType Leaf)) {
  "Frontend dependencies are missing. Run pnpm install once." |
    Add-Content -LiteralPath $logPath -Encoding UTF8
  exit 1
}

if ($CheckOnly) {
  "Debug launcher check completed successfully." |
    Add-Content -LiteralPath $logPath -Encoding UTF8
  exit 0
}

$browserProcessIds = @(Get-CimInstance Win32_Process -Filter "Name = 'atsumi.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match '(?:^|\s)--atsumi-browser(?:\s|$)' } | ForEach-Object ProcessId)
$runningApp = @(Get-Process -Name "atsumi" -ErrorAction SilentlyContinue | Where-Object { $_.Id -notin $browserProcessIds })
if ($runningApp) {
  $expectedDebugExecutable = Join-Path $projectRoot "src-tauri\target\debug\atsumi.exe"
  $differentBuild = @($runningApp | Where-Object {
    # Missing executable information is also a reason not to start another
    # worker against the same database. Do not silently open the release UI.
    $_.Path -ine $expectedDebugExecutable
  })
  if ($differentBuild.Count -gt 0) {
    "A different Atsumi build is running. Debug launch was not redirected and no process was stopped." |
      Add-Content -LiteralPath $logPath -Encoding UTF8
    Add-Type -AssemblyName System.Windows.Forms
    [void][System.Windows.Forms.MessageBox]::Show(
      "A release or another Atsumi build is already running. Close it from its tray menu, then open Atsumi (Debug) again. Your downloads and recordings have not been stopped.",
      "Atsumi - debug launch", [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Information
    )
    exit 75
  }
  # A desktop shortcut is also a way to bring a minimized/tray window back.
  # Never silently exit, spawn another watcher, or kill a recording here.
  Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class AtsumiLauncherWindow {
  private delegate bool WindowVisitor(IntPtr hwnd, IntPtr context);
  [DllImport("user32.dll")]
  private static extern bool EnumWindows(WindowVisitor visitor, IntPtr context);
  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int count);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetClassName(IntPtr hwnd, StringBuilder text, int count);
  public static IntPtr FindMainWindow(uint processId) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, context) => {
      uint owner;
      GetWindowThreadProcessId(hwnd, out owner);
      if (owner != processId) return true;
      var title = new StringBuilder(256);
      var kind = new StringBuilder(256);
      GetWindowText(hwnd, title, title.Capacity);
      GetClassName(hwnd, kind, kind.Capacity);
      if (kind.ToString() != "Tauri Window" || title.ToString() != "Atsumi") return true;
      found = hwnd;
      return false;
    }, IntPtr.Zero);
    return found;
  }
  [DllImport("user32.dll", SetLastError = true)]
  public static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint message,
    UIntPtr wparam, IntPtr lparam, uint flags, uint timeout, out UIntPtr result);
  [DllImport("user32.dll")]
  public static extern bool ShowWindowAsync(IntPtr hwnd, int command);
  [DllImport("user32.dll")]
  public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hwnd);
}

'@
  foreach ($existingApp in $runningApp) {
    # Process.MainWindowHandle can pick the visible 16px single-instance helper
    # instead of the minimized main window. Resolve our exact window identity.
    $existingWindow = [AtsumiLauncherWindow]::FindMainWindow([uint32]$existingApp.Id)
    if ($existingWindow -eq [IntPtr]::Zero) { continue }
    $windowReply = [UIntPtr]::Zero
    $responsive = [AtsumiLauncherWindow]::SendMessageTimeout(
      $existingWindow, 0, [UIntPtr]::Zero, [IntPtr]::Zero, 2, 750, [ref]$windowReply
    ) -ne [IntPtr]::Zero
    if ($responsive) {
      $showCommand = if ([AtsumiLauncherWindow]::IsIconic($existingWindow)) { 9 } else { 5 }
      [void][AtsumiLauncherWindow]::ShowWindowAsync($existingWindow, $showCommand)
      [void][AtsumiLauncherWindow]::SetForegroundWindow($existingWindow)
      "Restored the existing Atsumi window (PID $($existingApp.Id))." |
        Add-Content -LiteralPath $logPath -Encoding UTF8
      exit 0
    }
  }
  "Atsumi is running but its window could not be restored. No process was terminated." |
    Add-Content -LiteralPath $logPath -Encoding UTF8
  # The launcher is hidden; an actionable notice must not disappear in its log.
  Add-Type -AssemblyName System.Windows.Forms
  [void][System.Windows.Forms.MessageBox]::Show(
    "Atsumi is already running, but its window is not responding or is still starting. Wait briefly and try again. If it stays unresponsive, close Atsumi in Task Manager after checking recording activity.",
    "Atsumi", [System.Windows.Forms.MessageBoxButtons]::OK,
    [System.Windows.Forms.MessageBoxIcon]::Warning
  )
  exit 74
}

# Watch the direct runner, not an inherited stdout pipe. An independent
# background service can outlive Tauri and keep PowerShell's 1>/2> open.
$createdNew = $false
$launcherMutex = [System.Threading.Mutex]::new(
  $true, "Local\AtsumiNext.DebugLauncher.Runner", [ref]$createdNew
)
if (-not $createdNew) {
  $launcherMutex.Dispose()
  "A debug launch is already in progress." | Add-Content -LiteralPath $logPath -Encoding UTF8
  exit 73
}

$runner = $null
$exitCode = 1
$failureDetail = ""
try {
  @(
    "Atsumi - current-source development app"
    "Started: $([DateTimeOffset]::Now.ToString('O'))"
    "Branch: $(git -C $projectRoot branch --show-current)"
    "Commit: $(git -C $projectRoot rev-parse --short HEAD)"
  ) | Set-Content -LiteralPath $logPath -Encoding UTF8
  # Older launchers may still own their lock after the direct runner exited.
  # Only recover a positively identified idle launcher in this checkout.
  $legacy = $null
  if ([System.Threading.Mutex]::TryOpenExisting("Local\AtsumiNext.DebugLauncher", [ref]$legacy)) {
    $legacy.Dispose()
    $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
    $processes = @(Get-CimInstance Win32_Process -Filter "SessionId=$session AND (Name='powershell.exe' OR Name='atsumi.exe')" -ErrorAction Stop)
    $previous = @($processes | Where-Object {
      $_.Name -eq "powershell.exe" -and $_.ProcessId -ne $PID -and
      $_.CommandLine -and $_.CommandLine.Contains($PSCommandPath)
    })
    $busy = @($processes | Where-Object {
      $_.Name -eq "atsumi.exe" -or
      $_.ParentProcessId -in $previous.ProcessId -or
      ($_.CommandLine -and $_.CommandLine.Contains($developmentRunner))
    })
    if ($previous.Count -ne 1 -or $busy.Count -or
        $previous[0].CreationDate -gt (Get-Date).AddMinutes(-1)) {
      "Previous debug launch is active or not identifiable. No process stopped." |
        Add-Content -LiteralPath $logPath -Encoding UTF8
      exit 73
    }
    "Previous launcher has no runner or app. Starting a new supervised runner." |
      Add-Content -LiteralPath $logPath -Encoding UTF8
  }
  if (-not (Test-Path -LiteralPath $developmentRunner -PathType Leaf)) {
    throw "Missing tools\run_tauri_dev.ps1"
  }

  # Never truncate a log still in use by an older process.
  foreach ($file in @($standardOutput, $standardError)) {
    try {
      $stream = [IO.File]::Open($file, 'OpenOrCreate', 'Write', 'None')
      $stream.Dispose()
    } catch [IO.IOException] {
      $standardOutput = Join-Path $runtimeDirectory "debug-app.$PID.stdout.log"
      $standardError = Join-Path $runtimeDirectory "debug-app.$PID.stderr.log"
      break
    }
  }
  @(
    "Starting Tauri development mode. Rust uses the incremental debug cache and frontend changes use Vite."
    "Output: $standardOutput"
    "Errors: $standardError"
  ) | Add-Content -LiteralPath $logPath -Encoding UTF8

  $powershellPath = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
  $runner = Start-Process -FilePath $powershellPath -WindowStyle Hidden -PassThru `
    -WorkingDirectory $projectRoot -RedirectStandardOutput $standardOutput -RedirectStandardError $standardError `
    -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $developmentRunner + '"'))
  # A finite wait observes just the process. -Wait also waits for descendants.
  $null = $runner.Handle
  while (-not $runner.WaitForExit(1000)) {}
  $exitCode = $runner.ExitCode
  if ($null -eq $exitCode) { throw "No exit code from the development runner." }
  "Development process exit code: $exitCode" | Add-Content -LiteralPath $logPath -Encoding UTF8
  if ($exitCode -ne 0) {
    $failureDetail = Get-Content -LiteralPath $standardError -Tail 80 -ErrorAction SilentlyContinue | Out-String
  }
} catch {
  $exitCode = 1
  $failureDetail = $_ | Out-String
  $failureDetail | Add-Content -LiteralPath $logPath -Encoding UTF8
} finally {
  if ($null -ne $runner) { $runner.Dispose() }
  $launcherMutex.ReleaseMutex()
  $launcherMutex.Dispose()
}
# A pending error dialog must not prevent the next desktop launch.
if ($exitCode -ne 0) { Show-AtsumiLaunchFailure -Detail $failureDetail }
exit $exitCode
