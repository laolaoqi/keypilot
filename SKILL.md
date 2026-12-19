---
name: keypilot
description: 键鼠代驾 KeyPilot — 在本机（Windows）用命令行真实操控鼠标键盘，支持全屏/区域截屏、点击拖拽滚动、键入文字与快捷键、剪贴板读写、列出并启动应用、读取前台窗口和显示器。所有调用走单例队列串行执行，检测到人在用键鼠会自动让行，多客户端/多 Agent 同时调用不会互相插队。仅 Windows 可用。
---

# KeyPilot · 键鼠代驾（豆包版 v3，带界面感知）

一条命令操控本机键鼠。核心是**单例调度服务 + 常驻引擎 + 人手让路**：几十上百个请求可以同时打进来排队，任何时刻只有一个动作真正执行，用户一碰鼠标键盘就自动让行。

## 架构

```
调用方（豆包 Skill / WorkBuddy MCP / 脚本）
   → kp.ps1 / kp.js / kp-mcp-shim.js
   → kp-daemon   单例 HTTP 服务 127.0.0.1:47821，FIFO 队列 + 人手检测
   → engine      常驻引擎进程（MCP stdio 复用，不再每次重启）
   → 常驻 PowerShell 通道（启动一次，脚本 Base64 投递 + 哨兵回收）
   → 真实鼠标键盘 / 屏幕 / 剪贴板
```

**四层保证不打架**：① 单例 daemon（端口被占即退出，不抢）；② 全局 FIFO 队列（同一时刻只有一个动作）；③ 原子批次（`/batch` 整批占队列，多步操作中间不会被别人插进来）；④ 人手让路（检测到真人输入就等，超时才报错交还）。

## 快速开始

```powershell
$KP = "C:\Users\Administrator\Doubao\skills\keypilot\kp.ps1"

& $KP doctor                                    # daemon + 工具自检
& $KP stats                                     # 队列/耗时/让路次数
& $KP screenshot D:\tmp\now.png                 # 截图 → 落盘 → 打印 IMAGE_SAVED 路径
& $KP left_click '{"coordinate":{"x":800,"y":450}}'
& $KP write_clipboard '{"text":"中文长文本"}'   # 再 key ctrl+v
& $KP batch @steps.json                         # 多步原子执行（推荐）
```

格式：`kp.ps1 <工具名|命令> '<JSON参数>' [图片输出路径]`。中文参数一律走 `kp.ps1`（它把 JSON 先写 UTF-8 文件再传，避免 cmd 转 ANSI 乱码）。

## 命令

| 命令 | 作用 |
|---|---|
| `kp list` | 列 18 个工具及参数 |
| `kp doctor` | daemon 状态 + 显示器/光标自检 |
| `kp stats` | 队列深度、执行中、累计/成功/失败、平均与最大耗时、让路次数 |
| `kp daemon start\|stop\|status` | 启停/查看单例服务（不启也行，调用时自动拉起） |
| `kp batch @file.json` | 多步原子执行，格式 `[{"name":"mouse_move","args":{...}}, ...]`；`{"calls":[...],"atomic":false}` 可改成遇错继续 |

## 18 个工具（已按引擎真实 schema 核对）

| 工具 | 参数 | 说明 |
|---|---|---|
| `screenshot` | `display_id?` | 全屏截图，返回 base64 PNG（CLI 已转存文件） |
| `zoom` | `region:{x,y,width,height}` **必填** | 区域截图 |
| `mouse_move` | `coordinate:{x,y}` **必填** | 移动光标（SetCursorPos，精确） |
| `left_click` | `coordinate?`, `count?`(1/2/3) | 左键点击 |
| `right_click` / `double_click` | `coordinate?` | 右键 / 双击 |
| `left_click_drag` | `coordinate` **必填**, `start_coordinate?` | 拖拽 |
| `scroll` | `coordinate`、`scroll_direction`(up/down/left/right)、`scroll_amount`(正整数) **三项必填** | 滚轮 |
| `type` | `text` **必填** | 逐字符键入（中文走剪贴板） |
| `key` | `text` **必填** | 组合键 `ctrl+c` / `alt+f4` / `enter` |
| `hold_key` | `text`, `duration`(**毫秒**) **必填** | 长按 |
| `cursor_position` | 无 | 当前光标 {x,y} |
| `list_running_applications` | 无 | 有窗口的进程 |
| `get_frontmost_application` | 无 | 前台窗口 {pid,name,displayName,hasWindow} |
| `open_application` | `application` **必填** | 应用名或完整路径 |
| `list_displays` | 无 | 显示器列表（本机两块：主屏 1440×960，副屏 x=-1080 起 1080×1920 竖屏） |
| `read_clipboard` / `write_clipboard` | 写时 `text` **必填** | 剪贴板文本 |

