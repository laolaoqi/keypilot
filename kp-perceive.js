// KeyPilot 键鼠代驾 — Copyright (C) 2026 刘立齐. All rights reserved.
// 版权所有，保留一切权利。未经书面许可，不得复制、修改、分发或商用。
// 完整条款见同目录 LICENSE。

// kp-perceive.js — KeyPilot 感知层（UIA 控件树 / 按名字点 / 等待变化 / 快速抓帧）
// 设计要点：
//  1) 常驻一个 powershell.exe(5.1, .NET Framework) 子进程，脚本走 UTF-8 临时文件投递，避免命令行编码问题；
//  2) 每个脚本用 __KP_END_<id>__ 哨兵回收输出；
//  3) UIA 走 System.Windows.Automation（PS 5.1 自带），不截图也能拿到控件名与坐标；
//  4) 能 InvokePattern 的元素直接 Invoke，不移动光标 —— 不抢真人鼠标。
import { spawn } from "node:child_process";
import { writeFileSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BOOTSTRAP = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "$OutputEncoding = [Text.Encoding]::UTF8",
  "while ($true) {",
  "  $id = [Console]::In.ReadLine()",
  "  if ($null -eq $id -or $id -eq '__QUIT__') { break }",
  "  $path = [Console]::In.ReadLine()",
  "  if ($null -eq $path) { break }",
  "  try {",
  "    $txt = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8)",
  "    $sb = [ScriptBlock]::Create($txt)",
  "    & $sb | Out-String -Width 4096 | Write-Output",
  "  } catch {",
  "    Write-Output ('KP_ERR: ' + $_.Exception.Message)",
  "  }",
  "  Write-Output ('__KP_END_' + $id + '__')",
  "  [Console]::Out.Flush()",
  "}",
].join("\r\n");

export class PsBridge {
  constructor(opts = {}) {
    this.timeoutMs = opts.timeoutMs || 30000;
    this.dir = null;
    this.child = null;
    this.buf = "";
    this.seq = 0;
    this.pending = new Map();
    this.starting = null;
  }

  ensure() {
    if (this.child && !this.child.killed) return Promise.resolve();
    if (this.starting) return this.starting;
    this.starting = new Promise((resolve, reject) => {
      this.dir = mkdtempSync(join(tmpdir(), "kp-perceive-"));
      const bootPath = join(this.dir, "boot.ps1");
      writeFileSync(bootPath, "\uFEFF" + BOOTSTRAP, "utf8");
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", bootPath], {
        windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      });
      this.child = child;
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d) => this._onData(d));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", () => {});
      child.on("exit", () => {
        this.child = null;
        for (const [, p] of this.pending) p.reject(new Error("PS 通道已退出"));
        this.pending.clear();
      });
      this.starting = null;
      // 等第一句能跑通（Add-Type 预热放这里，避免首次调用超时）
      const id = ++this.seq;
      const p = join(this.dir, "warm.ps1");
      writeFileSync(p, "Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes; Add-Type -AssemblyName System.Drawing, System.Windows.Forms; 'WARM_OK'", "utf8");
      const timer = setTimeout(() => reject(new Error("PS 通道启动超时")), 25000);
      this.pending.set(id, {
        resolve: (t) => { clearTimeout(timer); resolve(t); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      child.stdin.write(id + "\r\n" + p + "\r\n");
    });
    return this.starting;
  }

  _onData(d) {
    this.buf += d;
    for (;;) {
      const m = /__KP_END_(\d+)__/.exec(this.buf);
      if (!m) break;
      const id = Number(m[1]);
      const out = this.buf.slice(0, m.index).replace(/\r\n/g, "\n").trim();
      this.buf = this.buf.slice(m.index + m[0].length);
      const p = this.pending.get(id);
      if (p) { this.pending.delete(id); p.resolve(out); }
    }
  }

  async run(script, timeoutMs = this.timeoutMs) {
    await this.ensure();
    const id = ++this.seq;
    const path = join(this.dir, "c" + id + ".ps1");
    writeFileSync(path, script, "utf8");
    if (process.env.KP_DUMP) { try { writeFileSync(join(process.env.KP_DUMP), script, "utf8"); } catch {} }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        try { unlinkSync(path); } catch {}
        // 单条超时：杀掉通道，下次调用自动重建，避免脏状态
        try { this.child?.kill(); } catch {}
        this.child = null;
        reject(new Error("UIA 查询超时 " + timeoutMs + "ms"));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (t) => { clearTimeout(timer); try { unlinkSync(path); } catch {} resolve(t); },
        reject: (e) => { clearTimeout(timer); try { unlinkSync(path); } catch {} reject(e); },
      });
      this.child.stdin.write(id + "\r\n" + path + "\r\n");
    });
  }

  stop() {
    try { this.child?.stdin.write("__QUIT__\r\n"); } catch {}
    try { this.child?.kill(); } catch {}
    this.child = null;
    if (this.dir) { try { rmSync(this.dir, { recursive: true, force: true }); } catch {} this.dir = null; }
  }
}

