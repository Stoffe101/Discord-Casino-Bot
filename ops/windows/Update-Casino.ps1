# Builds a frozen release from one git commit and deploys it to this installation.
#
#   .\Update-Casino.ps1 -Repo <path to the casino git repo> -Commit <sha or tag>              build + deploy
#   .\Update-Casino.ps1 -Repo <repo> -Commit <sha> -BuildOnly                                build the release only
#   .\Update-Casino.ps1 -Repo <repo> -Commit <sha> -NoStart -InitialDatabase <db>            first install
#   .\Update-Casino.ps1 -Release v1.0.0-abc1234                                              deploy a built release
#
# Deploy steps: rehearse the migrations on a copy of the production database (the original is only
# read) -> verified pre-upgrade backup -> graceful stop -> switch current.txt -> start -> health check
# (online, no errors for 60 s, ledger consistent). A failed health check switches back to the
# previous release automatically. The database is kept: migrations only add tables and columns,
# so the previous release runs on it, and nobody's play since the upgrade is lost. Restoring the
# pre-upgrade backup instead is a separate, explicit step (Rollback-Casino.ps1 -RestoreBackup).

param(
    [string]$Repo,
    [string]$Commit,
    # Deploy a release folder that is already built (releases\<name>) instead of building one.
    [string]$Release,
    [string]$Root = (Split-Path -Parent $PSScriptRoot),
    [switch]$BuildOnly,
    [switch]$NoStart,
    [switch]$RunTests,
    [string]$InitialDatabase
)
. (Join-Path $PSScriptRoot 'Casino.Common.ps1')
$paths = Get-CasinoPaths $Root
New-Item -ItemType Directory -Force -Path $paths.Releases, $paths.Backups, $paths.Logs, $paths.State, $paths.Data | Out-Null

function Invoke-Checked([string]$What, [scriptblock]$Block) {
    $lines = Invoke-Native $Block
    if ($LASTEXITCODE -ne 0) {
        $lines | Select-Object -Last 20 | ForEach-Object { Write-Host "  $_" }
        throw "$What failed (exit $LASTEXITCODE)"
    }
}

# ---------------------------------------------------------------- build
if ($Release) {
    $name = $Release
    $dir = Join-Path $paths.Releases $name
    if (-not (Test-Path -LiteralPath (Join-Path $dir 'dist\main.js'))) { throw "Release $name is not built in $($paths.Releases)" }
} else {
if (-not $Repo -or -not $Commit) { throw 'Pass -Repo and -Commit (build a release), or -Release (deploy a built one).' }
$sha = ((Invoke-Native { git -C $Repo rev-parse --verify "$Commit^{commit}" }) | Select-Object -Last 1).Trim()
if ($LASTEXITCODE -ne 0 -or -not $sha) { throw "Unknown commit $Commit in $Repo" }
$short = $sha.Substring(0, 7)
$pkgJson = (Invoke-Native { git -C $Repo show "${sha}:package.json" }) -join "`n" | ConvertFrom-Json
$name = "v$($pkgJson.version)-$short"
$dir = Join-Path $paths.Releases $name
$existing = Join-Path $dir 'RELEASE.json'
if ((Test-Path -LiteralPath $existing) -and ((Get-Content -LiteralPath $existing -Raw | ConvertFrom-Json).commit -eq $sha)) {
    Write-CasinoLog $paths "update: release $name already built"
} else {
    $build = Join-Path $paths.Root "build\$short"
    if (Test-Path -LiteralPath $build) { [void](Invoke-Native { git -C $Repo worktree remove --force $build }); Remove-Item -LiteralPath $build -Recurse -Force -ErrorAction SilentlyContinue }
    Write-CasinoLog $paths "update: building $name from $Repo"
    try {
        Invoke-Checked 'git worktree add' { git -C $Repo worktree add --detach $build $sha }
        Push-Location $build
        try {
            Invoke-Checked 'npm ci' { npm ci --no-audit --no-fund }
            Invoke-Checked 'typecheck' { npm run typecheck }
            if ($RunTests) { Invoke-Checked 'tests' { npm test } }
            Invoke-Checked 'build' { npm run build }
        } finally { Pop-Location }
        if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
        foreach ($item in 'dist', 'assets', 'ops', 'package.json', 'package-lock.json') {
            Copy-Item -LiteralPath (Join-Path $build $item) -Destination $dir -Recurse -Force
        }
        Push-Location $dir
        try { Invoke-Checked 'npm ci --omit=dev' { npm ci --omit=dev --no-audit --no-fund } } finally { Pop-Location }
        [ordered]@{ version = $pkgJson.version; commit = $sha; builtAt = (Get-Date).ToString('o'); node = ((Invoke-Native { node -v }) -join ''); source = $Repo } |
            ConvertTo-Json | Set-Content -LiteralPath $existing -Encoding UTF8
        Write-CasinoLog $paths "update: built $name"
    } finally {
        [void](Invoke-Native { git -C $Repo worktree remove --force $build })
        Remove-Item -LiteralPath $build -Recurse -Force -ErrorAction SilentlyContinue
    }
}
}
if ($BuildOnly) { Write-Output $name; exit 0 }