坐标是整数像素、以主显示器左上角为原点；副屏在左侧，x 为负值。多屏先 `list_displays` 取 `bounds`。

## 4 个感知工具（不截图，直接读界面结构）

引擎那 18 个是"手"，这 4 个是"眼睛"。它们走独立的 PowerShell 常驻通道，**不进动作队列**，所以看屏幕不会把点击输入堵住。

| 工具 | 参数 | 说明 | 实测 |
|---|---|---|---|
| `get_ui_tree` | `window?`(标题关键字)、`max?`(默认 40)、`visibleOnly?`(默认 true)、`onlyClickable?` | 读窗口的控件树：名字/角色/坐标/是否可用/是否在屏外。**比截图快，token 少 10 倍** | 首次 1300ms，之后约 240ms；记事本 35 个控件 |
| `click_element` | `name` **必填**、`window?`、`fuzzy?`(默认 true)、`all?` | 按控件名字点击，不用猜坐标。能 Invoke 的直接触发，**不移动鼠标、不打扰用户**；不能 Invoke 的自动换算坐标后点 | Invoke 路径 <100ms |
| `wait_for_change` | `window?`、`timeoutMs?`(默认 5000)、`intervalMs?`(默认 200) | 等界面真的变了才返回，替代固定 sleep。返回新增/消失的控件摘要 | 计算器点按钮 → 2252ms 捕获到 `Display is 7 → 78` |
| `screen_frame` | `scale?`(默认 1)、`quality?`、`path?` | 整屏抓一帧落盘成 jpg，返回绝对路径。要"看画面"时用它，比 screenshot 的 base64 轻 | ~600ms，2552×2181 |

**坐标换算（本机 225% 缩放，必须知道）**：UIA 报的是**物理像素**（桌面 3240×2160），引擎的 `left_click`/`mouse_move` 用的是**逻辑坐标**（1440×960）。差值 2.25 倍。`click_element` 内部已自动换算（比例 = 桌面物理宽 / 引擎主屏逻辑宽，量一次缓存），console 输出里的 `scale` 字段能核对。**手动截图量坐标再点击时，记得先除以 2.25。**

**典型循环（比截图省 10 倍 token）**：
```powershell
kp get_ui_tree '{"window":"Notepad","max":20}'      # 看有什么
kp click_element '{"name":"Done","window":"Notepad"}'  # 按名字点
kp type '{"text":"hello"}'                          # 键盘
kp wait_for_change '{"window":"Notepad","timeoutMs":3000}'  # 等界面反应
```
只有需要看颜色/图片/渲染结果时才 `screen_frame` 或 `zoom`。

## 常驻监视：屏幕一变就记账（3 个 watch 工具）

`wait_for_change` 是"我在这儿盯着等"，会占一个调用；`watch_*` 是"后台一直盯，我随时来拉"。适合等长任务（编译、下载、渲染、批量导出），期间还能干别的。

| 工具 | 参数 | 说明 |
|---|---|---|
| `watch_start` | `window?`、`intervalMs?`(300~5000，默认 800) | 开后台监视线程，每 interval 采一次界面签名 |
| `watch_poll` | `since?` | 拉事件（只返回 seq 大于 since 的增量） |
| `watch_stop` | 无 | 关掉，返回采样次数、错误数 |

事件长这样（实测：连点两次"新建标签"）：
```
seq2 change  38 → 40 控件
seq3 change  40 → 42 控件
```