/* ---------------- 脚本拼装 ---------------- */
const PRE = (params) => "$PRM = @'\n" + JSON.stringify(params) + "\n'@ | ConvertFrom-Json\n";
const RESOLVE_WIN = `
$AE = [System.Windows.Automation.AutomationElement]
$root = $AE::RootElement
$win = $null
if ($PRM.window) {
  $kids = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  # 只认真正的窗口（ControlType=Window），同名候选里选控件最多的那个——
  # 计算器这类 UWP 会有外壳窗口，外壳是空壳，选错就啥都读不到
  $cands = New-Object System.Collections.ArrayList
  foreach ($w in $kids) {
    if ($w.Current.ControlType.ProgrammaticName -ne 'ControlType.Window') { continue }
    if ($w.Current.Name -like ('*' + $PRM.window + '*')) { $null = $cands.Add($w) }
  }
  if ($cands.Count -eq 0) {
    foreach ($w in $kids) {
      if ($w.Current.Name -like ('*' + $PRM.window + '*')) { $null = $cands.Add($w) }
    }
  }
  if ($cands.Count -ge 1) {
    $condAll = [System.Windows.Automation.Condition]::TrueCondition
    $best = $null; $bestN = -1
    foreach ($c in $cands) {
      $cnt = $c.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condAll).Count
      if ($cnt -gt $bestN) { $bestN = $cnt; $best = $c }
    }
    $win = $best
  }
} else {
  $f = $AE::FocusedElement
  $w = $f
  while ($w) {
    if ($w -eq $root) { break }
    $parent = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($w)
    if (-not $parent -or $parent -eq $root) { $win = $w; break }
    $w = $parent
  }
}
if (-not $win) { '{"ok":false,"error":"没找到目标窗口（可传 window 参数指定标题关键字）"}'; return }
$WINNAME = $win.Current.Name
# UIA 对某些窗口/根元素会给 Infinity 或 NaN，直接 [int] 会炸，统一洗一遍
function KPInt($v) {
  if ($null -eq $v) { return 0 }
  $d = [double]$v
  if ([double]::IsNaN($d) -or [double]::IsInfinity($d)) { return 0 }
  if ($d -gt 100000 -or $d -lt -100000) { return 0 }
  return [int]$d
}
`;

const withPre = (params, extra, body) => PRE(params) + RESOLVE_WIN + extra + body;

/* 1) get_ui_tree */
function scriptUiTree(p) {
  return withPre(p, "", `
$cond = [System.Windows.Automation.Condition]::TrueCondition
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
$items = New-Object System.Collections.ArrayList
$i = 0
foreach ($e in $all) {
  if ($i -ge $PRM.max) { break }
  $c = $e.Current
  if ($PRM.visibleOnly -and $c.IsOffscreen) { continue }
  $r = $c.BoundingRectangle
  if ($PRM.onlyClickable -and ($r.Width -lt 1 -or $r.Height -lt 1)) { continue }
  $nm = $c.Name
  if ($nm -and $nm.Length -gt 90) { $nm = $nm.Substring(0, 90) + '...' }
  $role = ($c.ControlType.ProgrammaticName -replace 'ControlType\\.', '')
  $null = $items.Add([ordered]@{
    n = $nm; r = $role; a = $c.AutomationId;
    x = (KPInt $r.X); y = (KPInt $r.Y); w = (KPInt $r.Width); h = (KPInt $r.Height);
    en = $c.IsEnabled; off = $c.IsOffscreen
  })
  $i++
}
[ordered]@{ ok = $true; window = $WINNAME; total = $all.Count; shown = $items.Count; elements = $items } | ConvertTo-Json -Depth 4 -Compress
`);
}

