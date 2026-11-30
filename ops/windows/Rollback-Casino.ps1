# Switches the production casino back to an earlier release.
#   .\Rollback-Casino.ps1                         back to the release before the last update (database kept)
#   .\Rollback-Casino.ps1 -To v1.0.0-abc1234      a specific release folder
#   .\Rollback-Casino.ps1 -RestoreBackup <file> -AcceptLosingNewerActivity
#       also replace the database with a backup. Everything played after that backup is lost, so
#       this needs the explicit switch; the current database is backed up first (manual backup).
# Keeping the database is the default and right for almost every rollback: migrations only add
# tables and columns, so an older release runs on a newer database without losing anyone's chips.

param(
    [string]$Root = (Split-Path -Parent $PSScriptRoot),
    [string]$To,
    [string]$RestoreBackup,
    [switch]$AcceptLosingNewerActivity
)
. (Join-Path $PSScriptRoot 'Casino.Common.ps1')
$paths = Get-CasinoPaths $Root
$db = Assert-CasinoDatabasePath $paths
if (-not $To) {
    $prevFile = Join-Path $paths.State 'previous-release.txt'
    if (-not (Test-Path -LiteralPath $prevFile)) { throw 'No previous release recorded; pass -To <release folder>.' }
    $To = (Get-Content -LiteralPath $prevFile -TotalCount 1).Trim()
}
$target = Join-Path $paths.Releases $To
if (-not (Test-Path -LiteralPath (Join-Path $target 'dist\main.js'))) { throw "Release $To not found in $($paths.Releases)" }
if ($RestoreBackup -and -not $AcceptLosingNewerActivity) { throw 'Restoring a backup discards everything played after it. Add -AcceptLosingNewerActivity to confirm.' }

& (Join-Path $PSScriptRoot 'Stop-Casino.ps1') -Root $paths.Root
if ($LASTEXITCODE -ne 0) { throw 'The casino did not stop; nothing changed.' }
$current = $null
try { $current = Get-CurrentRelease $paths } catch { }

if ($RestoreBackup) {
    $release = [pscustomobject]@{ Name = $To; Dir = $target }
    $check = Invoke-DbTool $paths $release @('check', $RestoreBackup)
    if (-not $check.Json.ok) { throw "The backup does not verify; nothing changed: $($check.Text)" }
    $safety = Invoke-DbTool $paths $release @('backup', $db, $paths.Backups, 'manual')
    if (-not $safety.Json.ok) { throw "Could not back up the current database first; nothing changed: $($safety.Text)" }
    Write-CasinoLog $paths "rollback: current database saved as $($safety.Json.file)"
    Remove-Item -LiteralPath "$db-wal", "$db-shm" -Force -ErrorAction SilentlyContinue
    Copy-Item -LiteralPath $RestoreBackup -Destination $db -Force
    Write-CasinoLog $paths "rollback: database restored from $RestoreBackup"
}

Set-Content -LiteralPath $paths.CurrentFile -Value $To -Encoding ASCII
if ($current) { Set-Content -LiteralPath (Join-Path $paths.State 'previous-release.txt') -Value $current.Name -Encoding ASCII }
Write-CasinoLog $paths "rollback: current release is now $To"
& (Join-Path $PSScriptRoot 'Start-Casino.ps1') -Root $paths.Root
exit $LASTEXITCODE
