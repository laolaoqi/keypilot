# KeyPilot 键鼠代驾

> 让 AI 有手，但日常不抢你的手。

Windows 本机键鼠自动化服务。把一次点击、一段输入、一次跨软件流程变成 AI 可直接调用的原子能力，作用于**任何没有 API 的软件**。

**Copyright (C) 2026 刘立齐. All rights reserved.**
本项目为专有软件，完整条款见 [LICENSE](./LICENSE)。未经书面许可不得复制、修改、分发或商用。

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

## 能力：25 个原子工具

**看见**
`screenshot` `zoom` `screen_frame` `get_ui_tree` `wait_for_change` `watch_start` `watch_stop` `watch_poll`

**动手**
`mouse_move` `left_click` `right_click` `double_click` `left_click_drag` `scroll` `type` `key` `hold_key`

**环境**
`cursor_position` `list_running_applications` `get_frontmost_application` `open_application` `list_displays` `read_clipboard` `write_clipboard`

**精准**
`click_element`（走 UIA 调用通道，不移动鼠标）

---

## 人机共存三层规矩

1. **虚拟光标** — 屏幕上出现 28×28 蓝色箭头，标出 AI 要点哪里。点击穿透、不抢焦点、不进任务栏。
2. **借用即归还** — 必须动真鼠标的动作，结束时把光标放回原位（实测位移 0）。
3. **你一动它就让** — 你操作键鼠时，AI 动作等 1.5 秒还等不到就作废；排队超过 8 秒的旧指令直接丢弃。

---

## 安装

```powershell
npm install -g keypilot-doubao
```

要求：Windows 10/11、Node.js 20+。

验证：

```powershell
keypilot doctor
keypilot list
```

---

## 用法

```powershell
keypilot daemon start          # 启动本地服务（127.0.0.1:47821）
keypilot daemon status
keypilot cursor_position
keypilot left_click '{"coordinate":{"x":800,"y":450}}'
keypilot type '{"text":"hello"}'
keypilot screenshot D:\tmp\now.png
```

参数含中文或长文本时，走 UTF-8 文件传参更稳：

```powershell
keypilot type @args.json
```

完整参数与失败处理见 [SKILL.md](./SKILL.md)。

---

## 需要管理员权限时

```powershell
powershell -ExecutionPolicy Bypass -File "$(npm root -g)\keypilot-doubao\raise-admin.ps1"
```

计划任务开机自启：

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

---

## 版权与第三方

- 本项目原创部分（kp.js、kp-daemon.js、kp-perceive.js、kp-ghost.*、kp-mcp-shim.js 及文档）：**© 2026 刘立齐，保留所有权利**。
- `engine/` 目录源自 [hiphopanda/windows-computer-use-mcp](https://github.com/hiphopanda/windows-computer-use-mcp)，适用 MIT 许可证，其原始版权声明完整保留。

---

## 免责

本软件按"原样"提供，不附带任何担保。它能真实控制鼠标键盘，请自行评估使用场景与风险，不得用于侵犯他人权益、规避安全机制或违反法律法规的用途。