/* 2) click_element */
function scriptClick(p) {
  return withPre(p, `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class KpWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetDesktopWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  public static bool Force(IntPtr h) {
    ShowWindowAsync(h, 9);
    keybd_event(0x12, 0, 0, UIntPtr.Zero);
    bool ok = SetForegroundWindow(h);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
    return GetForegroundWindow() == h;
  }
  public static int[] Rect(IntPtr h) {
    RECT r;
    if (!GetWindowRect(h, out r)) return new int[] { 0, 0, 0, 0 };
    return new int[] { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top };
  }
}
"@
`, `
$cond = [System.Windows.Automation.Condition]::TrueCondition
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
$hits = New-Object System.Collections.ArrayList
foreach ($e in $all) {
  $c = $e.Current
  $n = $c.Name
  if (-not $n) { continue }
  $ok = $false
  if ($n -eq $PRM.name) { $ok = $true }
  elseif ($PRM.fuzzy -and $n -like ('*' + $PRM.name + '*')) { $ok = $true }
  if ($ok) { $null = $hits.Add($e); if (-not $PRM.all) { break } }
}
if ($hits.Count -eq 0) {
  [ordered]@{ ok = $false; error = ('没找到名字含「' + $PRM.name + '」的控件'); window = $WINNAME } | ConvertTo-Json -Compress
  return
}
$e = $hits[0]
$invoked = $false
$invErr = ''
try {
  $pat = $null
  if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) {
    $pat.Invoke(); $invoked = $true
  }
} catch { $invErr = $_.Exception.Message }

$wr = $win.Current.BoundingRectangle
$hwnd = [IntPtr]$win.Current.NativeWindowHandle
# 坐标点击前必须先把窗口顶到前面，否则点到的是别人
$fgOK = $true
if (-not $invoked) { $fgOK = [KpWin]::Force($hwnd); Start-Sleep -Milliseconds 150 }
$lr = [KpWin]::Rect($hwnd)

$hit = $e.Current.BoundingRectangle
Add-Type -AssemblyName System.Windows.Forms
$desk = [KpWin]::Rect([KpWin]::GetDesktopWindow())
$sc = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
[ordered]@{
  ok = $true; invoked = $invoked; invokeError = $invErr;
  name = $e.Current.Name; role = ($e.Current.ControlType.ProgrammaticName -replace 'ControlType\\.', '');
  foreground = $fgOK;
  hit = @{ x = (KPInt $hit.X); y = (KPInt $hit.Y); w = (KPInt $hit.Width); h = (KPInt $hit.Height) };
  winUia = @{ x = (KPInt $wr.X); y = (KPInt $wr.Y); w = (KPInt $wr.Width); h = (KPInt $wr.Height) };
  win32 = @{ x = $lr[0]; y = $lr[1]; w = $lr[2]; h = $lr[3] };
  desktop = @{ w = $desk[2]; h = $desk[3] };
  primary = @{ w = $sc.Width; h = $sc.Height };
  matches = $hits.Count; window = $WINNAME
} | ConvertTo-Json -Compress
`);
}

/* 3) wait_for_change */
function scriptWait(p) {
  return withPre(p, "", `
function Get-Sig($w) {
  $c2 = [System.Windows.Automation.Condition]::TrueCondition
  $nodes = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $c2)
  $parts = New-Object System.Collections.ArrayList
  $k = 0
  foreach ($e in $nodes) {
    if ($k -ge 500) { break }
    $c = $e.Current
    if ($c.IsOffscreen) { continue }
    $r = $c.BoundingRectangle
    $null = $parts.Add($c.Name + '|' + $c.ControlType.ProgrammaticName + '|' + (KPInt $r.X) + ',' + (KPInt $r.Y) + ',' + (KPInt $r.Width) + ',' + (KPInt $r.Height))
    $k++
  }
  return ($parts -join "\`n")
}
$sw = [Diagnostics.Stopwatch]::StartNew()
$before = Get-Sig $win
$beforeSet = @{}
foreach ($l in ($before -split "\`n")) { if ($l) { $beforeSet[$l] = 1 } }
$changed = $false
while ($sw.ElapsedMilliseconds -lt $PRM.timeoutMs) {
  Start-Sleep -Milliseconds $PRM.intervalMs
  $now = Get-Sig $win
  if ($now -ne $before) { $changed = $true; break }
}
$afterSet = @{}
if ($changed) { foreach ($l in ($now -split "\`n")) { if ($l) { $afterSet[$l] = 1 } } }
$added = @(); $removed = @()
foreach ($k in $afterSet.Keys) { if (-not $beforeSet.ContainsKey($k)) { $added += $k } }
foreach ($k in $beforeSet.Keys) { if (-not $afterSet.ContainsKey($k)) { $removed += $k } }
if ($added.Count -gt 12) { $added = $added[0..11] }
if ($removed.Count -gt 12) { $removed = $removed[0..11] }
[ordered]@{ ok = $true; changed = $changed; elapsedMs = [int]$sw.ElapsedMilliseconds; added = $added; removed = $removed; window = $WINNAME } | ConvertTo-Json -Depth 3 -Compress
`);
}

