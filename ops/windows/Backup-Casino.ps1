# Takes a verified backup of the production database now (safe while the casino runs: SQLite's
# online backup API, WAL included), then applies the retention policy.
#   .\Backup-Casino.ps1 [-Kind manual|pre-upgrade]
# Automatic backups run inside the bot every BACKUP_INTERVAL_HOURS (see config\casino.env).

param([string]$Root = (Split-Path -Parent $PSScriptRoot), [ValidateSet('manual', 'pre-upgrade')][string]$Kind = 'manual')
. (Join-Path $PSScriptRoot 'Casino.Common.ps1')
$paths = Get-CasinoPaths $Root
$db = Assert-CasinoDatabasePath $paths
if (-not (Test-Path -LiteralPath $db)) { throw "No database at $db" }
$release = Get-CurrentRelease $paths
if (-not $release) { throw 'No current release (the backup tool ships with each release).' }

$r = Invoke-DbTool $paths $release @('backup', $db, $paths.Backups, $Kind)
if ($r.ExitCode -ne 0 -or -not $r.Json.ok) { Write-CasinoLog $paths "backup: FAILED: $($r.Text)"; exit 1 }
$c = $r.Json.check
Write-CasinoLog $paths ("backup: verified {0} ({1} KB): {2} players, {3} chips + {4} reserved, {5} ledger rows, integrity {6}" -f `
    (Split-Path -Leaf $r.Json.file), [int]($r.Json.bytes / 1KB), $c.players, $c.balance, $c.reserved, $c.ledgerRows, $c.integrity)
$p = Invoke-DbTool $paths $release @('prune', $paths.Backups)
if ($p.Json.removed.Count) { Write-CasinoLog $paths "backup: retention removed $($p.Json.removed.Count) old backup(s)" }
Write-Output $r.Json.file
