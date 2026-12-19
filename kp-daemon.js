#!/usr/bin/env node
// KeyPilot 键鼠代驾 — Copyright (C) 2026 刘立齐. All rights reserved.
// 版权所有，保留一切权利。未经书面许可，不得复制、修改、分发或商用。
// 完整条款见同目录 LICENSE。

/**
 * KeyPilot · 键鼠代驾 — 单例调度服务（kp-daemon）
 *
 * 解决的三个问题：
 * 1) 只有一个鼠标/一个前台窗口/一个剪贴板，多客户端同时动必然互相插队 → 这里做**全局串行队列**，
 *    任何来源（豆包 Skill、WorkBuddy MCP、OpenClaw、脚本）都排一条队，一个动作做完才放下一个。
 * 2) 每次调用重启一次 node 引擎很慢 → 这里**常驻一个引擎进程**，连续复用。
 * 3) 单例：本机只允许一个 daemon（端口被占即退出，不抢）。
 *
 * 端点（只听 127.0.0.1）:
 *   GET  /health              健康状态 + 队列/统计
 *   GET  /tools               工具清单（透传 tools/list）
 *   POST /call  {name,args}   执行一个工具，返回 {ok,content,ms}
 *   POST /shutdown            停止 daemon
 *
 * 环境变量: KP_PORT(47821) KP_MAX_QUEUE(1000) KP_TIMEOUT_MS(60000) KP_IDLE_MS(1800000)
 */
import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PsBridge, LOCAL_TOOL_NAMES, LOCAL_TOOL_DEFS, callLocal, scriptFingerprint } from "./kp-perceive.js";
import { GhostCursor } from "./kp-ghost.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE = join(HERE, "engine", "dist", "index.js");
const HOST = process.env.KP_BIND || "127.0.0.1"; // 远程模式设 KP_BIND=0.0.0.0
const PORT = Number(process.env.KP_PORT || 47821);
const TOKEN = process.env.KP_TOKEN || "";        // 绑非本机地址时必须设，所有写操作要带 x-kp-token
const MAX_QUEUE = Number(process.env.KP_MAX_QUEUE || 1000);
const JOB_TIMEOUT = Number(process.env.KP_TIMEOUT_MS || 60000);
const IDLE_MS = Number(process.env.KP_IDLE_MS || 30 * 60 * 1000);
const REMOTE = HOST !== "127.0.0.1" && HOST !== "localhost";

// 感知层：UIA 控件树等"不用截图"的工具，由本进程直接处理，不走引擎
const LOCAL = new Set(LOCAL_TOOL_NAMES);
const perceive = new PsBridge({ timeoutMs: 30000 });

if (REMOTE && !TOKEN) {
  process.stdout.write("KP_DAEMON_ERROR 绑定到非本机地址必须设置 KP_TOKEN，已拒绝启动\n");
  process.exit(2);
}

function authOK(req) {
  if (!TOKEN) return true;
  return req.headers["x-kp-token"] === TOKEN;
}

const t0 = Date.now();
const stat = { total: 0, ok: 0, fail: 0, overflow: 0, timeouts: 0, yields: 0, sumMs: 0, maxMs: 0, lastMs: 0 };

/* ---------------- 人手检测（GetLastInputInfo，250ms 一次） ---------------- */
const HUMAN_GUARD = process.env.KP_HUMAN_GUARD !== "0";
const HUMAN_ACTIVE_MS = Number(process.env.KP_HUMAN_ACTIVE_MS || 500); // 距上次输入小于这个值 = 人在用
const QUIET_AFTER_ACTION_MS = Number(process.env.KP_QUIET_MS || 700);  // 自己刚动过这么久以内不算"人占用"
const YIELD_MAX_MS = Number(process.env.KP_YIELD_MAX_MS || 20000);     // 最多让路这么久，超时报错交还
/* ---- 双光标 + 过期动作丢弃（对齐 Skydive 的 Shared Control）---- */
const GHOST_ON = process.env.KP_GHOST !== "0";                          // 画不画虚拟光标
const RESTORE_CURSOR = process.env.KP_RESTORE_CURSOR !== "0";           // 动作后把真光标还回原位
const NAK_GRACE_MS = Number(process.env.KP_NAK_GRACE_MS || 1500);       // 人动手后先等这么久，还不停就作废动作
const STALE_MS = Number(process.env.KP_STALE_MS || 8000);               // 队列里排队超过这么久的动作直接丢弃
const POINTER_TOOLS = new Set(["mouse_move", "left_click", "right_click", "double_click", "left_click_drag", "scroll"]);

