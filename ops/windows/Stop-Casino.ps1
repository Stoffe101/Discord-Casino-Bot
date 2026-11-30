# Stops the production casino gracefully. The supervisor sees the stop flag and does not restart it.
#   .\Stop-Casino.ps1                 graceful: the bot finishes in-flight work, closes the database, exits 0
#   .\Stop-Casino.ps1 -TimeoutSeconds 90
# Only the node process started with THIS installation's config file is ever touched. If it does not
# exit in time it is left running and reported (use -Force only after checking Status-Casino.ps1).

param([string]$Root = (Split-Path -Parent $PSScriptRoot), [int]$TimeoutSeconds = 60, [switch]$Force)
. (Join-Path $PSScriptRoot 'Casino.Common.ps1')
$paths = Get-CasinoPaths $Root
$db = Assert-CasinoDatabasePath $paths
New-Item -ItemType Directory -Force -Path $paths.State | Out-Null

# 1. Tell the supervisor this is intentional (it must not restart the bot).
Set-Content -LiteralPath $paths.StopFlag -Value (Get-Date).ToString('o') -Encoding ASCII

$procs = Get-CasinoProcess $paths
if ($procs.Count -eq 0) {
    Write-CasinoLog $paths 'stop: the casino is not running'
} else {
    foreach ($p in $procs) { Write-CasinoLog $paths "stop: verified casino pid $($p.ProcessId) (parent $($p.ParentProcessId))" }
    # 2. Ask the bot to stop: it watches <database>.stop and shuts down cleanly.
    Set-Content -LiteralPath "$db.stop" -Value 'stop' -Encoding ASCII
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-CasinoProcess $paths).Count -gt 0 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
    $left = Get-CasinoProcess $paths
    if ($left.Count -gt 0) {
        if ($Force) {
            foreach ($p in $left) {
                Write-CasinoLog $paths "stop: -Force: ending verified casino pid $($p.ProcessId)"
                Stop-Process -Id $p.ProcessId -Force
            }
        } else {
            Write-CasinoLog $paths "stop: the casino (pid $($left[0].ProcessId)) did not exit within $TimeoutSeconds s; left running"
            exit 1
        }
    }
    Remove-Item -LiteralPath "$db.stop" -Force -ErrorAction SilentlyContinue
    Write-CasinoLog $paths 'stop: the casino has stopped'
}

# 3. The supervisor exits on its own once it sees the flag (also when it is waiting to restart).
$deadline = (Get-Date).AddSeconds(15)
while ((Get-SupervisorProcess $paths).Count -gt 0 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
if ((Get-SupervisorProcess $paths).Count -gt 0) { Write-CasinoLog $paths 'stop: the supervisor is still running; it will exit at its next check' }
exit 0