/* 4) screen_frame —— GDI 抓帧，指定缩放，落盘 */
function scriptFrame(p) {
  return PRE(p) + `
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
$scale = [double]$PRM.scale
$w = [int]($vs.Width * $scale)
$h = [int]($vs.Height * $scale)
$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBilinear
$src = New-Object System.Drawing.Bitmap($vs.Width, $vs.Height)
$gs = [System.Drawing.Graphics]::FromImage($src)
$sw = [Diagnostics.Stopwatch]::StartNew()
$gs.CopyFromScreen($vs.X, $vs.Y, 0, 0, $src.Size)
$g.DrawImage($src, 0, 0, $w, $h)
$enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$PRM.quality)
$bmp.Save($PRM.path, $enc, $ep)
$sw.Stop()
$g.Dispose(); $gs.Dispose(); $src.Dispose(); $bmp.Dispose()
$len = (Get-Item $PRM.path).Length
[ordered]@{ ok = $true; path = $PRM.path; width = $w; height = $h; bytes = $len; captureMs = [int]$sw.ElapsedMilliseconds } | ConvertTo-Json -Compress
`;
}

/* ---------------- 对外定义 ---------------- */
export const LOCAL_TOOL_NAMES = ["get_ui_tree", "click_element", "wait_for_change", "screen_frame"];

export const LOCAL_TOOL_DEFS = [
  {
    name: "get_ui_tree",
    description: "读当前窗口的 UI 控件树（名称/角色/坐标/可用状态）。不截图，直接拿结构化信息；比截图快且省 token。",
    inputSchema: {
      type: "object",
      properties: {
        window: { type: "string", description: "窗口标题关键字；不填=当前前台窗口" },
        max: { type: "number", description: "最多返回多少个控件，默认 250" },
        visibleOnly: { type: "boolean", description: "只看屏幕上可见的，默认 true" },
        onlyClickable: { type: "boolean", description: "只返回有面积的控件，默认 false" },
      },
    },
  },
  {
    name: "click_element",
    description: "按控件名字点击（不用猜坐标）。支持 InvokePattern 的元素会直接触发，不移动鼠标，不打扰正在用电脑的人。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "控件显示名，例如「保存」「确定」" },
        window: { type: "string", description: "窗口标题关键字；不填=当前前台窗口" },
        fuzzy: { type: "boolean", description: "允许模糊匹配（包含即可），默认 true" },
        all: { type: "boolean", description: "是否返回所有匹配项，默认只返回第一个" },
      },
      required: ["name"],
    },
  },
  {
    name: "wait_for_change",
    description: "等界面真的发生变化再返回（替代固定 sleep）。返回新增/消失的控件摘要。",
    inputSchema: {
      type: "object",
      properties: {
        window: { type: "string", description: "窗口标题关键字；不填=当前前台窗口" },
        timeoutMs: { type: "number", description: "最多等多久，默认 5000" },
        intervalMs: { type: "number", description: "采样间隔，默认 200" },
      },
    },
  },
  {
    name: "screen_frame",
    description: "快速抓一帧整屏（可缩放），返回图片绝对路径。适合需要看画面时用，比 screenshot 更快。",
    inputSchema: {
      type: "object",
      properties: {
        scale: { type: "number", description: "缩放比例 0.1~1，默认 0.5" },
        quality: { type: "number", description: "JPEG 质量 30~95，默认 70" },
      },
    },
  },
];

/* 5) fingerprint —— 极轻采样，只回一个签名，供常驻监视线程比对 */
export function scriptFingerprint(p) {
  return withPre(p, "", `
$cond = [System.Windows.Automation.Condition]::TrueCondition
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
$sb = New-Object System.Text.StringBuilder
$n = 0
$names = New-Object System.Collections.ArrayList
foreach ($e in $all) {
  if ($n -ge 120) { break }
  $c = $e.Current
  $null = $sb.Append(($c.Name + '|' + $c.ControlType.ProgrammaticName + ';'))
  if ($c.Name -and $c.Name.Length -le 60) { $null = $names.Add($c.Name) }
  $n++
}
$sig = ($sb.ToString()).GetHashCode()
[ordered]@{
  ok = $true; window = $WINNAME; n = $all.Count; sampled = $n; sig = [string]$sig
} | ConvertTo-Json -Compress
`);
}