const human = { idleMs: null, updatedAt: 0, watcher: null };
const INPUT_TOOLS = new Set([
  "left_click", "right_click", "double_click", "left_click_drag", "scroll",
  "mouse_move", "type", "key", "hold_key", "open_application",
]);

// 找可用的 PowerShell：管理员/服务上下文里 PATH 往往没有 pwsh，必须用绝对路径探测，
// 否则 spawn 会抛 ENOENT 并把整个 daemon 带崩（2026-12-19 实测踩过）。
function resolvePs() {
  if (process.env.KP_PS) return process.env.KP_PS;
  const cands = [
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    "C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe",
    "C:\\Program Files\\PowerShell\\6\\pwsh.exe",
  ];
  for (const p of cands) { try { if (fs.existsSync(p)) return p; } catch {} }
  const winPs = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  try { if (fs.existsSync(winPs)) return winPs; } catch {}
  return "pwsh";
}

function startHumanWatcher() {
  if (!HUMAN_GUARD || human.watcher) return;
  try {
    const psCmd = resolvePs();
    const script = [
      'Add-Type -TypeDefinition @"',
      "using System; using System.Runtime.InteropServices;",
      "public class KPInput {",
      "  [StructLayout(LayoutKind.Sequential)] public struct LII { public uint cbSize; public uint dwTime; }",
      '  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LII p);',
      "  public static int IdleMs() { LII i = new LII(); i.cbSize = (uint)Marshal.SizeOf(i); GetLastInputInfo(ref i); return Environment.TickCount - (int)i.dwTime; }",
      "}",
      '"@',
      'while ($true) { "H " + [KPInput]::IdleMs(); Start-Sleep -Milliseconds 250 }',
    ].join("\n");
    const b64 = Buffer.from(script, "utf8").toString("base64");
    const child = spawn(psCmd, ["-NoProfile", "-NonInteractive", "-Command",
      `& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))))`],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    human.watcher = child;
    let b = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      b += d;
      let i;
      while ((i = b.indexOf("\n")) >= 0) {
        const line = b.slice(0, i).trim();
        b = b.slice(i + 1);
        const m = line.match(/^H\s+(-?\d+)$/);
        if (m) { human.idleMs = Number(m[1]); human.updatedAt = Date.now(); }
      }
    });
    child.on("close", () => { human.watcher = null; human.idleMs = null; });
    // 关键：没有 error 监听时 spawn 失败会抛未捕获异常，直接把 daemon 杀掉
    child.on("error", () => { human.watcher = null; human.idleMs = null; });
  } catch { human.watcher = null; }
}

let lastActionEndAt = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function humanBusy() {
  if (!HUMAN_GUARD) return false;
  if (human.idleMs == null || Date.now() - human.updatedAt > 2000) return false; // 没数据不拦
  const recentlyOurs = Date.now() - lastActionEndAt < QUIET_AFTER_ACTION_MS;
  return !recentlyOurs && human.idleMs < HUMAN_ACTIVE_MS;
}

/**
 * 输入类动作前的人手让路。
 * 对齐 Skydive 的 EventTap + computer.input.nack：
 *   人一动 → 先短暂等一下（NAK_GRACE_MS，默认 1.5s，容忍误碰）
 *   还在动 → 直接作废这个动作并抛 humanNack，让上层丢弃后续计划
 * 不再像早期版本那样傻等 20 秒。
 */
