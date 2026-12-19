#!/usr/bin/env node
// KeyPilot 键鼠代驾 — Copyright (C) 2026 刘立齐. All rights reserved.
// 版权所有，保留一切权利。未经书面许可，不得复制、修改、分发或商用。
// 完整条款见同目录 LICENSE。

/**
 * KeyPilot · 键鼠代驾 — 豆包 Skill 命令行（带全局队列）
 *
 * 调用链: kp.js → kp-daemon(单例, 127.0.0.1:47821) → 引擎(常驻) → PowerShell → 真实键鼠
 * 所有请求进同一条 FIFO 队列，任何时刻只有一个动作在执行，多客户端/多进程同时来也不会互相插队。
 * daemon 不在时自动拉起；拉不起来时退化为「直接调用 + 文件锁」，一样串行。
 *
 * 用法:
 *   kp list | doctor | stats
 *   kp daemon start|stop|status
 *   kp <工具名> '<JSON参数>' [图片输出路径]
 *   kp <工具名> @args.json [out.png]      # 参数放 UTF-8 文件（中文安全）
 *   kp <工具名> - [out.png]               # 参数从 stdin 读
 */
import { spawn } from "node:child_process";
import http from "node:http";
import { writeFileSync, mkdirSync, readFileSync, unlinkSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE = join(HERE, "engine", "dist", "index.js");
const DAEMON = join(HERE, "kp-daemon.js");
const HOST = process.env.KP_HOST || "127.0.0.1";
const PORT = Number(process.env.KP_PORT || 47821);
const TOKEN = process.env.KP_TOKEN || "";
const REMOTE = HOST !== "127.0.0.1" && HOST !== "localhost";
const LOCK = join(tmpdir(), "keypilot.lock");
const TIMEOUT_MS = Number(process.env.KP_TIMEOUT_MS || 60000);

const out = (s) => process.stdout.write(String(s).endsWith("\n") ? String(s) : String(s) + "\n");
const fail = (s, code = 1) => { process.stdout.write(String(s) + "\n"); process.exit(code); };

/* ---------------- HTTP 客户端 ---------------- */
function httpReq(method, path, body, timeoutMs = TIMEOUT_MS + 5000) {
  return new Promise((res, rej) => {
    const data = body ? Buffer.from(JSON.stringify(body), "utf8") : null;
    const headers = data ? { "content-type": "application/json", "content-length": data.length } : {};
    if (TOKEN) headers["x-kp-token"] = TOKEN;
    const req = http.request(
      { host: HOST, port: PORT, path, method, timeout: timeoutMs, headers },
      (r) => {
        const chunks = [];
        r.on("data", (d) => chunks.push(d));
        r.on("end", () => {
          const txt = Buffer.concat(chunks).toString("utf8");
          try { res({ status: r.statusCode, json: JSON.parse(txt) }); }
          catch { res({ status: r.statusCode, json: null, raw: txt }); }
        });
      }
    );
    req.on("timeout", () => { req.destroy(new Error("daemon 请求超时")); });
    req.on("error", rej);
    if (data) req.write(data);
    req.end();
  });
}

async function health() {
  try { const r = await httpReq("GET", "/health", null, 2500); return r.json; } catch { return null; }
}

function spawnDaemon() {
  const child = spawn(process.execPath, [DAEMON], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

async function ensureDaemon(waitMs = 8000) {
  let h = await health();
  if (h?.ok) return h;
  if (REMOTE) return null; // 远程 daemon 只能由那台机器自己拉起
  spawnDaemon();
  const t0 = Date.now();
  while (Date.now() - t0 < waitMs) {
    await new Promise((r) => setTimeout(r, 250));
    h = await health();
    if (h?.ok) return h;
  }
  return null;
}

/* ---------------- 文件锁兜底 ---------------- */
function sleepSync(ms) {
  const t = Date.now();
  while (Date.now() - t < ms) { /* spin */ }
}

function acquireLock(timeoutMs = 30000) {
  const t0 = Date.now();
  for (;;) {
    try {
      writeFileSync(LOCK, JSON.stringify({ pid: process.pid, ts: Date.now() }), { flag: "wx" });
      return true;
    } catch {
      let stale = false;
      try {
        const st = JSON.parse(readFileSync(LOCK, "utf8"));
        stale = Date.now() - (st.ts || 0) > 120000;
      } catch { stale = true; }
      if (stale) { try { unlinkSync(LOCK); } catch {} continue; }
      if (Date.now() - t0 > timeoutMs) return false;
      sleepSync(80);
    }
  }
}
function releaseLock() { try { unlinkSync(LOCK); } catch {} }

/* ---------------- 直连引擎（兜底，持锁串行） ---------------- */
function directRpc(name, args) {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [ENGINE], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let buf = "", err = "";
    const timer = setTimeout(() => { try { child.kill(); } catch {} rej(new Error("引擎超时")); }, TIMEOUT_MS);
    child.stdout.on("data", (d) => (buf += d.toString("utf8")));
    child.stderr.on("data", (d) => (err += d.toString("utf8")));
    child.on("close", () => {
      clearTimeout(timer);
      for (const line of buf.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (o.id === 2) return res(o);
      }
      rej(new Error("引擎无响应" + (err ? ": " + err.slice(0, 300) : "")));
    });
    child.on("error", (e) => { clearTimeout(timer); rej(e); });
    const msgs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "doubao-keypilot", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } },
    ];
    child.stdin.write(msgs.map((m) => JSON.stringify(m)).join("\n") + "\n");
    child.stdin.end();
  });
}

