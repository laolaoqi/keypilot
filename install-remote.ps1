# KeyPilot remote-node installer (Windows). Pure ASCII on purpose: PS 5.1 encoding safe.
# Usage (in the folder that contains this script + kp*.js + engine\):
#   powershell -ExecutionPolicy Bypass -File .\install-remote.ps1 -Token "YOUR_LONG_RANDOM_TOKEN"
# Optional: -Port 47821  -InstallDir C:\keypilot  -NoTask

param(
  [Parameter(Mandatory=$true)][string]$Token,
  [int]$Port = 47821,
  [string]$InstallDir = "C:\keypilot",
  [string]$StartupDir = "",
  [switch]$NoTask
)

$ErrorActionPreference = "Stop"
function Say($m) { Write-Host $m }
function Die($m) { Write-Host "FAILED: $m" -ForegroundColor Red; exit 1 }

$src = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $StartupDir) { $StartupDir = [Environment]::GetFolderPath("Startup") }
Say "== KeyPilot remote node installer =="
Say "source : $src"
Say "target : $InstallDir"

foreach ($f in @("kp.js","kp-daemon.js","kp-mcp-shim.js","kp.ps1","kp.cmd")) {
  if (-not (Test-Path (Join-Path $src $f))) { Die "missing $f next to the installer" }
}
if (-not (Test-Path (Join-Path $src "engine\dist\index.js"))) { Die "missing engine\dist\index.js" }

# ---- node ----
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  foreach ($c in @("$env:ProgramFiles\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
    if (Test-Path $c) { $node = $c; break }
  }
}
if (-not $node) { Die "node.exe not found. Install Node.js LTS (winget install OpenJS.NodeJS.LTS) then re-run." }
$ver = & $node --version
Say "node   : $node ($ver)"

# ---- token sanity ----
if ($Token.Length -lt 16) { Die "Token too short. Use at least 16 chars, e.g. run: -join ((48..57)+(97..122) | Get-Random -Count 32 | % {[char]$_})" }
if ($Token -eq "CHANGE_ME") { Die "Token still the placeholder." }

# ---- copy ----
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Copy-Item (Join-Path $src "kp.js")        $InstallDir -Force
Copy-Item (Join-Path $src "kp-daemon.js") $InstallDir -Force
Copy-Item (Join-Path $src "kp-mcp-shim.js") $InstallDir -Force
Copy-Item (Join-Path $src "kp.ps1")       $InstallDir -Force
Copy-Item (Join-Path $src "kp.cmd")       $InstallDir -Force
if (Test-Path (Join-Path $src "SKILL.md")) { Copy-Item (Join-Path $src "SKILL.md") $InstallDir -Force }
if (-not (Test-Path (Join-Path $InstallDir "engine\dist\index.js"))) {
  Copy-Item (Join-Path $src "engine") (Join-Path $InstallDir "engine") -Recurse -Force
}
Say "files  : copied"

# ---- env wrapper (holds the token; no admin needed) ----
$envFile = Join-Path $InstallDir "kp-env.cmd"
@"
@echo off
set KP_BIND=0.0.0.0
set KP_PORT=$Port
set KP_TOKEN=$Token
"@ | Set-Content -Path $envFile -Encoding ASCII
Say "env    : $envFile"

# ---- optional firewall ----
$fw = Join-Path $InstallDir "open-firewall.cmd"
@"
@echo off
netsh advfirewall firewall add rule name="KeyPilot $Port" dir=in action=allow protocol=TCP localport=$Port
"@ | Set-Content -Path $fw -Encoding ASCII
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($isAdmin) {
  & cmd /c "`"$fw`"" | Out-Null
  Say "fw     : inbound TCP $Port opened"
} else {
  Say "fw     : NOT opened (not elevated). If the host cannot connect, run as admin: $fw"
}

# ---- single start script (task and manual start both call this) ----
$startCmd = Join-Path $InstallDir "start-daemon.cmd"
@"
@echo off
call "%~dp0kp-env.cmd"
"$node" "%~dp0kp-daemon.js" >> "%~dp0daemon.log" 2>&1
"@ | Set-Content -Path $startCmd -Encoding ASCII
Say "start  : $startCmd"

# ---- stop any old instance ----
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like "*kp-daemon.js*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 500

# ---- logon task (restart after reboot) ----
if (-not $NoTask) {
  $taskOk = $false
  schtasks /Create /TN "KeyPilotDaemon" /TR "`"$startCmd`"" /SC ONLOGON /RL LIMITED /F 2>$null | Out-Null
  if ($LASTEXITCODE -eq 0) {
    $taskOk = $true
    Say "task   : KeyPilotDaemon registered (Scheduled Task, runs at logon)"
  } else {
    # fallback that needs no admin rights: a Startup folder shortcut
    $lnk = Join-Path $StartupDir "KeyPilotDaemon.lnk"
    try {
      $sh = New-Object -ComObject WScript.Shell
      $s = $sh.CreateShortcut($lnk)
      $s.TargetPath = $startCmd
      $s.WorkingDirectory = $InstallDir
      $s.WindowStyle = 7
      $s.Save()
      $taskOk = $true
      Say "task   : could not register a Scheduled Task (no admin); used Startup shortcut instead"
      Say "         $lnk"
    } catch {
      Say "task   : WARNING autostart not installed ($($_.Exception.Message))"
      Say "         after every reboot, run $startCmd manually (or re-run this installer as admin)"
    }
  }
  if ($taskOk) { Say "         auto start at logon: ON" }
}

# ---- start now ----
Start-Process -FilePath $startCmd -WindowStyle Hidden
$ok = $false
for ($i=0; $i -lt 24; $i++) {
  Start-Sleep -Milliseconds 500
  try { $h = Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 2; if ($h.ok) { $ok = $true; break } } catch {}
}
if (-not $ok) {
  Say "daemon : FAILED to become healthy"
  if (Test-Path (Join-Path $InstallDir "daemon.log")) { Get-Content (Join-Path $InstallDir "daemon.log") -Tail 20 }
  exit 1
}
Say "daemon : healthy (pid=$($h.pid) bind=$($h.bind) port=$($h.port) tools=$($h.tools.Count))"

# ---- self test through the token path ----
$env:KP_HOST = "127.0.0.1"; $env:KP_PORT = "$Port"; $env:KP_TOKEN = $Token
$r = & "$node" "$InstallDir\kp.js" cursor_position 2>&1
Say "selftest: $r"
try { $h2 = Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 3; Say "tools  : $($h2.tools.Count) available" } catch {}

$ips = (Get-NetIPAddress -AddressFamily IPv4 |
  Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" -and $_.PrefixOrigin -ne "WellKnown" } |
  Select-Object -ExpandProperty IPAddress)
$ipList = ($ips -join ", ")

Say ""
Say "========== COPY THESE TO THE HOST SIDE =========="
Say "KP_HOST = $ipList"
Say "KP_PORT = $Port"
Say "KP_TOKEN = $Token"
Say "test    : `$env:KP_HOST='<ip>'; `$env:KP_PORT='$Port'; `$env:KP_TOKEN='<token>'; kp cursor_position"
Say "================================================="