async function yieldToHuman(name) {
  if (!INPUT_TOOLS.has(name) || !HUMAN_GUARD) return;
  const start = Date.now();
  while (humanBusy()) {
    const waited = Date.now() - start;
    if (waited > NAK_GRACE_MS) {
      const e = new Error(`用户接管键鼠，本动作已取消（已让行 ${waited}ms）`);
      e.humanNack = true;
      throw e;
    }
    await sleep(100);
  }
  if (Date.now() - start > 150) stat.yields++;
}

/** 读当前真光标位置（逻辑坐标），失败返回 null */
async function readCursorSafe() {
  try {
    const r = await engine.callTool("cursor_position", {});
    const txt = r?.result?.content?.[0]?.text || "";
    const o = JSON.parse(txt);
    if (Number.isFinite(Number(o.x)) && Number.isFinite(Number(o.y))) {
      return { x: Number(o.x), y: Number(o.y) };
    }
  } catch {}
  return null;
}

/** 把真光标放回原处（Skydive 的 "borrow and put back"） */
async function restoreCursor(pos) {
  if (!pos) return;
  try { await engine.callTool("mouse_move", { coordinate: { x: pos.x, y: pos.y } }); } catch {}
}

/* ---------------- 常驻引擎链路 ---------------- */
class Engine {
  constructor() {
    this.child = null;
    this.buf = "";
    this.nextId = 2;
    this.pending = new Map();
    this.initPromise = null;
    this.tools = null;
    this.restarts = 0;
  }