- 签名 = 窗口标题 + 控件数 + 前 120 个控件的 `名字|类型` 哈希。**只认结构变化，不抓图**，所以一帧都不存、不吃显存。
- 事件缓冲 300 条，环形覆盖。`seq` 单调递增，用它做增量游标就够。
- 开销：600ms 间隔实测 8 次采样 / 6.6 秒，0 错误；单次采样约 200ms（一个 PowerShell 常驻通道）。
- 三个 watch 工具在 daemon 内存里直接算，**不进任何队列**，永远不会被动作堵住。



## 性能（2026-12-19 实测，16 线程 / 31GB）

| 场景 | 逐次起进程（原版） | 常驻通道（本版） |
|---|---|---|
| 单次轻量动作 | ~1400 ms | 20–90 ms |
| 200 并发读操作 | 无法承载（约 1 次/秒） | 829 ms 全部完成，约 240 次/秒 |
| 50 并发 2 步原子批次 | — | 3.1 s 全部成功 |
| 全量自检 | — | 20/20 PASS |

## 人手让路（KP_HUMAN_GUARD，默认开）

- 每 250 ms 用 `GetLastInputInfo` 采样"距上次输入多少毫秒"；
- 输入类动作（点击/键入/移动/滚动/开应用）执行前，若**真人正在用键鼠**（空闲 < 500 ms）就等，最多等 20 s，超时报错交还：`用户正在使用键鼠，已让行 Ns 仍未空闲，任务交还`；
- 自己刚动过的 700 ms 内不算"人占用"，避免自我阻塞；
- 读操作（截图/查询）不拦；`kp stats` 里能看到让路次数；环境变量 `KP_HUMAN_GUARD=0` 可关闭。

## 让 WorkBuddy / OpenClaw 也走同一条队列

`kp-mcp-shim.js` 是标准 MCP 桥，把上游 MCP 客户端的请求转给 daemon。改配置（改前先备份）：

```json
"keypilot": {
  "command": "node",
  "args": ["C:\\Users\\Administrator\\Doubao\\skills\\keypilot\\kp-mcp-shim.js"]
}
```

- WorkBuddy：`~/.workbuddy/mcp.json` → `mcpServers.keypilot`
- OpenClaw：`~/.openclaw/openclaw.json` → `mcp.servers.keypilot`

改完重启对应网关才热加载。**不接桥也不会打架**（各自动作仍被让路机制约束），但接了才是严格同一条队。

## 关于"同时多个键鼠"

同一台 Windows 同一个桌面**只有一个物理光标和一个键盘焦点**，操作系统层面不存在"再给我一套鼠标键盘"。所以：

| 方案 | 能不能真正同时 | 代价 |
|---|---|---|
| 本机单桌面 + 让路 | 不能同时动，但互不踩（已实现） | 零成本 |
| **另一台机器 / 那台机器上的虚拟机（现采用：远程 daemon）** | **能，各有一套路键鼠** | 需在那台机器装一次、局域网可达、要 token |
| 第二个 Windows 本地会话（切换用户） | 能开，但同一时刻只有一个会话有画面，看不见的那个会话截图基本全黑，等于瞎操作 | 不建议（本机 Win11 专业版单会话） |
| Windows Server 多会话（远程桌面会话主机） | 能，2 个管理会话免费，内存只多几十 MB | 要换系统或买小主机；本机是 Win11 专业版 SKU=48，开不出来 |
| Windows 多虚拟桌面（任务视图） | 不行，输入仍进同一个桌面 | — |

要"你干你的、我干我的"，只有第四条路成立。**本机开 VM 已取证否决**（可用内存仅 2.2GB、已提交 35.5GB、进程未提权），Linux 跑不了（Windows API 专用）。

## 和 Skydive 的关系（别混）

| | Skydive（OpenAI，2026-12-15 发布） | KeyPilot |
|---|---|---|
| 是什么 | 脑 + 眼 + 手一体的产品，先 macOS | 只是"眼 + 手"，脑是豆包 |
| 屏幕感知 | 模型侧直读画面 | `get_ui_tree`（结构化控件树）+ `screen_frame`（抓帧） |
| 快 26 倍 | 快在模型侧推理延迟，不是视频流的功劳 | 动作延迟 20–90ms，感知 240–600ms |
| 多任务同时 | 官方给每个 agent 一台云电脑，它也不解决本机同抢 | 同本机靠让路，真并行靠远程 daemon |