$target = [pscustomobject]@{ Name = $name; Dir = $dir } # not $release: -Release is a [string] parameter
$db = Assert-CasinoDatabasePath $paths

# ---------------------------------------------------------------- first install: the database
if ($InitialDatabase) {
    if (Test-Path -LiteralPath $db) { throw "A production database already exists at $db; refusing to replace it." }
    Write-CasinoLog $paths "update: initial database from $InitialDatabase (online backup; the source is only read)"
    $r = Invoke-DbTool $paths $target @('backup', $InitialDatabase, $paths.Backups, 'pre-upgrade')
    if (-not $r.Json.ok) { throw "Could not copy the initial database: $($r.Text)" }
    Copy-Item -LiteralPath $r.Json.file -Destination $db
}

# ---------------------------------------------------------------- deploy
$previous = $null
try { $previous = Get-CurrentRelease $paths } catch { }
if (Test-Path -LiteralPath $db) {
    $scratch = Join-Path $paths.Root 'scratch'
    $rehearsal = Invoke-DbTool $paths $target @('rehearse', $db, $scratch)
    if (-not $rehearsal.Json.ok) { throw "Migration rehearsal failed; nothing changed: $($rehearsal.Text)" }
    Write-CasinoLog $paths ("update: rehearsal ok: schema {0} -> {1}, {2} players, ledger consistent" -f $rehearsal.Json.schemaBefore, $rehearsal.Json.schemaAfter, $rehearsal.Json.after.players)
    $inspect = Invoke-DbTool $paths $target @('inspect', $db)
    $inPlay = @($inspect.Json.openTables | Where-Object { $_.inPlay })
    if ($inPlay.Count) { Write-CasinoLog $paths "update: note: $($inPlay.Count) table(s) mid-round; they are restored after the restart" }
    $backup = Invoke-DbTool $paths $target @('backup', $db, $paths.Backups, 'pre-upgrade')
    if (-not $backup.Json.ok) { throw "Pre-upgrade backup failed; nothing changed: $($backup.Text)" }
    Write-CasinoLog $paths "update: pre-upgrade backup $($backup.Json.file)"
    Set-Content -LiteralPath (Join-Path $paths.State 'last-pre-upgrade-backup.txt') -Value $backup.Json.file -Encoding ASCII
}

$wasRunning = (Get-CasinoProcess $paths).Count -gt 0
if ($wasRunning) {
    & (Join-Path $PSScriptRoot 'Stop-Casino.ps1') -Root $paths.Root
    if ($LASTEXITCODE -ne 0) { throw 'The running casino did not stop; release not switched.' }
}
if ($previous) { Set-Content -LiteralPath (Join-Path $paths.State 'previous-release.txt') -Value $previous.Name -Encoding ASCII }
Set-Content -LiteralPath $paths.CurrentFile -Value $name -Encoding ASCII
Copy-Item -Path (Join-Path $dir 'ops\windows\*.ps1') -Destination $paths.Scripts -Force
Write-CasinoLog $paths "update: current release is now $name (previous: $(if ($previous) { $previous.Name } else { 'none' }))"
if ($NoStart) { exit 0 }

$since = Get-Date
& (Join-Path $paths.Scripts 'Start-Casino.ps1') -Root $paths.Root
$healthy = $LASTEXITCODE -eq 0
if ($healthy) {
    Start-Sleep -Seconds 60
    $errors = @(Get-CasinoLogEntries $paths $since | Where-Object { $_.level -eq 'error' })
    $check = Invoke-DbTool $paths $target @('inspect', $db)
    $healthy = (Get-CasinoProcess $paths).Count -eq 1 -and $errors.Count -eq 0 -and $check.Json.mismatched -eq 0
    if (-not $healthy) { Write-CasinoLog $paths "update: health check failed ($($errors.Count) error(s): $(($errors | Select-Object -First 3 | ForEach-Object { $_.msg }) -join '; '))" }
}
if ($healthy) { Write-CasinoLog $paths "update: $name is live and healthy"; exit 0 }

if ($previous) {
    Write-CasinoLog $paths "update: rolling back to $($previous.Name) (database kept)"
    & (Join-Path $paths.Scripts 'Rollback-Casino.ps1') -Root $paths.Root -To $previous.Name
}
exit 1