  async ensure() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this._boot().catch((e) => {
      this.initPromise = null;
      throw e;
    });
    return this.initPromise;
  }

  async _boot() {
    await this._spawn();
    await this._send("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "kp-daemon", version: "1" },
    }, 1);
    this._notify("notifications/initialized");
    const res = await this._send("tools/list", {}, this.nextId++);
    this.tools = res?.result?.tools || [];
    return true;
  }

  _spawn() {
    return new Promise((res, rej) => {
      const child = spawn(process.execPath, [ENGINE], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.child = child;
      this.buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d) => this._onData(d));
      child.stderr.on("data", () => {});
      child.on("error", (e) => { this._rejectAll(e); rej(e); });
      child.on("close", () => {
        this._rejectAll(new Error("引擎进程退出"));
        if (this.child === child) { this.child = null; this.initPromise = null; }
      });
      // 给 spawn 一点时间，真正可用性由 initialize 往返验证
      setTimeout(res, 50);
    });
  }

  _onData(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id == null) continue;
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.rej(new Error(msg.error.message || "rpc error"));
      else p.res(msg);
    }
  }

  _rejectAll(err) {
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.rej(err); }
    this.pending.clear();
  }

  _notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  _send(method, params, id, timeoutMs = JOB_TIMEOUT) {
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`引擎响应超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { res, rej, timer });
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        rej(e);
      }
    });
  }

  async callTool(name, args) {
    await this.ensure();
    const id = this.nextId++;
    return this._send("tools/call", { name, arguments: args || {} }, id);
  }
}

const engine = new Engine();
// 双光标：虚拟光标浮层（Skydive 的 Shared Control 第一层）
// scale 必须为 1：kp-ghost.exe 是 DPI-unaware 进程，Windows 会自动把逻辑坐标放大到物理像素
const ghost = new GhostCursor({ scale: Number(process.env.KP_SCALE || 1) });

/* ---------------- 全局串行队列 ---------------- */
const queue = [];
let busy = false;
let currentTool = null;
let idleTimer = null;

// 只读感知（看屏幕/等变化）单独一条队列：它慢，但绝不能挡住后面的点击输入
const READ_ONLY = new Set(["get_ui_tree", "screen_frame", "wait_for_change"]);
const readQueue = [];
let readBusy = false;
let readTool = null;
const readPerceive = new PsBridge({ timeoutMs: 30000 });

/* ---- 常驻监视：屏幕/界面一变就记账，agent 随时来拉 ---- */
const watch = {
  on: false,
  timer: null,
  bridge: null,
  window: null,
  intervalMs: 800,
  last: null,
  events: [],       // 环形缓冲
  seq: 0,
  samples: 0,
  errors: 0,
  startedAt: 0,
};
const WATCH_MAX_EVENTS = 300;

const WATCH_DEFS = [
  {
    name: "watch_start",
    description: "开启常驻监视：每隔 intervalMs 采样一次界面签名，一变就记事件。之后用 watch_poll 拉增量。适合等待长任务/盯下载/盯渲染完成。",
    inputSchema: {
      type: "object",
      properties: {
        window: { type: "string", description: "盯哪个窗口（标题关键字），不填就盯当前前台窗口" },
        intervalMs: { type: "number", description: "采样间隔毫秒，300~5000，默认 800" },
      },
    },
  },
  {
    name: "watch_poll",
    description: "拉取监视事件。传上次返回的 seq 做增量，不传则返回全部缓冲区。",
    inputSchema: {
      type: "object",
      properties: { since: { type: "number", description: "只要 seq 大于此值的事件" } },
    },
  },
  {
    name: "watch_stop",
    description: "关掉常驻监视，返回采样次数和错误数。",
    inputSchema: { type: "object", properties: {} },
  },
];

function pushEvent(kind, detail) {
  watch.seq++;
  watch.events.push({ seq: watch.seq, t: Date.now(), kind, ...detail });
  if (watch.events.length > WATCH_MAX_EVENTS) watch.events.splice(0, watch.events.length - WATCH_MAX_EVENTS);
}

async function watchTick() {
  if (!watch.on) return;
  const ctx = { bridge: watch.bridge, tempDir: os.tmpdir(), engineCall: (n, a) => engine.callTool(n, a) };
  try {
    const out = await watch.bridge.run(scriptFingerprint({ window: watch.window || undefined }), 15000);
    const r = JSON.parse(String(out).trim().split("\n").pop());
    watch.samples++;
    if (!r.ok) {
      watch.errors++;
      if (watch.errors === 1) pushEvent("error", { message: r.error });
      return;
    }
    const sig = `${r.window}#${r.n}#${r.sig}`;
    if (watch.last && sig !== watch.last) {
      const a = watch.last.split("#");
      const b = sig.split("#");
      pushEvent("change", {
        window: r.window,
        titleChanged: a[0] !== b[0],
        from: { window: a[0], count: Number(a[1]) },
        to: { window: b[0], count: Number(b[1]) },
      });
    }
    watch.last = sig;
  } catch (e) {
    watch.errors++;
    if (watch.errors === 1) pushEvent("error", { message: String(e.message) });
  }
}

function watchStart(opts = {}) {
  if (watch.on) return { ok: true, already: true, intervalMs: watch.intervalMs, window: watch.window };
  watch.on = true;
  watch.window = opts.window || null;
  watch.intervalMs = Math.max(300, Math.min(5000, Number(opts.intervalMs) || 800));
  watch.last = null;
  watch.errors = 0;
  watch.samples = 0;
  watch.startedAt = Date.now();
  watch.bridge = new PsBridge({ timeoutMs: 20000 });
  pushEvent("start", { intervalMs: watch.intervalMs, window: watch.window });
  const loop = async () => {
    if (!watch.on) return;
    await watchTick();
    if (watch.on) watch.timer = setTimeout(loop, watch.intervalMs);
  };
  loop();
  return { ok: true, started: true, intervalMs: watch.intervalMs, window: watch.window };
}

function watchStop() {
  if (!watch.on) return { ok: true, already: false };
  watch.on = false;
  if (watch.timer) clearTimeout(watch.timer);
  watch.timer = null;
  try { watch.bridge?.stop(); } catch {}
  watch.bridge = null;
  pushEvent("stop", {});
  return { ok: true, stopped: true, samples: watch.samples, errors: watch.errors };
}