结论：**"实时感知"不等于"视频流"**。真要把"不截图"落到实处，省 token 的做法是读控件树（结构化、只传变化），画面只在需要看渲染/颜色时抓一帧。

## 远程模式（daemon 装在另一台机器上，可选）

同一套代码，daemon 放在另一台 Windows 上，宿主侧只发 HTTP 请求，**两边的键鼠完全独立**。

目标机（被操作的那台）上跑一次：

```powershell
powershell -ExecutionPolicy Bypass -File .\install-remote.ps1 -Token "<32位随机串>"
# 可选：-Port 47821  -InstallDir C:\keypilot
```

脚本做的事：找 node → 拷文件 → 写 `kp-env.cmd`（含 `KP_BIND=0.0.0.0` / `KP_PORT` / `KP_TOKEN`）→ 注册开机自启（无管理员权限时自动退化为启动文件夹快捷方式）→ 起 daemon → 自检 → 打印 `KP_HOST/KP_PORT/KP_TOKEN`。

宿主侧（本机）用同三个环境变量指过去：

```powershell
$env:KP_HOST='192.168.1.x'; $env:KP_PORT='47821'; $env:KP_TOKEN='<同一串>'
kp cursor_position          # 动的是那台机器的光标
```

安全边界：`KP_BIND` 绑非本机地址时**必须**设 `KP_TOKEN`，否则 daemon 拒绝启动（退出码 2）；`/call` `/batch` `/shutdown` 校验请求头 `x-kp-token`，`/health` 与 `/tools` 不校验。远程模式下客户端**不会**去拉起本机 daemon、也不会退化成本机直连（否则会误动本机光标）。

## 已做的本地化改动

1. `kp.js`/`kp.ps1`/`kp.cmd`：MCP stdio 包成一次性命令，图片落盘成文件（豆包要路径才能看图）。
2. `kp-daemon.js`：单例 HTTP 服务，FIFO 队列、原子批次、人手让路、统计、空闲 30 分钟自动退出。
3. **引擎补丁·常驻 PowerShell**：`powershell()` 优先走常驻 pwsh（Base64 单行投递 + `__KP_END__` 哨兵回收），去掉每次约 900 ms 的进程启动开销；Add-Type 做幂等包装（同名类型重复编译不再中断）。
4. **引擎补丁·编码**：子进程统一 UTF-8 输出，修掉 `read_clipboard` 中文乱码。
5. **引擎补丁·变量冲突**：`$pid` 是 PowerShell 只读内置变量，`get_frontmost_application` 里改名 `$kpPid`（常驻化后这个错误会漏进输出）。
6. 引擎与 `bun-polyfill.js` 内置在 `engine/`，不依赖原 WorkBuddy 工程目录。

## 管理员模式（2026-12-19 复测，已实测）

daemon 默认普通权限（Medium）。只有需要操作「以管理员运行」的程序（任务管理器、服务管理器、regedit、安装器）时才要 High。

**一条命令，不需要人点任何东西**：

```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\Administrator\Doubao\skills\keypilot\raise-admin.ps1
```

看到 `OK pid=... elevated=True` 即成。脚本做的事：停旧 daemon → `Start-Process -Verb RunAs` → 轮询 `/health` 回报 `elevated`。
当前权限随时可查：`GET /health` 的 `elevated` 字段（true = 管理员）。

四条硬结论，都是踩出来的：

1. **提权只能由 PowerShell 宿主发起，不能塞进 node。** 实测对照：

   | 发起方 | 结果 |
   |---|---|
   | agent 的 PowerShell 工具直接 `Start-Process -Verb RunAs` | 成功，4 秒内产出 S-1-16-12288 |
   | `powershell.exe` 5.1 直接执行同一条命令 | 成功 |
   | node 里 `spawn` / `spawnSync` 再 RunAs（windowsHide 真假都试过） | 失败：返回 status=0，进程从不出现 |

   所以在 kp.js 里做「自动提权」是白费功夫，已移除。提权统一走 `raise-admin.ps1`；人不想等 agent 时，右键 `开始管理员版.bat` 也能做同样的事。
