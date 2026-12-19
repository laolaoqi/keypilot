// KeyPilot — Bun -> Node compatibility shim
// Upstream engine (windows-computer-use-mcp, MIT) targets Bun runtime.
// This shim maps the 5 Bun APIs it uses onto Node 20+ built-ins, so
// KeyPilot runs on plain node.exe with zero Bun install and zero native modules.
import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { readFile, access } from "node:fs/promises";
import { createRequire } from "node:module";

globalThis.__kpRequire = createRequire(import.meta.url);

function emptyWebStream() {
  return new ReadableStream({ start(c) { c.close(); } });
}
function toWeb(stream) {
  if (!stream) return emptyWebStream();
  return Readable.toWeb(stream);
}

globalThis.Bun = {
  spawnSync(argv, opts = {}) {
    const r = nodeSpawnSync(argv[0], argv.slice(1), {
      encoding: "utf8",
      windowsHide: true,
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    });
    return {
      exitCode: r.status ?? (r.error ? 1 : 0),
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
    };
  },

  spawn(argv, opts = {}) {
    const child = nodeSpawn(argv[0], argv.slice(1), {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    });
    const exited = new Promise((resolve) => {
      child.on("close", (code) => resolve(code ?? 0));
      child.on("error", () => resolve(1));
    });
    return {
      stdout: toWeb(child.stdout),
      stderr: toWeb(child.stderr),
      exited,
      pid: child.pid,
      kill: () => child.kill(),
    };
  },

  file(path) {
    return {
      arrayBuffer: async () => {
        const b = await readFile(path);
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
      text: async () => readFile(path, "utf8"),
      exists: async () => {
        try { await access(path); return true; } catch { return false; }
      },
    };
  },
};

/* ------------------------------------------------------------------
 * 常驻 PowerShell 通道（KeyPilot 豆包版新增，可用 KP_PS_HOST=0 关闭）
 * 原引擎每个动作都起一次 pwsh（~900ms 启动 + ~500ms Add-Type），吞吐被压在 1 次/秒。
 * 这里改成：启动一次 pwsh，脚本以 Base64 单行投递 + 哨兵回收输出，单动作降到个位数毫秒。
 * 语义保持与原 powershell() 一致：返回 stdout 文本（已 trim），失败抛错。
 * ------------------------------------------------------------------ */
class PsHost {
  constructor() {
    this.child = null;
    this.buf = "";
    this.seq = 0;
    this.waiters = new Map();
    this.chain = Promise.resolve();
    this.psCmd = null;
    this.started = null;
    this.restarts = 0;
    this.execCount = 0;
  }

  _find() {
    if (this.psCmd) return this.psCmd;
    try {
      const r = nodeSpawnSync("pwsh", ["--version"], { encoding: "utf8", windowsHide: true });
      if (r.status === 0) { this.psCmd = "pwsh"; return this.psCmd; }
    } catch {}
    this.psCmd = "powershell";
    return this.psCmd;
  }

  start() {
    if (this.started) return this.started;
    this.started = new Promise((resolve, reject) => {
      const ps = this._find();
      const child = nodeSpawn(ps, ["-NoProfile", "-NonInteractive", "-Command", "-"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.child = child;
      this.buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d) => this._onData(d));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", () => {});
      child.on("error", (e) => { this._down(e); reject(e); });
      child.on("close", () => { this._down(new Error("常驻 PowerShell 退出")); });
      // 初始化：输出编码 + Add-Type 幂等包装（同名类型重复编译不再中断；真编译错误仍会因找不到类型而暴露）
      child.stdin.write(
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8;" +
        "function global:Add-Type{ try { Microsoft.PowerShell.Utility\\Add-Type @args -ErrorAction Stop } catch { " +
        "if ($_.Exception.Message -notmatch 'already exists|Compilation errors occurred') { throw } } };" +
        "Write-Output \"__KP_READY__\"\n"
      );
      const t = setTimeout(() => reject(new Error("常驻 PowerShell 启动超时")), 15000);
      const check = () => {
        if (this.buf.includes("__KP_READY__")) {
          clearTimeout(t);
          this.buf = this.buf.slice(this.buf.indexOf("__KP_READY__") + "__KP_READY__".length);
          resolve(true);
        } else setTimeout(check, 30);
      };
      check();
    }).catch((e) => { this.started = null; throw e; });
    return this.started;
  }

  _down(err) {
    const wasUp = !!this.child;
    this.child = null;
    this.started = null;
    for (const [, w] of this.waiters) { clearTimeout(w.timer); w.reject(Object.assign(err, { hostDown: true, wasUp })); }
    this.waiters.clear();
  }

  _onData(chunk) {
    this.buf += chunk;
    for (const [id, w] of this.waiters) {
      const marker = `__KP_END_${id}__`;
      const i = this.buf.indexOf(marker);
      if (i < 0) continue;
      const text = this.buf.slice(0, i).replace(/\r?\n$/, "").trim();
      this.buf = this.buf.slice(i + marker.length).replace(/^\r?\n/, "");
      clearTimeout(w.timer);
      this.waiters.delete(id);
      const errMark = text.match(/__KP_ERR__([\s\S]*)$/);
      if (errMark) w.reject(new Error(errMark[1].trim() || "PowerShell 执行失败"));
      else w.resolve(text);
      break;
    }
  }

  _execOne(script, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const b64 = Buffer.from(String(script), "utf8").toString("base64");
      const line =
        `try { $__s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); & ([ScriptBlock]::Create($__s)) } ` +
        `catch { Write-Output ("__KP_ERR__"+$_.Exception.Message) }; Write-Output "__KP_END_${id}__"\n`;
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        try { this.child?.kill(); } catch {}
        this._down(new Error(`PowerShell 执行超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      this.waiters.set(id, { resolve, reject, timer });
      try { this.child.stdin.write(line); }
      catch (e) { clearTimeout(timer); this.waiters.delete(id); this._down(e); }
    });
  }

  /** 串行执行一段 PowerShell 脚本（同一时刻只有一条在跑） */
  exec(script, timeoutMs = 120000) {
    const run = async () => {
      await this.start();
      this.execCount++;
      return this._execOne(script, timeoutMs);
    };
    const p = this.chain.then(run, run);
    this.chain = p.then(() => {}, () => {});
    return p;
  }

  stop() { try { this.child?.kill(); } catch {} }
}

globalThis.__kpPsHost = process.env.KP_PS_HOST === "0" ? null : new PsHost();
process.on("exit", () => globalThis.__kpPsHost?.stop());

