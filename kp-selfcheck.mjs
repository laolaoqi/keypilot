import { execFileSync } from "child_process";
const cwd = "C:/Users/Administrator/Doubao/skills/keypilot";
const kp = (name, args = {}) => {
  const out = execFileSync("node", ["kp.js", name, JSON.stringify(args)], { cwd, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
  const line = out.trim().split("\n").pop();
  try { return JSON.parse(line); } catch { return { raw: line.slice(0, 120) }; }
};
const t = (f) => { const s = Date.now(); const r = f(); return { ms: Date.now() - s, r }; };
const rows = [];
let x;

// 先确保有个活窗口可测
kp("open_application", { application: "notepad" });
await new Promise((r) => setTimeout(r, 2500));

x = t(() => kp("get_ui_tree", { window: "Notepad", max: 10 }));
rows.push(["get_ui_tree", x.ms + "ms", x.r.ok ? `${x.r.total} 个控件` : "失败"]);

x = t(() => kp("click_element", { name: "Add New Tab", window: "Notepad" }));
rows.push(["click_element(Invoke)", x.ms + "ms", x.r.ok ? (x.r.invoked ? "Invoke，未动鼠标" : "坐标点击") : (x.r.error || "失败")]);

x = t(() => kp("click_element", { name: "Text editor", window: "Notepad" }));
rows.push(["click_element(坐标)", x.ms + "ms", x.r.ok ? `scale=${x.r.scale?.sx} 点击(${x.r.cx},${x.r.cy})` : (x.r.error || "失败")]);

x = t(() => kp("screen_frame", { scale: 0.4 }));
rows.push(["screen_frame", x.ms + "ms", x.r.ok ? `${x.r.width}x${x.r.height}` : "失败"]);

x = t(() => kp("wait_for_change", { window: "Notepad", timeoutMs: 600 }));
rows.push(["wait_for_change(超时)", x.ms + "ms", x.r.ok ? `changed=${x.r.changed}` : "失败"]);

x = t(() => kp("watch_start", { window: "Notepad", intervalMs: 600 }));
rows.push(["watch_start", x.ms + "ms", x.r.ok ? "后台监视已开" : "失败"]);

x = t(() => kp("watch_poll", { since: 0 }));
const p1 = x.r;
rows.push(["watch_poll", x.ms + "ms", p1.ok ? `seq=${p1.seq} 采样=${p1.samples}` : "失败"]);

// 制造一次变化，看监视有没有记上
kp("click_element", { name: "Add New Tab", window: "Notepad" });
await new Promise((r) => setTimeout(r, 2000));
x = t(() => kp("watch_poll", { since: p1.seq }));
const p2 = x.r;
rows.push(["watch_poll(增量)", x.ms + "ms", p2.ok ? `新事件 ${p2.events?.length ?? 0} 条` : "失败"]);

x = t(() => kp("watch_stop", {}));
rows.push(["watch_stop", x.ms + "ms", x.r.ok ? `采样 ${x.r.samples} 次 / 错 ${x.r.errors}` : "失败"]);

x = t(() => kp("cursor_position"));
rows.push(["cursor_position", x.ms + "ms", `(${x.r.x},${x.r.y})`]);

console.log("工具 | 耗时 | 结果");
console.log("---|---|---");
for (const r of rows) console.log(r.join(" | "));
