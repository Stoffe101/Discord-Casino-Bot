# Shared helpers for the Emerald Room production scripts (Windows PowerShell 5.1 compatible).
# Dot-source it:  . "$PSScriptRoot\Casino.Common.ps1"
#
# Production layout (the folder above scripts\):
#   config\casino.env        production settings incl. the bot token (never printed, never committed)
#   releases\<name>\         frozen releases: dist\, assets\, node_modules\ (production only), RELEASE.json
#   current.txt              the active release folder name
#   data\casino.db           the production database (DATABASE_PATH must point here)
#   backups\  logs\  state\  automatic/manual backups, logs, supervisor state and the stop flag
#
# A casino process is identified ONLY by its command line containing this installation's exact
# config file (--env-file=<root>\config\casino.env). Nothing else is ever stopped: not other node
# processes, not the music bot, not a development casino.

$ErrorActionPreference = 'Stop'

function Get-CasinoPaths([string]$Root) {
    if (-not $Root) { $Root = Split-Path -Parent $PSScriptRoot }
    $Root = (Resolve-Path -LiteralPath $Root).Path
    # The config path is matched verbatim on process command lines: keep it free of spaces.
    if ($Root.Contains(' ')) { throw "The installation path must not contain spaces: $Root" }
    return [ordered]@{
        Root        = $Root
        Config      = Join-Path $Root 'config\casino.env'
        Releases    = Join-Path $Root 'releases'
        CurrentFile = Join-Path $Root 'current.txt'
        Data        = Join-Path $Root 'data'
        Database    = Join-Path $Root 'data\casino.db'
        Backups     = Join-Path $Root 'backups'
        Logs        = Join-Path $Root 'logs'
        State       = Join-Path $Root 'state'
        StopFlag    = Join-Path $Root 'state\stop-requested'
        StateFile   = Join-Path $Root 'state\casino.json'
        Scripts     = Join-Path $Root 'scripts'
        TaskName    = $(if ($env:CASINO_TASK_NAME) { $env:CASINO_TASK_NAME } else { 'EmeraldRoomCasino-Stable' }) # override only for sandbox tests
    }
}

# Reads KEY=VALUE pairs from the config file. Secret keys are never returned.
function Read-CasinoConfig($Paths) {
    if (-not (Test-Path -LiteralPath $Paths.Config)) { throw "Missing $($Paths.Config)" }
    $values = @{}
    foreach ($line in Get-Content -LiteralPath $Paths.Config) {
        if ($line -match '^\s*#' -or $line -notmatch '=') { continue }
        $key, $value = $line -split '=', 2
        $key = $key.Trim()
        if ($key -match 'TOKEN|SECRET|PASSWORD') { continue }
        $values[$key] = $value.Trim().Trim('"')
    }
    return $values
}

# The configured database must be this installation's data\casino.db.
function Assert-CasinoDatabasePath($Paths) {
    $config = Read-CasinoConfig $Paths
    $db = $config['DATABASE_PATH']
    if (-not $db) { throw 'DATABASE_PATH is not set in config\casino.env' }
    $full = [System.IO.Path]::GetFullPath($db)
    if ($full -ne [System.IO.Path]::GetFullPath($Paths.Database)) {
        throw "DATABASE_PATH ($full) is not this installation's database ($($Paths.Database)). Refusing to continue."
    }
    return $full
}

function Get-CurrentRelease($Paths) {
    if (-not (Test-Path -LiteralPath $Paths.CurrentFile)) { return $null }
    $name = (Get-Content -LiteralPath $Paths.CurrentFile -TotalCount 1).Trim()
    if (-not $name) { return $null }
    $dir = Join-Path $Paths.Releases $name
    $manifest = Join-Path $dir 'RELEASE.json'
    if (-not (Test-Path -LiteralPath (Join-Path $dir 'dist\main.js'))) { throw "Release $name has no dist\main.js" }
    $info = $null
    if (Test-Path -LiteralPath $manifest) { $info = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json }
    return [pscustomobject]@{ Name = $name; Dir = $dir; Main = (Join-Path $dir 'dist\main.js'); Manifest = $info }
}

# node.exe processes started with THIS installation's config file.
function Get-CasinoProcess($Paths) {
    $marker = "--env-file=$($Paths.Config)"
    # The leading comma keeps a one-item array an array (PowerShell would unroll it to the bare object).
    return ,@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
        $_.CommandLine -and $_.CommandLine.IndexOf($marker, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
    })
}

# The supervisor (powershell.exe running this installation's run-casino.ps1).
function Get-SupervisorProcess($Paths) {
    $script = Join-Path $Paths.Scripts 'run-casino.ps1'
    # The leading comma keeps a one-item array an array (PowerShell would unroll it to the bare object).
    return ,@(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object {
        $_.CommandLine -and $_.CommandLine.IndexOf($script, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
    })
}

function Write-CasinoLog($Paths, [string]$Message) {
    New-Item -ItemType Directory -Force -Path $Paths.Logs | Out-Null
    $line = "[$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))] $Message"
    Add-Content -LiteralPath (Join-Path $Paths.Logs 'supervisor.log') -Value $line
    Write-Host $line
}

# Runs a native tool (git, npm, node). Windows PowerShell treats anything such a tool writes to
# stderr (progress, warnings) as an error when ErrorActionPreference is Stop, so the tool is run with
# Continue and judged by its exit code alone. Returns the output lines; $LASTEXITCODE is kept.
function Invoke-Native([scriptblock]$Block) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { return @(& $Block 2>&1 | ForEach-Object { "$_" }) } finally { $ErrorActionPreference = $previous }
}

function Invoke-DbTool($Paths, $Release, [string[]]$ToolArgs) {
    $tool = Join-Path $Release.Dir 'dist\scripts\db-tool.js'
    $output = Invoke-Native { node --no-warnings $tool @ToolArgs }
    $code = $LASTEXITCODE
    $text = ($output | Out-String).Trim()
    $parsed = $null
    try { $parsed = $text | ConvertFrom-Json } catch { }
    return [pscustomobject]@{ ExitCode = $code; Json = $parsed; Text = $text }
}

# Newest JSON log lines from the app's own log files (logs\casino-YYYY-MM-DD.log).
function Get-CasinoLogEntries($Paths, [datetime]$Since) {
    $files = Get-ChildItem -LiteralPath $Paths.Logs -Filter 'casino-*.log' -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 2
    $entries = @()
    foreach ($f in $files) {
        foreach ($line in Get-Content -LiteralPath $f.FullName) {
            try { $e = $line | ConvertFrom-Json } catch { continue }
            if (([datetime]$e.time).ToUniversalTime() -ge $Since.ToUniversalTime()) { $entries += $e }
        }
    }
    return $entries
}