function watchPoll(sinceSeq) {
  const since = Number(sinceSeq) || 0;
  const ev = watch.events.filter((e) => e.seq > since);
  return {
    ok: true,
    on: watch.on,
    seq: watch.seq,
    intervalMs: watch.intervalMs,
    window: watch.window,
    samples: watch.samples,
    errors: watch.errors,
    uptimeMs: watch.on ? Date.now() - watch.startedAt : 0,
    lastWindow: watch.last ? watch.last.split("#")[0] : null,
    events: ev,
  };
}


async function pumpRead() {
  if (readBusy || !readQueue.length) return;
  readBusy = true;
  while (readQueue.length) {
    const job = readQueue.shift();
    const t = Date.now();
    readTool = job.name;
    try {
      const r = await callLocal(job.name, job.args, {
        bridge: readPerceive,
        tempDir: os.tmpdir(),
        engineCall: (n, a) => engine.callTool(n, a),
      });
      job.resolve({ ok: true, ms: Date.now() - t, content: r?.result?.content || [] });
    } catch (e) {
      job.reject({ ok: false, ms: Date.now() - t, error: String(e.message) });
    } finally {
      readTool = null;
    }
  }
  readBusy = false;
  touchIdle();
}

function submitRead(name, args) {
  return new Promise((resolve, reject) => {
    if (readQueue.length >= 64) return reject({ ok: false, error: "感知队列已满，请稍后重试", code: 429 });
    readQueue.push({ name, args, resolve, reject });
    pumpRead();
  });
}

function touchIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (!busy && queue.length === 0) shutdown("idle");
  }, IDLE_MS);
}

async function pump() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const job = queue.shift();
    const t = Date.now();
    const results = [];
    let firstError = null;
    // Skydive 式 input.nack：排队太久说明现场已经变了，宁可丢弃也不要在错的地方点
    if (job.calls.length && Date.now() - job.enqueued > STALE_MS) {
      stat.stale = (stat.stale || 0) + 1;
      job.reject({ ok: false, error: `动作排队 ${Date.now() - job.enqueued}ms 超过上限 ${STALE_MS}ms，现场可能已变，已丢弃`, code: "stale" });
      continue;
    }
    currentTool = job.calls[0]?.name || null;
    try {
      for (const step of job.calls) {
        currentTool = step.name;
        await yieldToHuman(step.name); // 人一动就让路，绝不和用户抢键鼠
        const t1 = Date.now();
        // 双光标 + 借用归还：动作前记下真光标位置，并在目标处画出虚拟光标
        let restoreTo = null;
        const isPointer = POINTER_TOOLS.has(step.name);
        const tgt = step.args && step.args.coordinate;
        if (isPointer && RESTORE_CURSOR) restoreTo = await readCursorSafe();
        if (GHOST_ON && tgt && Number.isFinite(Number(tgt.x)) && Number.isFinite(Number(tgt.y))) {
          ghost.show(Number(tgt.x), Number(tgt.y), 0);
        }
        try {
          // 引擎崩溃 -> 重启一次再试
          let r;
          const isLocal = LOCAL.has(step.name);
          try {
            r = isLocal
              ? await callLocal(step.name, step.args, { bridge: perceive, tempDir: os.tmpdir(), engineCall: (n, a) => engine.callTool(n, a) })
              : await engine.callTool(step.name, step.args);
          } catch (e) {
            if (!isLocal && (String(e.message).includes("引擎进程退出") || String(e.message).includes("ENGINE_UNAVAILABLE"))) {
              engine.restarts++;
              r = await engine.callTool(step.name, step.args);
            } else throw e;
          }
          results.push({ ok: true, ms: Date.now() - t1, content: r?.result?.content || [] });
          // click_element / get_ui_tree 这类会回传落点坐标，一并画出来
          if (GHOST_ON) {
            try {
              const txt = r?.result?.content?.[0]?.text || "";
              const o = JSON.parse(txt);
              if (Number.isFinite(Number(o.cx)) && Number.isFinite(Number(o.cy))) ghost.show(Number(o.cx), Number(o.cy), 0);
            } catch {}
          }
        } catch (e) {
          if (e.humanNack) {
            stat.nacks = (stat.nacks || 0) + 1;
            ghost.hide();
            results.push({ ok: false, ms: Date.now() - t1, error: String(e.message), cancelled: true });
            if (job.atomic) break;
            continue;
          }
          if (e.humanBusy) stat.yields++;
          if (String(e.message).includes("超时")) stat.timeouts++;
          results.push({ ok: false, ms: Date.now() - t1, error: String(e.message) });
          firstError = firstError || String(e.message);
          if (job.atomic) break; // 原子批次遇错立即中止，后续步骤不再执行
        }
        // 借完就还：人在动的时候绝不把光标往回拨，免得跟用户抢
        if (restoreTo && !humanBusy()) await restoreCursor(restoreTo);
        if (GHOST_ON) ghost.scheduleHide();
        lastActionEndAt = Date.now();
      }
      const ms = Date.now() - t;
      stat.total += results.length;
      stat.ok += results.filter((x) => x.ok).length;
      stat.fail += results.filter((x) => !x.ok).length;
      stat.sumMs += ms;
      stat.lastMs = ms;
      if (ms > stat.maxMs) stat.maxMs = ms;
      if (job.calls.length === 1) {
        const r = results[0];
        if (r.ok) job.resolve({ ok: true, ms, content: r.content });
        else job.reject({ ok: false, ms, error: r.error });
      } else {
        job.resolve({ ok: !firstError, ms, results });
      }
    } finally {
      currentTool = null;
    }
  }
  busy = false;
  touchIdle();
}