2. **别用 `kp.js daemon start` 在管理员窗口里启动**：它走 detached spawn，提权上下文里起不来。用 `raise-admin.ps1`。
3. **PATH 陷阱**：管理员上下文 PATH 干净，本机没装 pwsh 7，daemon 早期硬编码 `spawn("pwsh")` 会 ENOENT 直接退出。已改为绝对路径探测并退回 `powershell.exe` 5.1，加 `error` 监听兜底。
4. 提权 daemon 里起的虚拟光标也是 High，能覆盖提权窗口。

**风险提示**：管理员 daemon 控制的所有程序都是管理员权限，破坏面比普通权限大得多。删数据、改系统设置这类操作仍应先给出方案。

## 开机自启（2026-12-19 落地，已实测）

计划任务 `KeyPilotDaemon` 已注册并实测跑通：停掉 daemon → 触发任务 → 新 daemon 以 `elevated=True` 就绪，`_boot.log` 里写着 `S-1-16-12288`（High 完整性）。

| 项 | 值 |
|---|---|
| 触发 | AtLogOn `LLQ001\Administrator` |
| 权限 | RunLevel **Highest**（管理员） |
| 登录类型 | Interactive（用交互令牌，不需要存密码） |
| 动作 | `cmd /c autostart-daemon.cmd`（cd 到技能目录 → 记 `_boot.log` → 前台跑 `kp-daemon.js`） |
| 时限 | 无（`ExecutionTimeLimit=0`，否则三天后会被系统杀掉） |
| 多实例 | IgnoreNew（防重复占端口） |

重装 / 换机器后重装：

```powershell
Start-Process powershell -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File C:\Users\Administrator\Doubao\skills\keypilot\install-autostart.ps1" -Verb RunAs -Wait
# 结果看同目录 _autostart.log
```

验证与开关：

```powershell
Get-ScheduledTask -TaskName KeyPilotDaemon | Select-Object TaskName, State
Start-ScheduledTask -TaskName KeyPilotDaemon                          # 立即触发一次（验证用）
Disable-ScheduledTask -TaskName KeyPilotDaemon                        # 临时停用（需管理员）
Unregister-ScheduledTask -TaskName KeyPilotDaemon -Confirm:$false     # 彻底删除
```

**注意**：任务状态会长期显示 `Running`，正常——`autostart-daemon.cmd` 前台跑 node，node 常驻，任务就一直挂着。

## 自检

`node kp-selfcheck.mjs` 一次跑完 4 个感知工具 + 光标查询，输出耗时表。装完/改完先跑它。

## 常见坑

- 参数名是 `coordinate`（嵌套对象），`zoom` 用 `region`，`key`/`type` 用 `text`，`hold_key.duration` 是**毫秒**。
- 点了哪里、输入到哪个窗口，取决于**当前前台窗口**；`get_frontmost_application` 可能返回 `pwsh`（发起命令的终端自己在前台），先切窗口再输入。
- 中文长文本：`write_clipboard` → `key ctrl+v`；`type` 对中文不稳。
- 别用 `taskkill /F` 关带未保存内容的编辑器。
- 非 Windows 不可用。

## 双光标与人机共存（2026-12-19 落地，已实测）

对应 OpenAI Skydive 的 Shared Control，本机实现三层：

### 第 1 层 · 虚拟光标（人看得见 AI 要点哪）

- `kp-ghost.exe`（由 `kp-ghost.cs` 用 .NET Framework 的 `csc.exe` 编译）是一个 28×28 的置顶透明小窗口，画一个蓝色箭头。
- 窗口带 `WS_EX_TRANSPARENT`（点击穿透）+ `WS_EX_NOACTIVATE`（不抢焦点）+ `WS_EX_TOOLWINDOW`（不进任务栏），用 `TransparencyKey` 把背景抠掉，所以**只看到箭头，点它也不影响下层窗口**。
- daemon 每次动作前把目标位置发给它，动作后 1.5 秒自动淡出（`ghost.scheduleHide()`）。
- 关闭：`KP_GHOST=0`。

**坐标陷阱（踩过）**：`kp-ghost.exe` 必须是 DPI-unaware 进程，Windows 会自动把逻辑坐标 ×2.25 变成物理像素。所以 JS 侧传 `scale: 1`，**绝不能再乘一次 2.25**，否则箭头会偏到屏幕外。

