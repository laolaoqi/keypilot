# KeyPilot 键鼠代驾 — Copyright (C) 2026 刘立齐. All rights reserved.
# 完整条款见同目录 LICENSE。

# KeyPilot · 以管理员身份拉起 daemon
# 用途：需要操作「以管理员运行」的程序（任务管理器、服务管理器、注册表编辑器等）时执行。
# 谁来跑：agent 用 PowerShell 工具 & 本脚本，或用户双击 desktop\KeyPilot-管理员启动.bat。
# 说明：从 node 进程内调 Start-Process -Verb RunAs 在本机会静默失败（返回成功但进程不出现），
#       所以提权必须从 PowerShell 宿主直接发起，不能塞进 kp.js。

$ErrorActionPreference = "Continue"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = "C:\Program Files\nodejs\node.exe"
if (-not (Test-Path -LiteralPath $node)) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $cmd) { "FAIL 找不到 node.exe"; exit 1 }
    $node = $cmd.Source
}
$daemon = Join-Path $dir "kp-daemon.js"

"[1/3] 停止现有 daemon ..."
try { Invoke-RestMethod "http://127.0.0.1:47821/shutdown" -Method Post -TimeoutSec 5 | Out-Null; "     已发送停止指令" } catch { "     本来就没在跑" }
Start-Sleep -Seconds 2

"[2/3] 以管理员身份启动 ..."
try {
    Start-Process -FilePath $node -ArgumentList $daemon -WorkingDirectory $dir -Verb RunAs -WindowStyle Hidden -ErrorAction Stop
} catch {
    "FAIL 提权被拒绝: " + $_.Exception.Message
    exit 1
}

"[3/3] 等待就绪 ..."
for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 400
    try {
        $h = Invoke-RestMethod "http://127.0.0.1:47821/health" -TimeoutSec 2
        if ($h.ok) {
            "OK pid=$($h.pid) enginePid=$($h.enginePid) elevated=$($h.elevated)"
            if ($h.elevated -ne $true) { "WARN daemon 起来了但不是管理员权限，提权窗口仍操作不了" }
            exit 0
        }
    } catch { }
}
"FAIL 等待超时，daemon 未就绪"
exit 1
