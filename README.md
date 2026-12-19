# KeyPilot 键鼠代驾

> 让 AI 有手，但日常不抢你的手。

Windows 本机键鼠自动化服务。把一次点击、一段输入、一次跨软件流程变成 AI 可直接调用的原子能力，作用于**任何没有 API 的软件**——老 OA、财务系统、桌面客户端、内网后台。

**Copyright (C) 2026 刘立齐 (LIU Liqi). All rights reserved.**
本项目为专有软件，完整条款见 [LICENSE](./LICENSE)。任何人可从本仓库免费下载安装自用，禁止另行分发安装包或对外分发修改版。

---

## 它解决什么

| 方案 | 覆盖范围 | 弱点 |
|---|---|---|
| API 集成 | 只有开放接口的系统 | 老 OA、财务系统、桌面客户端进不去 |
| 传统 RPA | 固定流程 | 界面一变就崩，不会看情况决定 |
| 截图猜像素 | 通用但脆 | 分辨率一变就点歪，慢且贵 |
| **KeyPilot** | 任何能看见的界面 | 一台机器只有一个真指针 |

它读 Windows UIA 界面树定位控件（不是猜坐标），必要时驱动真实键鼠，并且懂得给人让路。

---

## 三步上手

**前提**：Windows 10 / 11，Node.js 20 以上（`node -v` 能出版本号）。

### 1. 安装

选一条你能连通的：

```powershell
# 主通道（GitHub Release）
npm install -g https://github.com/laolaoqi/keypilot/releases/download/v1.0.0/keypilot-doubao-1.0.0.tgz

# 国内镜像（GitHub 下载超时就用这条）
npm install -g https://cdn.jsdelivr.net/gh/laolaoqi/keypilot@main/pkg/keypilot-doubao-1.0.0.tgz
```

### 2. 自检

```powershell
keypilot list
keypilot daemon status
```

`list` 能列出 25 个工具就说明装好了。

### 3. 试一下

```powershell
keypilot cursor_position
keypilot screenshot D:\tmp\now.png
keypilot left_click '{"coordinate":{"x":800,"y":450}}'
```

> **坐标规则**：传入坐标要按系统缩放比换算。你的屏幕缩放若是 125%，传入值 = 逻辑坐标 ÷ 1.25；缩放 225% 就除以 2.25。传错了点击会落在屏幕外。

---

## 接入 AI 客户端

KeyPilot 通过 MCP 协议对外提供工具，任何支持 stdio MCP 的客户端都能接（豆包工作、WorkBuddy、Claude Desktop 等）。

先拿到桥接脚本的绝对路径：

```powershell
"$(npm root -g)\keypilot-doubao\kp-mcp-shim.js"
```

把返回的路径填进客户端的 MCP 配置：

```json
{
  "mcpServers": {
    "keypilot": {
      "command": "node",
      "args": ["C:\\Users\\你的用户名\\AppData\\Roaming\\npm\\node_modules\\keypilot-doubao\\kp-mcp-shim.js"]
    }
  }
}
```

配好后重启客户端，模型就能调用键鼠工具了。

---

## 能力：25 个原子工具

**看见**
`screenshot` `zoom` `screen_frame` `get_ui_tree` `wait_for_change` `watch_start` `watch_stop` `watch_poll`

**动手**
`mouse_move` `left_click` `right_click` `double_click` `left_click_drag` `scroll` `type` `key` `hold_key`

**环境**
`cursor_position` `list_running_applications` `get_frontmost_application` `open_application` `list_displays` `read_clipboard` `write_clipboard`

**精准**
`click_element`（走 UIA 调用通道，不移动鼠标）

参数含中文或长文本时，走 UTF-8 文件传参更稳：

```powershell
keypilot type @args.json
```

完整参数与失败处理见 [SKILL.md](./SKILL.md)。

---

## 人机共存三层规矩

1. **虚拟光标** — 屏幕上出现 28×28 蓝色箭头，标出 AI 要点哪里。点击穿透、不抢焦点、不进任务栏。
2. **借用即归还** — 必须动真鼠标的动作，结束时把光标放回原位（实测位移 0）。
3. **你一动它就让** — 你操作键鼠时，AI 动作等 1.5 秒还等不到就作废；排队超过 8 秒的旧指令直接丢弃。

它不会在你打字时偷偷抢焦点。

---

## 需要管理员权限时

有些系统级对话框（UAC、安装向导、任务管理器）普通权限进不去：

```powershell
powershell -ExecutionPolicy Bypass -File "$(npm root -g)\keypilot-doubao\raise-admin.ps1"
```

计划任务开机自启（守护进程常驻，免每次手动启动）：

```powershell
powershell -ExecutionPolicy Bypass -File "$(npm root -g)\keypilot-doubao\install-autostart.ps1"
```

---

## 性能（本机实测）

| 指标 | 数值 |
|---|---|
| 单步轻动作 | 20–90 ms |
| 200 并发批量 | 829 ms（约 240 次/秒） |
| 结构点击 | 226–443 ms（鼠标不动） |
| 队列上限 | 1000 |

完整测试方法与已知限制见 [功能自测与评测报告](https://lqirs3m3ll.doubao.link/app/app_17m9hvqak3f)。

---

## 隐私

**不联网、不采集、不上传。** 守护进程只监听 `127.0.0.1:47821`，截屏与界面数据仅在本机内存和临时目录处理，无账号、无遥测。

完整条款见 [隐私政策](https://lqirs3m3ll.doubao.link/app/app_17m9k5bstzy)。

---

## 适合谁 / 不适合谁

**适合**
- 每天要在没有接口的老系统里手工录数据的人
- 想把重复点击、复制粘贴、批量填表交给 AI 的办公场景
- 想给自己的 Agent 加一双"手"的开发者

**不适合**
- 要求毫秒级确定性的高频交易执行
- 需要在一台机器上让多个 Agent 各用各的物理鼠标（物理上不存在多指针，KeyPilot 走队列串行）
- macOS / Linux（本项目只支持 Windows）

---

## 版权与第三方

- 本项目原创部分（kp.js、kp-daemon.js、kp-perceive.js、kp-ghost.*、kp-mcp-shim.js 及全部文档）：**© 2026 刘立齐，保留所有权利**。
- `engine/` 目录源自 [hiphopanda/windows-computer-use-mcp](https://github.com/hiphopanda/windows-computer-use-mcp)，适用 MIT 许可证，其原始版权声明完整保留。

---

## 免责

本软件按"原样"提供，不附带任何担保。它能真实控制鼠标键盘，请自行评估使用场景与风险，不得用于侵犯他人权益、规避安全机制或违反法律法规的用途。