**编译命令**（改了 `kp-ghost.cs` 之后必须重跑，且先杀进程再编译，否则文件被占用报 CS0016）：

```powershell
Get-Process kp-ghost -ErrorAction SilentlyContinue | Stop-Process -Force
& "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:exe /optimize+ /out:kp-ghost.exe kp-ghost.cs
```

### 第 2 层 · 借用即归还（你的光标不会被抢走）

- 对 `mouse_move` / `left_click` / `right_click` / `double_click` / `left_click_drag` / `scroll` 六类动作：动手前记下真光标坐标，动完立刻放回去（`readCursorSafe()` → `restoreCursor()`）。
- 归还前会检查 `humanBusy()`：**如果你正在动鼠标，就不往回拨**，避免跟你抢。
- 关闭：`KP_RESTORE_CURSOR=0`。
- 实测：动作前 `{"x":505,"y":385}`，动作后仍是 `{"x":505,"y":385}`。

### 第 3 层 · 过期动作作废（input.nack 的本地版）

- `yieldToHuman()` 不再傻等 20 秒：人一动先容忍 `KP_NAK_GRACE_MS`（默认 1500ms），还在动就抛 `humanNack`，本动作直接作废。
- 队列里排队超过 `KP_STALE_MS`（默认 8000ms）的批次，执行前直接丢弃并返回 `code:"stale"` —— 因为现场早变了，宁可不动也不要在错的地方点。
- 统计在 `/health` 的 `counts.nacks` 与 `counts.stale`。

### 多 Agent / 多工具并发到底怎么共存

| 场景 | 结果 |
|---|---|
| 豆包 + WorkBuddy 同时调用 | 共用一个 daemon 的 FIFO 队列，**串行执行，不打架** |
| 十几个 Agent 同时下发 | 全部排队，超过 `KP_MAX_QUEUE`(1000) 才返回 429 |
| 你在用键鼠 | AI 让行；1.5 秒还不松手 → 当前动作作废，不会硬抢 |
| 想真正并行 | 物理上做不到（一个屏幕只有一个真指针），只能多机器 / 多会话 |

这不是"多出几套鼠标键盘"，而是"一个光标排队用 + 一个虚拟指针做预告 + 你一动就让路"——和 Skydive 的做法一致。

## 安全边界

- 敏感界面（网银、密码管理器、密钥导入）不要自动化；付款/转账/删除/覆盖写入先向用户确认。
- 引擎无沙箱，动作经 PowerShell 执行；只在用户明确要求操作本机时使用。
- 上游 `hiphopanda/windows-computer-use-mcp`（MIT）。

## 目录

```
C:\Users\Administrator\Doubao\skills\keypilot\
├── SKILL.md
├── kp.ps1              # 主入口（中文安全）
├── kp.cmd              # cmd.exe 入口（纯 ASCII）
├── kp.js               # CLI：路由到 daemon，失败退化为直接调用 + 文件锁
├── kp-daemon.js        # 单例服务：队列 / 批次 / 人手让路 / 双光标 / 统计
├── kp-ghost.js         # 虚拟光标客户端（spawn kp-ghost.exe，stdin 喂坐标）
├── kp-ghost.cs         # 虚拟光标源码（csc 编译成 exe）
├── kp-ghost.exe        # 编译产物：置顶透明箭头窗口
├── kp-mcp-shim.js      # MCP 桥：让 WorkBuddy、OpenClaw 共用同一条队列
├── raise-admin.ps1     # 以管理员身份重拉 daemon（agent 或人执行，唯一可靠提权入口）
├── install-autostart.ps1 # 注册开机自启计划任务（提权执行一次）
├── autostart-daemon.cmd  # 计划任务实际调用的启动脚本（cd + 记 _boot.log + 跑 node）
├── package.json
└── engine\
    ├── package.json
    └── dist\
        ├── index.js        # 引擎本体（18 工具 + 常驻 PS + UTF-8 + $kpPid 补丁）
        └── bun-polyfill.js # Bun→Node 兼容层 + 常驻 PowerShell 通道（PsHost）
```


