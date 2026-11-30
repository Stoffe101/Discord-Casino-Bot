# Graceful restart of the production casino.
param([string]$Root = (Split-Path -Parent $PSScriptRoot))
& (Join-Path $PSScriptRoot 'Stop-Casino.ps1') -Root $Root
if ($LASTEXITCODE -ne 0) { Write-Host 'Stop failed; not starting again.'; exit 1 }
& (Join-Path $PSScriptRoot 'Start-Casino.ps1') -Root $Root
exit $LASTEXITCODE
