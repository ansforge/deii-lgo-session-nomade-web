# Démarre le POC LPS web en local (http://localhost:3000).
# Le proxy EDC PSC doit tourner sur http://localhost:8080 (start-proxy.ps1).
Set-Location $PSScriptRoot
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# Node.js portable installé dans le profil, si le PATH de cette console n'est pas à jour
$nodeDir = Join-Path $env:LOCALAPPDATA 'Programs\node-v26.13.1-win-x64'
if (-not (Get-Command node -ErrorAction SilentlyContinue) -and (Test-Path $nodeDir)) { $env:Path += ";$nodeDir" }

if (-not (Test-Path 'config\config.yml')) {
  Write-Host "config\config.yml absent : copier config\config.example.yml et l'adapter." -ForegroundColor Red
  exit 1
}
if (-not (Test-Path 'node_modules')) { npm install --no-fund --no-audit }
node src/server.js
