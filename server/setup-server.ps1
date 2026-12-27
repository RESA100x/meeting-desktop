<#
  One-shot setup for the Meeting Maker sync server on Windows Server.
  Run in an elevated PowerShell (Administrator):

    cd D:\apps\meeting
    powershell -ExecutionPolicy Bypass -File .\setup-server.ps1

  It configures:
    - Windows Firewall inbound rule for the port
    - Scheduled task "MeetingMakerServer" (starts run-server.cmd at boot, as SYSTEM;
      run-server.cmd keeps the server alive and restarts it after crashes or self-updates)
    - Scheduled task "MeetingMakerBackup" (daily VACUUM INTO backup, keeps 30 days)
    - Starts the server task immediately
#>
param(
  [string]$AppDir = 'D:\apps\meeting',
  [string]$NodeExe = 'D:\apps\node\node.exe',
  [int]$Port = 8787,
  [string]$BackupDir = 'D:\apps\backups',
  [string]$BackupTime = '02:00',
  [int]$KeepDays = 30,
  # فقط همین بازهٔ آدرس‌ها اجازهٔ اتصال دارند (پیش‌فرض: شبکهٔ محلی/VPN).
  [string]$RemoteAddress = 'LocalSubnet',
  # اگر می‌خواهید از هر آدرسی (اینترنت/VPN دلخواه) در دسترس باشد، این سوئیچ را بزنید.
  [switch]$AllowAnyRemote,
  [switch]$NoStart
)

$ErrorActionPreference = 'Stop'

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $p = New-Object Security.Principal.WindowsPrincipal($id)
  return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-Admin)) {
  throw 'Run this script in an elevated PowerShell (Run as Administrator).'
}

if (-not (Test-Path -LiteralPath $NodeExe)) { throw "Node not found: $NodeExe" }
$serverJs = Join-Path $AppDir 'server.js'
if (-not (Test-Path -LiteralPath $serverJs)) { throw "Server not found: $serverJs" }
$backupScript = Join-Path $AppDir 'backup-data.ps1'
if (-not (Test-Path -LiteralPath $backupScript)) { throw "Backup script not found: $backupScript" }
$runnerScript = Join-Path $AppDir 'run-server.cmd'
if (-not (Test-Path -LiteralPath $runnerScript)) { throw "Runner not found: $runnerScript" }

Set-Content -LiteralPath (Join-Path $AppDir 'node-path.txt') -Value $NodeExe -Encoding ASCII

Write-Host "[1/5] Firewall rule for TCP $Port ..."
$ruleName = "MeetingMaker $Port"
if ($AllowAnyRemote) { $RemoteAddress = 'Any' }
$existingRule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if (-not $existingRule) {
  New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $Port `
    -Action Allow -Profile Any -RemoteAddress $RemoteAddress | Out-Null
  Write-Host "      created (remote: $RemoteAddress)."
} else {
  Set-NetFirewallRule -DisplayName $ruleName -RemoteAddress $RemoteAddress -Action Allow | Out-Null
  Write-Host "      already exists — remote addr set to $RemoteAddress."
}
if ($RemoteAddress -ne 'Any') {
  Write-Host "      note: only $RemoteAddress can reach this port. Add your VPN subnet if it is not LocalSubnet."
}

Write-Host "[2/5] Scheduled task: server at startup ..."
$serverTaskName = 'MeetingMakerServer'
$existingTask = Get-ScheduledTask -TaskName $serverTaskName -ErrorAction SilentlyContinue
if ($existingTask -and $existingTask.State -eq 'Running') {
  Write-Host '      stopping previous server task ...'
  Stop-ScheduledTask -TaskName $serverTaskName -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
}
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine -like "*$NodeExe*server.js*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
$cmdExe = Join-Path $env:SystemRoot 'System32\cmd.exe'
$action = New-ScheduledTaskAction -Execute $cmdExe -Argument ('/c "' + $runnerScript + '"') -WorkingDirectory $AppDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $serverTaskName -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings -Description 'Meeting Maker sync server' -Force | Out-Null
Write-Host "      registered."

Write-Host "[3/5] Scheduled task: daily backup at $BackupTime ..."
$backupTaskName = 'MeetingMakerBackup'
$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$backupArgs = "-NoProfile -ExecutionPolicy Bypass -File `"$backupScript`" -AppDir `"$AppDir`" -NodeExe `"$NodeExe`" -BackupDir `"$BackupDir`" -KeepDays $KeepDays"
$bAction = New-ScheduledTaskAction -Execute $psExe -Argument $backupArgs -WorkingDirectory $AppDir
$bTrigger = New-ScheduledTaskTrigger -Daily -At $BackupTime
$bPrincipal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$bSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName $backupTaskName -Action $bAction -Trigger $bTrigger `
  -Principal $bPrincipal -Settings $bSettings -Description 'Meeting Maker daily database backup' -Force | Out-Null
Write-Host "      registered."

Write-Host "[4/5] Starting server task ..."
if (-not $NoStart) {
  Start-ScheduledTask -TaskName $serverTaskName
  Start-Sleep -Seconds 2
  $state = (Get-ScheduledTask -TaskName $serverTaskName).State
  Write-Host "      task state: $state"
}

Write-Host "[5/5] Health check ..."
try {
  # سرور با گواهی self-signed اجرا می‌شود؛ برای بررسی محلی اعتبار گواهی را نادیده می‌گیریم.
  [System.Net.ServicePointManager]::ServerCertificateValidationCallback = { $true }
  $health = Invoke-RestMethod -Uri "https://127.0.0.1:$Port/api/health" -TimeoutSec 5
  Write-Host "      OK: $($health.name) v$($health.version) (TLS: $($health.tls))"
  if ($health.fingerprint) { Write-Host "      TLS fingerprint (SHA-256): $($health.fingerprint)" }
} catch {
  try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 5
    Write-Host "      OK (without TLS): $($health.name) v$($health.version)"
    Write-Host '      warning: TLS is not serving; enable tls in config for outside-network access.'
  } catch {
    Write-Host "      server not responding yet. Check: Get-ScheduledTaskInfo -TaskName $serverTaskName"
  }
}

Write-Host ''
Write-Host 'Done.'
Write-Host "  Dashboard: https://<server-ip>:$Port/admin"
Write-Host "  Server log: $AppDir\logs\server.log"
Write-Host "  Backups:    $BackupDir"
