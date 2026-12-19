# KeyPilot 键鼠代驾 — Copyright (C) 2026 刘立齐. All rights reserved.
# 完整条款见同目录 LICENSE。

# KeyPilot · 安装开机自启（计划任务，管理员权限，登录即起）
# 由 agent 用 PowerShell 提权执行一次即可：
#   Start-Process powershell -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File <本文件>" -Verb RunAs -Wait
# 结果写入同目录 _autostart.log

$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $dir "_autostart.log"
$cmd = Join-Path $dir "autostart-daemon.cmd"
$lines = @()

try {
    if (-not (Test-Path -LiteralPath $cmd)) { throw "找不到 autostart-daemon.cmd" }
    $me = [Security.Principal.WindowsIdentity]::GetCurrent()
    $user = $me.Name          # 形如 LLQ001\Administrator
    $lines += "identity = $user"
    $lines += "elevated = " + (New-Object Security.Principal.WindowsPrincipal($me)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

    $act = New-ScheduledTaskAction -Execute "C:\Windows\System32\cmd.exe" -Argument "/c `"$cmd`"" -WorkingDirectory $dir
    $trg = New-ScheduledTaskTrigger -AtLogOn -User $user
    $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    $prn = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest

    Register-ScheduledTask -TaskName "KeyPilotDaemon" -Action $act -Trigger $trg `
        -Settings $set -Principal $prn -Force | Out-Null

    $t = Get-ScheduledTask -TaskName "KeyPilotDaemon"
    $lines += "OK task=$($t.TaskName) state=$($t.State) runLevel=$($t.Principal.RunLevel) userId=$($t.Principal.UserId) logon=$($t.Principal.LogonType)"
    $lines += "trigger = AtLogOn($user)"
    $lines += "action  = cmd /c `"$cmd`""
} catch {
    $lines += "FAIL " + $_.Exception.Message
}

$lines | Set-Content -LiteralPath $log -Encoding UTF8
$lines | Write-Output
