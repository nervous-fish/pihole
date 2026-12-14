# One-time laptop setup for pa. Run in an ELEVATED PowerShell on the Windows laptop.
#   - WSL mirrored networking (WSL shares the laptop's LAN IP)
#   - firewall rule for sshd inside WSL on port 2222 (LAN only)
$ErrorActionPreference = "Stop"

$cfg = "$env:USERPROFILE\.wslconfig"
$content = if (Test-Path $cfg) { Get-Content $cfg -Raw } else { "" }
if ($content -notmatch "networkingMode\s*=\s*mirrored") {
    if ($content -notmatch "\[wsl2\]") { $content += "`r`n[wsl2]`r`n" }
    $content = $content -replace "\[wsl2\]", "[wsl2]`r`nnetworkingMode=mirrored"
    Set-Content -Path $cfg -Value $content.Trim() -Encoding ascii
    Write-Host "Enabled mirrored networking in $cfg"
}

# Hyper-V firewall (applies to WSL in mirrored mode) + Windows firewall
try {
    Set-NetFirewallHyperVVMSetting -Name '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -DefaultInboundAction Allow
} catch { Write-Host "Hyper-V firewall setting skipped: $_" }
if (-not (Get-NetFirewallRule -DisplayName "WSL sshd (pa)" -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName "WSL sshd (pa)" -Direction Inbound -Protocol TCP -LocalPort 2222 `
        -RemoteAddress LocalSubnet -Action Allow -Profile Any | Out-Null
    Write-Host "Added firewall rule for TCP 2222 (local subnet only)"
}

# Keep WSL alive so sshd + agents survive with no Windows terminal open
$task = "WSL keepalive (pa)"
if (-not (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue)) {
    $action = New-ScheduledTaskAction -Execute "wsl.exe" -Argument "--exec sleep infinity"
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings | Out-Null
    Write-Host "Registered scheduled task '$task' (starts WSL at logon)"
}

wsl --shutdown
Write-Host "Done. Now open WSL and run the wsl-setup.sh part."
