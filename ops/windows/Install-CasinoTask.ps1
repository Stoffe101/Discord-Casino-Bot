# Registers (or removes) the casino's own scheduled task, separate from every other task.
#   .\Install-CasinoTask.ps1             register, enabled: starts at logon (30 s delay) and runs the supervisor
#   .\Install-CasinoTask.ps1 -Disabled   register but leave disabled (prepared, not active)
#   .\Install-CasinoTask.ps1 -Enable     enable an already registered task
#   .\Install-CasinoTask.ps1 -Unregister remove it (the casino itself is not stopped)
# Runs as the current user (interactive logon, normal privileges), like the music bot's task, but
# with its own name, script and folder. No other task is read or changed.

param([string]$Root = (Split-Path -Parent $PSScriptRoot), [switch]$Disabled, [switch]$Enable, [switch]$Unregister)
. (Join-Path $PSScriptRoot 'Casino.Common.ps1')
$paths = Get-CasinoPaths $Root
$name = $paths.TaskName

if ($Unregister) {
    if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
    Write-Host "Removed scheduled task $name (if it existed)."
    exit 0
}
if ($Enable) { Enable-ScheduledTask -TaskName $name | Out-Null; Write-Host "Enabled $name."; exit 0 }

$supervisor = Join-Path $paths.Scripts 'run-casino.ps1'
if (-not (Test-Path -LiteralPath $supervisor)) { throw "Missing $supervisor" }
$user = "$env:USERDOMAIN\$env:USERNAME"
$psArguments = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$supervisor`" -Root `"$($paths.Root)`""
# No console window at all: powershell.exe started directly by the task gets a visible console that
# only hides itself after it has started, a flash that can pull a fullscreen game out of focus.
# Windows' console host in headless mode (Windows 10 1903 and later) never creates that window.
$conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
if ((Test-Path -LiteralPath $conhost) -and [Environment]::OSVersion.Version.Build -ge 18362) {
    $action = New-ScheduledTaskAction -Execute $conhost -WorkingDirectory $paths.Root -Argument "--headless powershell.exe $psArguments"
} else {
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -WorkingDirectory $paths.Root -Argument $psArguments
}
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$trigger.Delay = 'PT30S' # after the desktop (and other bots) have started
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$task = New-ScheduledTask -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description 'The Emerald Room casino bot (production). Runs scripts\run-casino.ps1, which restarts the bot after crashes. Managed by the casino scripts only.'
Register-ScheduledTask -TaskName $name -InputObject $task -Force | Out-Null
if ($Disabled) { Disable-ScheduledTask -TaskName $name | Out-Null }
$state = (Get-ScheduledTask -TaskName $name).State
Write-Host "Registered scheduled task $name ($state): at logon of $user, +30 s -> $supervisor"
