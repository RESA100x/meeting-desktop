param(
  [string]$AppDir = 'D:\apps\meeting',
  [string]$NodeExe = 'D:\apps\node\node.exe',
  [string]$BackupDir = 'D:\apps\backups',
  [int]$KeepDays = 30
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $NodeExe)) { throw "Node not found: $NodeExe" }
$serverJs = Join-Path $AppDir 'server.js'
if (-not (Test-Path -LiteralPath $serverJs)) { throw "Server not found: $serverJs" }

New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$target = Join-Path $BackupDir "meeting-$stamp.db"

& $NodeExe $serverJs --backup $target
if ($LASTEXITCODE -ne 0) { throw "Backup failed with exit code $LASTEXITCODE" }

Get-ChildItem -LiteralPath $BackupDir -Filter 'meeting-*.db' |
  Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-$KeepDays) } |
  Remove-Item -Force

Write-Output "Backup OK: $target"