function parseJson(text) {
  const t = String(text || "").trim();
  if (!t) return { ok: false, error: "空返回" };
  if (t.startsWith("KP_ERR:")) return { ok: false, error: t.slice(7).trim() };
  const line = t.split("\n").map((s) => s.trim()).filter((s) => s.startsWith("{")).pop() || t;
  try { return JSON.parse(line); } catch { return { ok: false, error: "解析失败: " + t.slice(0, 300) }; }
}

const toContent = (obj) => ({ result: { content: [{ type: "text", text: JSON.stringify(obj) }] } });

// 桥里所有 Win32/UIA 都是物理像素，引擎是不感知 DPI 的逻辑坐标。
// 比例 = 桌面物理宽 / 引擎主屏逻辑宽（本机 3240/1440 = 2.25），量一次记住。
let SCALE = null;
async function ensureScale(ctx, r) {
  if (SCALE) return SCALE;
  try {
    const d = await ctx.engineCall("list_displays", {});
    const arr = JSON.parse(d?.result?.content?.[0]?.text || "[]");
    const pri = arr.find((x) => x.isPrimary) || arr[0] || {};
    const lw = pri?.bounds?.width || 0;
    const lh = pri?.bounds?.height || 0;
    const dw = r.desktop?.w || 0;
    const dh = r.desktop?.h || 0;
    if (lw > 0 && dw > 0) {
      const sx = dw / lw;
      const sy = lh > 0 ? dh / lh : sx;
      if (sx > 0.9 && sx < 4) {
        SCALE = { sx, sy, source: "物理/逻辑=" + sx.toFixed(3) };
        return SCALE;
      }
    }
  } catch (e) {
    /* 落到默认 */
  }
  SCALE = { sx: 1, sy: 1, source: "标定失败，按 1:1（可能点偏）" };
  return SCALE;
}

// 调试用：把生成的 PowerShell 脚本暴露出来
export const __builders = { scriptUiTree, scriptClick, scriptWait, scriptFrame, scriptFingerprint };

export async function callLocal(name, args, ctx) {
  const bridge = ctx.bridge;
  const a = args || {};
  const p = { ...a };
  if (p.window === undefined) p.window = "";
  if (p.max === undefined) p.max = 250;
  if (p.visibleOnly === undefined) p.visibleOnly = true;
  if (p.onlyClickable === undefined) p.onlyClickable = false;
  if (p.fuzzy === undefined) p.fuzzy = true;
  if (p.all === undefined) p.all = false;
  if (p.timeoutMs === undefined) p.timeoutMs = 5000;
  if (p.intervalMs === undefined) p.intervalMs = 200;

  if (name === "get_ui_tree") {
    const out = await bridge.run(scriptUiTree(p), 20000);
    return toContent(parseJson(out));
  }

  if (name === "click_element") {
    if (!p.name) return toContent({ ok: false, error: "缺少 name" });
    const out = await bridge.run(scriptClick(p), 20000);
    const r = parseJson(out);
    if (!r.ok) return toContent(r);
    if (r.invoked) return toContent({ ...r, mode: "invoke（未移动鼠标）" });

    // UIA 是物理像素，引擎是逻辑坐标，先标定比例再换算
    const k = await ensureScale(ctx, r);
    const cx = Math.round((r.hit.x + r.hit.w / 2 - r.winUia.x) / k.sx + r.win32.x);
    const cy = Math.round((r.hit.y + r.hit.h / 2 - r.winUia.y) / k.sy + r.win32.y);
    const click = await ctx.engineCall("left_click", { coordinate: { x: cx, y: cy } });
    const ok = !click?.result?.isError;
    return toContent({
      ...r,
      cx, cy,
      scale: { sx: Number(k.sx.toFixed(3)), sy: Number(k.sy.toFixed(3)), source: k.source },
      mode: "坐标点击（引擎 left_click）",
      clicked: ok,
      clickRaw: ok ? undefined : click?.result,
    });
  }

  if (name === "wait_for_change") {
    const out = await bridge.run(scriptWait(p), Number(p.timeoutMs) + 20000);
    return toContent(parseJson(out));
  }

  if (name === "screen_frame") {
    if (p.scale === undefined) p.scale = 0.5;
    if (p.quality === undefined) p.quality = 70;
    p.scale = Math.min(1, Math.max(0.1, Number(p.scale)));
    p.quality = Math.min(95, Math.max(30, Number(p.quality)));
    const dir = ctx.tempDir || tmpdir();
    p.path = join(dir, "kp_frame_" + Date.now() + ".jpg");
    const out = await bridge.run(scriptFrame(p), 20000);
    const r = parseJson(out);
    if (r.ok) r.IMAGE_SAVED = r.path;
    return toContent(r);
  }

  return toContent({ ok: false, error: "未知本地工具: " + name });
}