/* ---------------- 对外调用 ---------------- */
async function callTool(name, args) {
  // 1) 走全局队列
  try {
    const r = await httpReq("POST", "/call", { name, arguments: args });
    if (r.json?.ok) return { ok: true, content: r.json.content || [], via: "daemon", ms: r.json.ms };
    if (r.status === 401) return { ok: false, error: "token 不对：请确认 KP_TOKEN 与那台机器 daemon 的 KP_TOKEN 完全一致", via: "remote" };
    if (r.status === 429 || r.json?.code === 429) return { ok: false, error: r.json?.error || "队列已满", via: "daemon" };
  } catch { /* daemon 不可用，继续 */ }

  // 2) 拉起 daemon 再试
  const h = await ensureDaemon();
  if (h?.ok) {
    try {
      const r = await httpReq("POST", "/call", { name, arguments: args });
      if (r.json?.ok) return { ok: true, content: r.json.content || [], via: "daemon", ms: r.json.ms };
    } catch {}
  }

  // 3) 兜底：直连 + 文件锁（仅本机模式）
  if (REMOTE) return { ok: false, error: `远程 daemon ${HOST}:${PORT} 不可达（检查那台机器的 daemon 是否在跑、端口/防火墙/token）`, via: "remote" };
  if (!acquireLock()) return { ok: false, error: "等待全局锁超时（另一进程正在操作键鼠）", via: "fallback" };
  try {
    const msg = await directRpc(name, args);
    const result = msg?.result || {};
    if (result.isError) {
      const t = (result.content || []).map((c) => c.text).filter(Boolean).join("\n");
      return { ok: false, error: t || "工具返回错误", via: "fallback" };
    }
    return { ok: true, content: result.content || [], via: "fallback" };
  } catch (e) {
    return { ok: false, error: e.message, via: "fallback" };
  } finally {
    releaseLock();
  }
}

/* ---------------- 命令分发 ---------------- */
const argv = process.argv.slice(2);

if (argv.length && ["--version", "-v", "version"].includes(argv[0].toLowerCase())) {
  try {
    const { readFileSync } = await import("node:fs");
    const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
    out(`keypilot ${pkg.version}`);
  } catch {
    out("keypilot");
  }
  process.exit(0);
}

if (!argv.length) {
  out("KeyPilot · 键鼠代驾 (豆包 Skill)\n用法: kp list | doctor | stats | daemon <start|stop|status> | kp <工具名> '<JSON>' [图片路径]");
  process.exit(0);
}

const cmd = argv[0].toLowerCase();

if (cmd === "daemon") {
  const sub = (argv[1] || "status").toLowerCase();
  if (sub === "start") {
    const h = await ensureDaemon();
    out(h?.ok ? `daemon 已就绪 http://${HOST}:${PORT} pid=${h.pid} 引擎pid=${h.enginePid}` : "daemon 启动失败");
    process.exit(h?.ok ? 0 : 1);
  }
  if (sub === "stop") {
    try { await httpReq("POST", "/shutdown", {}); out("已发送停止指令"); }
    catch { out("daemon 未运行"); }
    process.exit(0);
  }
  const h = await health();
  out(h?.ok ? JSON.stringify(h, null, 2) : "daemon 未运行（下次调用会自动拉起）");
  process.exit(h?.ok ? 0 : 1);
}

if (cmd === "stats") {
  const h = await health();
  if (!h?.ok) { out("daemon 未运行"); process.exit(1); }
  out(`队列=${h.queue} 执行中=${h.busy ? h.currentTool || "是" : "否"}  累计=${h.counts.total} 成功=${h.counts.ok} 失败=${h.counts.fail} 溢出=${h.counts.overflow}`);
  out(`单次耗时 平均=${h.avgMs}ms 最大=${h.maxMs}ms 最近=${h.lastMs}ms  引擎重启=${h.engineRestarts} 运行=${Math.round(h.uptimeMs / 1000)}s`);
  process.exit(0);
}

