# Shows the production casino's state: process, release, database, uptime, recent problems, backups.
param([string]$Root = (Split-Path -Parent $PSScriptRoot), [int]$Hours = 24)
. (Join-Path $PSScriptRoot 'Casino.Common.ps1')
$paths = Get-CasinoPaths $Root

$out = [ordered]@{}
$release = $null
try { $release = Get-CurrentRelease $paths } catch { $out['Release'] = "BROKEN: $($_.Exception.Message)" }
if ($release) {
    $m = $release.Manifest
    $out['Release'] = if ($m) { "$($m.version) ($($m.commit.Substring(0, 7)), built $($m.builtAt))" } else { $release.Name }
}
try { $out['Database'] = Assert-CasinoDatabasePath $paths } catch { $out['Database'] = "PROBLEM: $($_.Exception.Message)" }

$procs = Get-CasinoProcess $paths
if ($procs.Count -eq 1) {
    $p = $procs[0]
    $created = $p.CreationDate
    $up = (Get-Date) - $created
    $out['Status'] = 'RUNNING'
    $out['PID'] = "$($p.ProcessId) (verified: started with $($paths.Config))"
    $out['Uptime'] = '{0}d {1:00}h {2:00}m' -f $up.Days, $up.Hours, $up.Minutes
    $out['Memory'] = '{0} MB' -f [int]((Get-Process -Id $p.ProcessId).WorkingSet64 / 1MB)
} elseif ($procs.Count -gt 1) {
    $out['Status'] = "PROBLEM: $($procs.Count) casino processes for one installation: $($procs.ProcessId -join ', ')"
} else {
    $out['Status'] = 'STOPPED'
}
$sup = Get-SupervisorProcess $paths
$out['Supervisor'] = if ($sup.Count) { "running (pid $($sup[0].ProcessId))" } else { 'not running' }
if (Test-Path -LiteralPath $paths.StateFile) {
    $state = Get-Content -LiteralPath $paths.StateFile -Raw | ConvertFrom-Json
    $out['Supervisor state'] = "$($state.status) (updated $($state.updated))" + $(if ($state.failures) { ", $($state.failures) failure(s) in a row" } else { '' })
}
$out['Stop flag'] = if (Test-Path -LiteralPath $paths.StopFlag) { 'set (intentionally stopped; Start-Casino.ps1 clears it)' } else { 'not set' }
$task = Get-ScheduledTask -TaskName $paths.TaskName -ErrorAction SilentlyContinue
$out['Autostart task'] = if ($task) { "$($paths.TaskName): $($task.State)" } else { 'not registered' }

$backups = Get-ChildItem -LiteralPath $paths.Backups -Filter 'casino-*.db' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending
$verified = $backups | Where-Object { Test-Path -LiteralPath "$($_.FullName).json" } | Select-Object -First 1
$out['Latest backup'] = if ($verified) { "$($verified.Name) ($([int]($verified.Length / 1KB)) KB, $([int]((Get-Date) - $verified.LastWriteTime).TotalHours) h ago, verified)" } else { 'none' }
$out['Backups kept'] = @($backups).Count

$entries = @(Get-CasinoLogEntries $paths (Get-Date).AddHours(-$Hours))
$problems = @($entries | Where-Object { $_.level -eq 'error' -or $_.level -eq 'warn' })
$out["Errors/warnings ($Hours h)"] = "$(@($problems | Where-Object { $_.level -eq 'error' }).Count) / $(@($problems | Where-Object { $_.level -eq 'warn' }).Count)"
$out | Format-Table -AutoSize -HideTableHeaders | Out-String -Width 200 | Write-Host
if ($problems.Count) {
    Write-Host 'Most recent problems:'
    $problems | Select-Object -Last 8 | ForEach-Object { Write-Host ("  {0} {1,-5} {2}" -f $_.time, $_.level, $_.msg) }
}
