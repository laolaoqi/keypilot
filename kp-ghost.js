// KeyPilot 键鼠代驾 — Copyright (C) 2026 刘立齐. All rights reserved.
// 版权所有，保留一切权利。未经书面许可，不得复制、修改、分发或商用。
// 完整条款见同目录 LICENSE。

/**
 * kp-ghost.js — 虚拟光标（对应 OpenAI Skydive 的 "双光标" 第一层）
 *
 * 用一个点击穿透的透明置顶窗口，在屏幕上画一个蓝色箭头，标示 agent 即将操作的位置。
 * 用户的真实光标完全不受影响；两者分开渲染，互不覆盖。
 *
 * 设计要点
 * - 窗口线程单独一个 powershell.exe（WinForms），不占 daemon 主线程
 * - 扩展样式 WS_EX_TRANSPARENT + WS_EX_LAYERED + WS_EX_NOACTIVATE + WS_EX_TOOLWINDOW：
 *   点击穿透、不进任务栏、不抢焦点
 * - 坐标：daemon 侧给逻辑坐标（引擎视图 1440x960），这里按 scale（默认 2.25）换成物理像素
 * - 任何异常都不能影响主流程：ghost 坏了只是看不见，键鼠照常工作
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

function resolvePs() {
  if (process.env.KP_PS) return process.env.KP_PS;
  for (const p of [
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    "C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe",
  ]) {
    try { if (existsSync(p)) return p; } catch {}
  }
  const winPs = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  try { if (existsSync(winPs)) return winPs; } catch {}
  return "powershell.exe";
}

export class GhostCursor {
  constructor({ scale = 1, hideDelayMs = 1500 } = {}) {
    this.scale = scale;
    this.hideDelayMs = hideDelayMs;
    this.child = null;
    this.ready = false;
    this.dead = false;
    this.hideTimer = null;
    this.last = null;
  }

  start() {
    if (this.child || this.dead) return this.ready;
    // 首选编译好的原生小 exe（PowerShell 窗口在 -File 模式下读 stdin 时不会重绘）
    const exe = join(HERE, "kp-ghost.exe");
    const script = join(HERE, "kp-ghost.ps1");
    let cmd, args;
    if (existsSync(exe)) {
      cmd = exe;
      args = [];
    } else if (existsSync(script)) {
      cmd = resolvePs();
      args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", script];
    } else {
      this.dead = true;
      return false;
    }
    try {
      const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      this.child = child;
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d) => {
        if (String(d).includes("GHOST_READY")) this.ready = true;
      });
      child.on("error", () => { this.child = null; this.dead = true; this.ready = false; });
      child.on("close", () => { this.child = null; this.ready = false; });
      this.send({ scale: this.scale, cmd: "hide" });
      return true;
    } catch {
      this.dead = true;
      return false;
    }
  }

  send(obj) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return false;
    try {
      this.child.stdin.write(JSON.stringify(obj) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  /** 在逻辑坐标 (x,y) 处显示虚拟光标 */
  show(x, y, holdMs) {
    const nx = Number(x);
    const ny = Number(y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) return;
    if (Math.abs(nx) > 100000 || Math.abs(ny) > 100000) return;
    if (!this.child && !this.start()) return;
    this.last = { x: nx, y: ny };
    if (this.hideTimer) { clearTimeout(this.hideTimer); this.hideTimer = null; }
    this.send({ x: nx, y: ny, scale: this.scale, cmd: "show" });
    if (holdMs !== 0) this.scheduleHide(holdMs || this.hideDelayMs);
  }

  scheduleHide(ms) {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      this.send({ cmd: "hide" });
    }, ms);
    if (this.hideTimer.unref) this.hideTimer.unref();
  }

  hide() {
    if (this.hideTimer) { clearTimeout(this.hideTimer); this.hideTimer = null; }
    this.send({ cmd: "hide" });
  }

  stop() {
    if (this.hideTimer) { clearTimeout(this.hideTimer); this.hideTimer = null; }
    this.send({ cmd: "quit" });
    try { this.child?.stdin?.end(); } catch {}
    try { this.child?.kill(); } catch {}
    this.child = null;
    this.ready = false;
  }

  status() {
    return { on: !!this.child, ready: this.ready, scale: this.scale, last: this.last, dead: this.dead };
  }
}