if (cmd === "list" || cmd === "doctor") {
  if (cmd === "doctor") {
    const h = await ensureDaemon();
    out(`daemon: ${h?.ok ? "OK http://" + HOST + ":" + PORT + " pid=" + h.pid : "FAIL"}`);
    if (h?.ok) out(`队列: ${h.queue}  执行中: ${h.busy ? h.currentTool || "是" : "否"}`);
  }
  let tools = null;
  const r = await httpReq("GET", "/tools").catch(() => null);
  tools = r?.json?.tools || null;
  if (!tools) {
    const hh = await ensureDaemon();
    if (hh?.ok) { const r2 = await httpReq("GET", "/tools").catch(() => null); tools = r2?.json?.tools || null; }
  }
  if (!tools) fail("无法获取工具列表（daemon 与引擎都不可用）");
  out(`共 ${tools.length} 个工具:`);
  for (const t of tools) {
    const props = t.inputSchema?.properties || {};
    const req = t.inputSchema?.required || [];
    out(`- ${t.name}(${Object.keys(props).map((k) => (req.includes(k) ? k : k + "?")).join(", ")})  ${(t.description || "").split("\n")[0].slice(0, 80)}`);
  }
  process.exit(0);
}

/* 其余: 工具名 + 参数 + 可选图片路径 */
let args = {};
let imgPath = null;
const rest = argv.slice(1);
function readStdinJson() {
  return new Promise((res) => {
    const chunks = [];
    process.stdin.on("data", (d) => chunks.push(d));
    process.stdin.on("end", () => {
      const s = Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "").trim();
      if (!s) return res({});
      try { res(JSON.parse(s)); } catch (e) { fail("stdin JSON 解析失败: " + e.message); }
    });
  });
}

for (const a of rest) {
  const s = a.trim();
  if (s === "-") args = await readStdinJson();
  else if (s.startsWith("@")) {
    const p = s.slice(1);
    try { args = JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, "")); }
    catch (e) { fail(`参数文件读取/解析失败 (${p}): ${e.message}`); }
  } else if (s.startsWith("{")) {
    try { args = JSON.parse(s); } catch (e) { fail("参数 JSON 解析失败: " + e.message); }
  } else if (s) imgPath = s;
}

/* batch: 多步原子执行（整批抢占队列，中间不会被别的客户端插进来） */
if (cmd === "batch") {
  let spec = {};
  for (const a of rest) {
    const s = a.trim();
    if (s === "-") spec = await readStdinJson();
    else if (s.startsWith("@")) {
      try { spec = JSON.parse(readFileSync(s.slice(1), "utf8").replace(/^\uFEFF/, "")); }
      catch (e) { fail("批次文件读取/解析失败: " + e.message); }
    } else if (s.startsWith("[")) {
      try { spec = JSON.parse(s); } catch (e) { fail("批次 JSON 解析失败: " + e.message); }
    } else if (s) imgPath = s;
  }
  const calls = Array.isArray(spec) ? spec : spec.calls;
  if (!Array.isArray(calls) || !calls.length) fail("batch 需要 [{name,args}, ...] 或 {calls:[...]}");

  await ensureDaemon();
  let res;
  try {
    res = await httpReq("POST", "/batch", { calls, atomic: spec.atomic !== false }, TIMEOUT_MS * Math.max(1, calls.length) + 10000);
  } catch (e) { fail("BATCH_FAILED: " + e.message); }
  const body = res.json || {};
  if (!body.results) fail("BATCH_ERROR: " + (body.error || "无返回"));

  let i = 0, bad = 0;
  for (const st of body.results) {
    const nm = calls[i]?.name || "?";
    if (!st.ok) { bad++; out(`[${i + 1}/${calls.length}] ${nm} FAIL (${st.ms}ms) ${st.error || ""}`); }
    else {
      const texts = (st.content || []).filter((c) => c.type === "text").map((c) => c.text);
      out(`[${i + 1}/${calls.length}] ${nm} OK (${st.ms}ms)${texts.length ? " " + texts.join(" ").slice(0, 120) : ""}`);
      for (const c of st.content || []) {
        if (c.type === "image" && c.data) {
          const p = resolve(imgPath || join(tmpdir(), "keypilot", `batch-${i + 1}-${Date.now()}.png`));
          mkdirSync(dirname(p), { recursive: true });
          writeFileSync(p, Buffer.from(c.data, "base64"));
          out("IMAGE_SAVED: " + p);
        }
      }
    }
    i++;
  }
  out(`批次完成: ${body.results.length}/${calls.length} 步，失败 ${bad}，总耗时 ${body.ms}ms`);
  process.exit(bad ? 1 : 0);
}

const r = await callTool(argv[0], args);
if (!r.ok) fail("TOOL_ERROR: " + r.error + (r.via === "daemon" ? "" : ` [${r.via}]`));

let printed = false;
for (const c of r.content || []) {
  if (c.type === "text" && c.text) { out(c.text); printed = true; }
  else if (c.type === "image" && c.data) {
    const p = resolve(imgPath || join(tmpdir(), "keypilot", `${argv[0]}-${Date.now()}.png`));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, Buffer.from(c.data, "base64"));
    out("IMAGE_SAVED: " + p);
    printed = true;
  }
}
if (!printed) out("OK (无返回内容)");
process.exit(0);
