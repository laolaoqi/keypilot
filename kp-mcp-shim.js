#!/usr/bin/env node
// KeyPilot 键鼠代驾 — Copyright (C) 2026 刘立齐. All rights reserved.
// 版权所有，保留一切权利。未经书面许可，不得复制、修改、分发或商用。
// 完整条款见同目录 LICENSE。

/**
 * KeyPilot · 键鼠代驾 — MCP 桥（让 WorkBuddy / OpenClaw 等 MCP 客户端共用同一条队列）
 *
 * 作用：把标准 MCP stdio 协议原样转给 kp-daemon（127.0.0.1:47821），
 * 于是所有客户端的键鼠动作都排进同一个 FIFO 队列、同一时刻只有一个在执行——不再互相插队。
 *
 * MCP 客户端配置示例（~/.workbuddy/mcp.json 或 ~/.openclaw/openclaw.json）：
 *   "keypilot": { "command": "node",
 *                 "args": ["C:\\Users\\Administrator\\Doubao\\skills\\keypilot\\kp-mcp-shim.js"] }
 *
 * 不配置也能用：kp.ps1 / kp.js 一样走这条队列，只是无法覆盖那些绕过队列直连引擎的老配置。
 */
import http from "node:http";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DAEMON = join(HERE, "kp-daemon.js");
const HOST = process.env.KP_HOST || "127.0.0.1";
const PORT = Number(process.env.KP_PORT || 47821);
const TOKEN = process.env.KP_TOKEN || "";

function httpReq(method, path, body, timeoutMs = 300000) {
  return new Promise((res, rej) => {
    const data = body ? Buffer.from(JSON.stringify(body), "utf8") : null;
    const headers = data ? { "content-type": "application/json", "content-length": data.length } : {};
    if (TOKEN) headers["x-kp-token"] = TOKEN;
    const req = http.request(
      { host: HOST, port: PORT, path, method, timeout: timeoutMs, headers },
      (r) => {
        const ch = [];
        r.on("data", (d) => ch.push(d));
        r.on("end", () => {
          try { res(JSON.parse(Buffer.concat(ch).toString("utf8"))); }
          catch { res(null); }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("daemon 超时")));
    req.on("error", rej);
    if (data) req.write(data);
    req.end();
  });
}

async function ensureDaemon() {
  try { const h = await httpReq("GET", "/health", null, 1500); if (h?.ok) return true; } catch {}
  try {
    const c = spawn(process.execPath, [DAEMON], { detached: true, stdio: "ignore", windowsHide: true });
    c.unref();
  } catch {}
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try { const h = await httpReq("GET", "/health", null, 1500); if (h?.ok) return true; } catch {}
  }
  return false;
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function handle(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (method === "initialize") {
    return {
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "keypilot", version: "1.0.0-doubao" },
      },
    };
  }

  if (method === "notifications/initialized" || isNotification) return null;
  if (method === "ping") return { jsonrpc: "2.0", id, result: {} };

  if (method === "tools/list") {
    await ensureDaemon();
    const r = await httpReq("GET", "/tools").catch(() => null);
    const tools = r?.tools || [];
    return { jsonrpc: "2.0", id, result: { tools } };
  }

  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments || {};
    await ensureDaemon();
    try {
      const r = await httpReq("POST", "/call", { name, arguments: args });
      if (!r) throw new Error("daemon 无响应");
      if (r.ok) return { jsonrpc: "2.0", id, result: { content: r.content || [] } };
      return {
        jsonrpc: "2.0", id,
        result: { isError: true, content: [{ type: "text", text: String(r.error || "执行失败") }] },
      };
    } catch (e) {
      return {
        jsonrpc: "2.0", id,
        result: { isError: true, content: [{ type: "text", text: "daemon 不可用: " + e.message }] },
      };
    }
  }

  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
}

/* ---------------- stdio 主循环 ---------------- */
let buf = "";
let pending = 0;
let ended = false;
const maybeExit = () => { if (ended && pending === 0) setTimeout(() => process.exit(0), 30); };

process.stdin.setEncoding("utf8");
process.stdin.on("data", async (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    pending++;
    try {
      const out = await handle(msg);
      if (out) send(out);
    } catch (e) {
      if (msg.id != null) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(e.message || e) } });
    } finally {
      pending--;
      maybeExit();
    }
  }
});
process.stdin.on("end", () => { ended = true; maybeExit(); });
