# KeyPilot 键鼠代驾 — Copyright (C) 2026 刘立齐. All rights reserved.
# 完整条款见同目录 LICENSE。

# KeyPilot · 键鼠代驾 — PowerShell 包装（中文/长文本安全）
# 用法:
#   .\kp.ps1 doctor
#   .\kp.ps1 list
#   .\kp.ps1 screenshot D:\tmp\now.png
#   .\kp.ps1 left_click '{"coordinate":{"x":800,"y":450}}'
#   .\kp.ps1 type '{"text":"中文长文本也不会乱码"}'
#   .\kp.ps1 zoom '{"region":{"x":0,"y":0,"width":600,"height":400}}' D:\tmp\zoom.png
# 说明: JSON 参数会先写进 UTF-8 临时文件再传给引擎，绕开 PowerShell/cmd 参数编码丢失。

param(
  [Parameter(Mandatory = $true, Position = 0)][string]$Tool,
  [Parameter(Position = 1)][string]$Json = '{}',
  [Parameter(Position = 2)][string]$OutPath,
  [int]$TimeoutMs = 60000
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}

# 容错: 第二个位置参数若不是 JSON（例如直接写截图路径），则当输出路径处理
$isCommand = @('daemon', 'list', 'doctor', 'stats', 'batch') -contains $Tool.ToLower()
if (-not $isCommand -and $Json -and -not ($Json.TrimStart().StartsWith('{') -or $Json.TrimStart().StartsWith('[') -or $Json -eq '-' -or $Json.StartsWith('@'))) {
  if (-not $OutPath) { $OutPath = $Json }
  $Json = '{}'
}

$node = $null
$cmd = Get-Command node -ErrorAction SilentlyContinue
if ($cmd) { $node = $cmd.Source }
if (-not $node) {
  foreach ($p in @("$env:ProgramFiles\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
    if (Test-Path -LiteralPath $p) { $node = $p; break }
  }
}
if (-not $node) { Write-Output "NODE_NOT_FOUND: 未找到 node.exe，请安装 Node.js 20+"; exit 3 }

$env:KP_TIMEOUT_MS = "$TimeoutMs"
$tmp = Join-Path $env:TEMP ("kp-args-" + [guid]::NewGuid().ToString('N') + ".json")
[System.IO.File]::WriteAllText($tmp, $Json, (New-Object System.Text.UTF8Encoding($false)))

try {
  $kpJs = Join-Path $PSScriptRoot 'kp.js'
  if ($isCommand) {
    # 子命令（daemon/list/doctor/stats/batch 等）直接把关键字传下去，不过临时文件
    $a = @($kpJs, $Tool)
    if ($Json -and $Json -ne '{}') { $a += $Json }
    if ($OutPath) { $a += $OutPath }
  } else {
    $a = @($kpJs, $Tool, "@$tmp")
    if ($OutPath) { $a += $OutPath }
  }
  & $node @a
  exit $LASTEXITCODE
}
finally {
  Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
}
