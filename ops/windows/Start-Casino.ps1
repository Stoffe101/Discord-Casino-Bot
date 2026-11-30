# Starts the production casino (through its scheduled task when registered, otherwise the supervisor
# directly) and waits until the bot has logged in.
#   .\Start-Casino.ps1 [-WaitSeconds 90]

param([string]$Root = (Split-Path -Parent $PSScriptRoot), [int]$WaitSeconds = 90)
. (Join-Path $PSScriptRoot 'Casino.Common.ps1')
$paths = Get-CasinoPaths $Root
[void](Assert-CasinoDatabasePath $paths)
if (-not (Get-CurrentRelease $paths)) { throw 'No current release. Run Update-Casino.ps1 first.' }

$running = Get-CasinoProcess $paths
if ($running.Count -gt 0) { Write-CasinoLog $paths "start: already running (pid $($running[0].ProcessId))"; exit 0 }

Remove-Item -LiteralPath $paths.StopFlag -Force -ErrorAction SilentlyContinue
$since = Get-Date
$task = Get-ScheduledTask -TaskName $paths.TaskName -ErrorAction SilentlyContinue
if ($task -and $task.State -ne 'Disabled') {
    Write-CasinoLog $paths "start: starting scheduled task $($paths.TaskName)"
    Start-ScheduledTask -TaskName $paths.TaskName
} else {
    Write-CasinoLog $paths 'start: starting the supervisor directly (no enabled scheduled task)'
    $supervisor = Join-Path $paths.Scripts 'run-casino.ps1'
    Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$supervisor`"", '-Root', "`"$($paths.Root)`"") | Out-Null
}

$deadline = (Get-Date).AddSeconds($WaitSeconds)
$reported = @{}
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
    $entries = Get-CasinoLogEntries $paths $since
    if ($entries | Where-Object { $_.msg -like 'logged in as*' }) {
        $p = Get-CasinoProcess $paths
        Write-CasinoLog $paths "start: the casino is online (pid $($p[0].ProcessId))"
        exit 0
    }
    foreach ($e in @($entries | Where-Object { $_.level -eq 'error' })) {
        if ($reported.ContainsKey("$($e.time)")) { continue }
        $reported["$($e.time)"] = $true
        Write-CasinoLog $paths "start: error while starting: $($e.msg)"
    }
}
Write-CasinoLog $paths "start: not online after $WaitSeconds s; see Status-Casino.ps1 and logs"
exit 1