function submit(calls, atomic = true) {
  return new Promise((resolve, reject) => {
    if (queue.length >= MAX_QUEUE) {
      stat.overflow++;
      return reject({ ok: false, error: `队列已满 (${MAX_QUEUE})，请稍后重试`, code: 429 });
    }
    queue.push({ calls, atomic, resolve, reject, enqueued: Date.now() });
    pump();
  });
}

/* ---------------- HTTP ---------------- */
function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "content-length": body.length });
  res.end(body);
}

let _elevated = null;
function isElevated() {
  if (_elevated !== null) return _elevated;
  if (process.platform !== "win32") {
    _elevated = typeof process.getuid === "function" ? process.getuid() === 0 : false;
    return _elevated;
  }
  try {
    const r = spawnSync("net", ["session"], { stdio: "ignore", windowsHide: true, timeout: 5000 });
    _elevated = r.status === 0;
  } catch {
    _elevated = false;
  }
  return _elevated;
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    return json(res, 200, {
      ok: true,
      pid: process.pid,
      elevated: isElevated(),
      bind: HOST,
      port: PORT,
      tokenRequired: !!TOKEN,
      uptimeMs: Date.now() - t0,
      enginePid: engine.child?.pid || null,
      engineRestarts: engine.restarts,
      queue: queue.length,
      readQueue: readQueue.length,
      readBusy,
      readTool,
      busy,
      currentTool,
      avgMs: stat.total ? Math.round(stat.sumMs / stat.total) : 0,
      maxMs: stat.maxMs,
      lastMs: stat.lastMs,
      counts: { total: stat.total, ok: stat.ok, fail: stat.fail, overflow: stat.overflow, timeouts: stat.timeouts, yields: stat.yields, nacks: stat.nacks || 0, stale: stat.stale || 0 },
      guard: { ghost: GHOST_ON, restoreCursor: RESTORE_CURSOR, nakGraceMs: NAK_GRACE_MS, staleMs: STALE_MS },
      ghost: ghost.status(),
      human: {
        guard: HUMAN_GUARD,
        idleMs: human.idleMs,
        active: human.idleMs != null && human.idleMs < HUMAN_ACTIVE_MS,
        lastActionEndAgoMs: lastActionEndAt ? Date.now() - lastActionEndAt : null,
      },
      tools: [...(engine.tools?.map((t) => t.name) || []), ...LOCAL_TOOL_NAMES, "watch_start", "watch_stop", "watch_poll"],
      perceive: { psBridge: !!perceive.child, readBridge: !!readPerceive.child, tools: LOCAL_TOOL_NAMES },
      watch: { on: watch.on, intervalMs: watch.intervalMs, seq: watch.seq, samples: watch.samples, errors: watch.errors, buffered: watch.events.length },
    });
  }

  if (req.method === "GET" && req.url === "/tools") {
    try {
      await engine.ensure();
      return json(res, 200, { ok: true, tools: [...(engine.tools || []), ...LOCAL_TOOL_DEFS, ...WATCH_DEFS] });
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e.message) });
    }
  }

  if (req.method === "POST" && (req.url === "/call" || req.url === "/batch")) {
    if (!authOK(req)) return json(res, 401, { ok: false, error: "token 无效（请求头需要 x-kp-token）" });
    const chunks = [];
    let size = 0;
    req.on("data", (d) => {
      size += d.length;
      if (size > 4 * 1024 * 1024) { req.destroy(); return; }
      chunks.push(d);
    });
    req.on("end", async () => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
      catch { return json(res, 400, { ok: false, error: "请求体不是合法 JSON" }); }
      try {
        if (req.url === "/batch") {
          const calls = Array.isArray(body.calls) ? body.calls : null;
          if (!calls || !calls.length) return json(res, 400, { ok: false, error: "缺少 calls 数组" });
          if (calls.length > 500) return json(res, 400, { ok: false, error: "单批次最多 500 步" });
          const r = await submit(
            calls.map((c) => ({ name: c.name, args: c.arguments || c.args || {} })),
            body.atomic !== false
          );
          return json(res, 200, r);
        }
        if (!body.name) return json(res, 400, { ok: false, error: "缺少 name" });
        const nm = body.name;
        const ag = body.arguments || body.args || {};
        // watch 三件套：纯内存操作，立刻返回，永不排队
        const asTool = (obj) => ({ ok: true, ms: 1, content: [{ type: "text", text: JSON.stringify(obj) }] });
        if (nm === "watch_start") return json(res, 200, asTool(watchStart(ag)));
        if (nm === "watch_stop") return json(res, 200, asTool(watchStop()));
        if (nm === "watch_poll") return json(res, 200, asTool(watchPoll(ag.since || 0)));
        if (READ_ONLY.has(nm)) {
          const r = await submitRead(nm, ag);
          return json(res, 200, r);
        }
        const r = await submit([{ name: nm, args: ag }]);
        return json(res, 200, r);
      } catch (e) {
        return json(res, e?.code === 429 ? 429 : 500, e);
      }
    });
    return;
  }

  if (req.method === "POST" && req.url === "/shutdown") {
    if (!authOK(req)) return json(res, 401, { ok: false, error: "token 无效" });
    json(res, 200, { ok: true, stopping: true });
    return setTimeout(() => shutdown("api"), 50);
  }

  json(res, 404, { ok: false, error: "not found" });
});

function shutdown(reason) {
  try { ghost.stop(); } catch {}
  try { perceive.stop(); } catch {}
  try { readPerceive.stop(); } catch {}
  try { watchStop(); } catch {}
  try { engine.child?.kill(); } catch {}
  try { human.watcher?.kill(); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
}

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    process.stdout.write(`ALREADY_RUNNING: ${HOST}:${PORT}\n`);
    process.exit(0);
  }
  process.stdout.write(`DAEMON_ERROR: ${e.message}\n`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  process.stdout.write(`KP_DAEMON_READY http://${HOST}:${PORT} pid=${process.pid} token=${TOKEN ? "on" : "off"}\n`);
  touchIdle();
  startHumanWatcher();
});

// 预热引擎，避免第一个用户请求等 initialize
engine.ensure().catch(() => {});




