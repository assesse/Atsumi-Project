$ErrorActionPreference='Stop'
# A running desktop owns the database. Only start when no primary Atsumi is running.
$gate=[Threading.Mutex]::new($false,'Local\AtsumiMobileWake')
try {
    try {$locked=$gate.WaitOne(0)} catch [Threading.AbandonedMutexException] {$locked=$true}
    if(!$locked){return}
    $apps=@(Get-CimInstance Win32_Process -Filter "Name='atsumi.exe'" | Where-Object {
        !$_.CommandLine -or $_.CommandLine -notmatch '(?:^|\s)--(?:atsumi-browser|mobile-worker)(?:\s|$)'
    })
    if($apps.Count){return}
    $app = if ((Split-Path -Leaf $PSScriptRoot) -eq 'mobile') { '../../atsumi.exe' } else { '../../.runtime/mobile-desktop/atsumi.exe' }
    $exe=(Resolve-Path (Join-Path $PSScriptRoot $app)).Path
    Start-Process -FilePath $exe -ArgumentList '--mobile-tray' -WorkingDirectory (Split-Path $exe) -WindowStyle Hidden
} finally {
    if($locked){$gate.ReleaseMutex()}
    $gate.Dispose()
}
