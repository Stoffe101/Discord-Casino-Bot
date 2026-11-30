# Supervisor for the production casino: started by the scheduled task at logon (or by Start-Casino.ps1).
# Runs exactly one bot process for this installation and restarts it after a crash, with backoff.
#
#   exit 0 + stop flag present  -> intentional stop (Stop-Casino.ps1): the supervisor exits
#   exit 2                      -> configuration problem or another instance holds the database: no restart
#   anything else               -> crash: restart after 5 s, 15 s, 30 s, 60 s, 120 s, 300 s ...
#                                  8+ quick failures in a row -> one attempt every 30 minutes ("crash-loop")
# A run longer than 10 minutes resets the failure count. A second supervisor exits at once (mutex).

param([string]$Root = (Split-Path -Parent $PSScriptRoot))
. (Join-Path $PSScriptRoot 'Casino.Common.ps1')
$paths = Get-CasinoPaths $Root
New-Item -ItemType Directory -Force -Path $paths.State, $paths.Logs | Out-Null

$mutex = New-Object System.Threading.Mutex($false, 'Local\EmeraldRoomCasinoSupervisor')
if (-not $mutex.WaitOne(0)) {
    Write-CasinoLog $paths 'supervisor: another supervisor is already running; exiting'
    exit 0
}

function Save-State([hashtable]$State) {
    $State['updated'] = (Get-Date).ToString('o')
    $State['supervisorPid'] = $PID
    ($State | ConvertTo-Json) | Set-Content -LiteralPath $paths.StateFile -Encoding UTF8
}

# Prune old per-run console logs (the app's own JSON logs prune themselves).
function Remove-OldRunLogs {
    Get-ChildItem -LiteralPath $paths.Logs -Filter 'node-*.log' -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } |
        Remove-Item -Force -ErrorAction SilentlyContinue
}

$delays = @(5, 15, 30, 60, 120, 300)
$failures = 0
try {
    Write-CasinoLog $paths "supervisor: started (pid $PID)"
    while ($true) {
        if (Test-Path -LiteralPath $paths.StopFlag) { Write-CasinoLog $paths 'supervisor: stop requested; not starting'; break }
        try {
            $release = Get-CurrentRelease $paths
            if (-not $release) { throw 'no current release (current.txt)' }
            [void](Assert-CasinoDatabasePath $paths)
        } catch {
            Write-CasinoLog $paths "supervisor: cannot start: $($_.Exception.Message)"
            Save-State @{ status = 'refused'; reason = $_.Exception.Message }
            break
        }
        $running = Get-CasinoProcess $paths
        if ($running.Count -gt 0) {
            Write-CasinoLog $paths "supervisor: a casino process for this installation is already running (pid $($running[0].ProcessId)); exiting"
            break
        }
        Remove-OldRunLogs
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
        $out = Join-Path $paths.Logs "node-$stamp.out.log"
        $err = Join-Path $paths.Logs "node-$stamp.err.log"
        $started = Get-Date
        $proc = Start-Process -FilePath 'node' -ArgumentList @("--env-file=$($paths.Config)", '--enable-source-maps', "`"$($release.Main)`"") `
            -WorkingDirectory $release.Dir -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
        $null = $proc.Handle # keeps ExitCode available after exit (Windows PowerShell quirk)
        Write-CasinoLog $paths "supervisor: casino started (pid $($proc.Id), release $($release.Name))"
        Save-State @{ status = 'running'; pid = $proc.Id; release = $release.Name; started = $started.ToString('o'); failures = $failures }
        $proc.WaitForExit()
        $code = $proc.ExitCode
        $uptime = [int]((Get-Date) - $started).TotalSeconds
        Write-CasinoLog $paths "supervisor: casino exited with code $code after $uptime s"
        if (Test-Path -LiteralPath $paths.StopFlag) {
            Save-State @{ status = 'stopped'; lastExit = $code; release = $release.Name }
            Write-CasinoLog $paths 'supervisor: intentional stop; exiting'
            break
        }
        if ($code -eq 2) {
            Save-State @{ status = 'refused'; lastExit = $code; reason = 'configuration problem or another instance holds the database (see logs)' }
            Write-CasinoLog $paths 'supervisor: the bot refused to start (exit 2); not restarting'
            break
        }
        if ($uptime -gt 600) { $failures = 0 }
        $failures++
        $delay = $delays[[Math]::Min($failures - 1, $delays.Count - 1)]
        $status = 'restarting'
        if ($failures -ge 8) { $delay = 1800; $status = 'crash-loop' }
        Save-State @{ status = $status; lastExit = $code; failures = $failures; nextStart = (Get-Date).AddSeconds($delay).ToString('o'); release = $release.Name }
        Write-CasinoLog $paths "supervisor: unexpected exit ($failures in a row); restarting in $delay s"
        $until = (Get-Date).AddSeconds($delay)
        while ((Get-Date) -lt $until) {
            if (Test-Path -LiteralPath $paths.StopFlag) { break }
            Start-Sleep -Seconds 1
        }
    }
} finally {
    Write-CasinoLog $paths 'supervisor: exiting'
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
