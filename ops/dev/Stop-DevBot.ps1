# Stops the DEVELOPMENT casino bot gracefully (the same stop flag as production: "<database>.stop").
#   .\ops\dev\Stop-DevBot.ps1        (from the development worktree)
# Only the process recorded in data\dev-bot-runtime.json, and only if its command line is the
# development bot's. Production and every other process are never touched.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$stateFile = Join-Path $root 'data\dev-bot-runtime.json'
if (-not (Test-Path -LiteralPath $stateFile)) { Write-Host 'The development bot has not been started from this worktree.'; exit 0 }
$state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
$proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($state.pid)" -ErrorAction SilentlyContinue
if (-not $proc -or $proc.CommandLine -notlike '*runtime-dist-dev*') { Write-Host 'The development bot is not running.'; exit 0 }
New-Item -ItemType File -Force -Path "$($state.database).stop" | Out-Null
for ($i = 0; $i -lt 60 -and (Get-Process -Id $state.pid -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }
if (Get-Process -Id $state.pid -ErrorAction SilentlyContinue) { Write-Host "The development bot (PID $($state.pid)) did not stop within 30 s."; exit 1 }
Write-Host "Development bot stopped (PID $($state.pid))."
