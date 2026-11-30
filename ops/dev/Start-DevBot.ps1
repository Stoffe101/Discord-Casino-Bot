# Starts the DEVELOPMENT casino bot: a separate Discord application (its own token) that runs in the
# owner's personal test server, with its own database, next to production without touching it.
#   .\ops\dev\Start-DevBot.ps1                 (from the development worktree)
#   .\ops\dev\Start-DevBot.ps1 -EnvFile data\dev-bot.env
#
# Refuses to start when anything points at production: the production bot's application (checked
# with Discord itself, not only the env file), the production server, or the production folder.
# The bot runs hidden (no window) from a frozen copy of the current build (data\runtime-dist-dev), so
# rebuilding dist\ never changes the running bot. Stop it with .\ops\dev\Stop-DevBot.ps1.

param(
    [string]$EnvFile = 'data\dev-bot.env',
    [string]$Production = (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) '..\Discord-Casino-Bot-stable')
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root

function Read-EnvFile([string]$Path) {
    $values = @{}
    foreach ($line in Get-Content -LiteralPath $Path) {
        if ($line -match '^\s*#' -or $line -notmatch '=') { continue }
        $key, $value = $line -split '=', 2
        $values[$key.Trim()] = $value.Trim()
    }
    return $values
}

if (-not (Test-Path -LiteralPath $EnvFile)) { throw "Missing $EnvFile. Copy ops\dev\dev-bot.env.example to $EnvFile and fill it in." }
$dev = Read-EnvFile $EnvFile
foreach ($key in 'DISCORD_TOKEN', 'DISCORD_CLIENT_ID', 'CASINO_TEST_GUILD_ID', 'CASINO_TEST_CHANNEL_ID', 'DATABASE_PATH') {
    if (-not $dev[$key] -or $dev[$key] -like '<*') { throw "$EnvFile does not set $key" }
}
if ($dev['CASINO_TEST_MODE'] -ne 'true') { throw "$EnvFile must set CASINO_TEST_MODE=true (the development bot stays inside its test channel)" }
if ($dev['CASINO_CHANNEL_GUARD'] -eq 'true') { throw "$EnvFile must not use the production guard settings (CASINO_CHANNEL_GUARD)" }

# Never production: compare with the production installation's settings.
$prodConfig = Join-Path $Production 'config\casino.env'
if (Test-Path -LiteralPath $prodConfig) {
    $prod = Read-EnvFile $prodConfig
    if ($dev['DISCORD_CLIENT_ID'] -eq $prod['DISCORD_CLIENT_ID']) { throw 'DISCORD_CLIENT_ID is the PRODUCTION bot. The development bot needs its own Discord application.' }
    if ($dev['DISCORD_TOKEN'] -eq $prod['DISCORD_TOKEN']) { throw 'DISCORD_TOKEN is the PRODUCTION bot token. The development bot needs its own Discord application.' }
    if ($dev['CASINO_TEST_GUILD_ID'] -eq $prod['CASINO_GUILD_ID']) { throw 'CASINO_TEST_GUILD_ID is the production (friends'') server. Use the personal test server.' }
}
$dbFull = [System.IO.Path]::GetFullPath((Join-Path $root $dev['DATABASE_PATH']))
$prodFull = [System.IO.Path]::GetFullPath($Production)
if ($dbFull.StartsWith($prodFull, [StringComparison]::OrdinalIgnoreCase)) { throw "DATABASE_PATH points into the production installation ($dbFull)" }

# Ask Discord which application this token belongs to (the env file could be mislabelled).
$me = Invoke-RestMethod -Uri 'https://discord.com/api/v10/users/@me' -Headers @{ Authorization = "Bot $($dev['DISCORD_TOKEN'])" }
if ($me.id -ne $dev['DISCORD_CLIENT_ID']) { throw "The token belongs to bot $($me.id), not DISCORD_CLIENT_ID $($dev['DISCORD_CLIENT_ID'])" }
if ((Test-Path -LiteralPath $prodConfig) -and $me.id -eq $prod['DISCORD_CLIENT_ID']) { throw 'The token belongs to the PRODUCTION bot.' }

# One development bot at a time.
$stateFile = Join-Path $root 'data\dev-bot-runtime.json'
if (Test-Path -LiteralPath $stateFile) {
    $state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    $running = Get-CimInstance Win32_Process -Filter "ProcessId=$($state.pid)" -ErrorAction SilentlyContinue
    if ($running -and $running.CommandLine -like '*runtime-dist-dev*') { throw "The development bot is already running (PID $($state.pid))." }
}

if (-not (Test-Path -LiteralPath 'dist\main.js')) { throw 'No build: run npm run build first.' }
$frozen = Join-Path $root 'data\runtime-dist-dev'
if (Test-Path -LiteralPath $frozen) { Remove-Item -LiteralPath $frozen -Recurse -Force }
Copy-Item -LiteralPath (Join-Path $root 'dist') -Destination $frozen -Recurse
$commit = (git -C $root rev-parse --short HEAD).Trim()

New-Item -ItemType Directory -Force -Path (Join-Path $root 'logs') | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$out = Join-Path $root "logs\dev-bot-$stamp.out.log"
$err = Join-Path $root "logs\dev-bot-$stamp.err.log"
Remove-Item -LiteralPath "$dbFull.stop" -Force -ErrorAction SilentlyContinue
$p = Start-Process -FilePath 'node' -WorkingDirectory $root -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput $out -RedirectStandardError $err `
    -ArgumentList @("--env-file=$EnvFile", '--enable-source-maps', 'data/runtime-dist-dev/main.js')
[ordered]@{ started = (Get-Date).ToString('o'); pid = $p.Id; commit = $commit; bot = $me.username; botId = $me.id; database = $dbFull; stdout = $out; stderr = $err } |
    ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding UTF8
Write-Host "Development bot $($me.username) started (PID $($p.Id), build $commit, database $dbFull)."
