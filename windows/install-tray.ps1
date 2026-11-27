# Install the per-user notification icon; the player task is managed separately.
$ErrorActionPreference = 'Stop'
$scriptPath = Join-Path $PSScriptRoot 'tray-windows.ps1'
if (-not (Test-Path -LiteralPath $scriptPath)) { throw 'tray-windows.ps1 is missing' }
$powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $powerShell -Argument ('-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $scriptPath + '"') -WorkingDirectory $PSScriptRoot
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([timespan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'CueScore Tray' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'CueScore notification icon and local service health' -Force | Out-Null
Start-ScheduledTask -TaskName 'CueScore Tray'
