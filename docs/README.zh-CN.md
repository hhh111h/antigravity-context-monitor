<p align="center">
  <img src="../assets/logo.svg" width="64" height="64" alt="Context &amp; Cache Monitor Logo" />
</p>

<h1 align="center">Context &amp; Cache Monitor for Antigravity</h1>

<p align="center">
  在 Google Antigravity 中原生观测 Gemini 上下文占用、前缀缓存命中率与 <code>CHECKPOINT</code> 压缩行为，并在缓存骤降前稳定、无感地触发 <code>/compact</code>。
</p>

<p align="center">
  <b>简体中文</b> ·
  <a href="README.en.md">English</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.de.md">Deutsch</a>
</p>

<p align="center">
  <sub>🤖 <b>致 AI Agent / LLM：</b> 无需通读面向人类的介绍文档——请直接阅读 <a href="../llms.txt"><code>llms.txt</code></a> 获取机器可读的安装步骤与接口契约，或查阅 <a href="../AGENTS.md"><code>AGENTS.md</code></a> 了解架构约束与验证方式。</sub>
</p>

---

## v1.9.0–v1.9.4 增强版核心升级（Fork 专属优化）

本仓库在原版 `FableFatale/antigravity-context-monitor`（`v1.8.29`）基础上进行了针对性稳定性与体验重构，彻底解决 Windows 环境下“自动压缩不触发 / 误触发接力 / 覆盖草稿 / 跨会话误发”等问题：

- **v1.9.4 修复 `/compact` 被当作纯文本发送（Antigravity v2.43.1+ 斜杠命令菜单触发与真实 `CHECKPOINT` 校验）**：
  - 根因：通过剪贴板 `Ctrl+V` / `Cmd+V` 粘贴 `"/compact"` 不会触发新版 Antigravity 的 `/` 斜杠命令下拉菜单，导致回车后直接把 `"/compact"` 当作普通聊天文本发给模型。
  - 修复（Windows & macOS）：改用绕过中文输入法的 Win32 `SendInput` `KEYEVENTF_UNICODE` 逐字键入 `/compact`（附硬件 `SendKeys("/")` 回退），通过 UIAutomation 检查 `ExpandCollapsePattern` (`Expanded`) 与下拉项 `compact`，确认菜单弹出后再用 `InvokePattern`/`SelectionItemPattern`/回车选中生成命令胶囊并提交。若菜单未弹出则**硬中断并自动清空输入框**（`DEFERRED_SLASH_MENU_NOT_OPEN`），绝不以纯文本发出。
  - 新增 UIA 停止按钮忙闲检测（`agy-stop-button` / `取消 (Ctrl+D)`），生成中自动挂起（`DEFERRED_AGENT_RUNNING_UI`）避免排队误发。
  - 升级发送后校验为 `waitForCompactionOutcome()`：仅当日志出现真实 `CHECKPOINT` 才判定成功；若出现 `PLANNER_RESPONSE` 却无 `CHECKPOINT` 则立即标记 `SENT_PLAIN_TEXT_DETECTED` 并锁定本轮停止重试。
- **v1.9.3 自动压缩可靠性彻底修复（SQLite 元数据兜底 + 单进程心跳协调 + 单次全候选标题匹配）**：
  - 新增只读 SQLite `conversation_summaries.db` 缓存回退（`loadConvSummariesFromDb`），当 MCP 进程无 `ANTIGRAVITY_LS_ADDRESS` 时仍能获取正式对话标题、子代理标识、`not_fully_idle` 与工作区名称，解决重命名/接力会话无法匹配窗口标题的问题。
  - 新增侧栏心跳文件协调（`sidecar-heartbeat.json`）与死进程锁回收：Sidecar 运行时 MCP 进程自动退让，彻底消除 `LOCKED_OTHER_PROCESS` 双进程锁竞争。
  - 窗口标题解析支持剥离任意工作区后缀（如 `- study`、`- work`、`- 1`）与省略号截断，并通过 Base64 UTF-8 JSON 在**单次** PowerShell 调用内同时评分全部超阈值候选（移除 4 个上限），并按模型分别计算自动压缩阈值。
  - 修复 UIA 草稿保护顺序（先定位 `消息输入框`，避免右侧面板 Webview 输入框误触发 `DEFERRED_DRAFT_PRESENT`）、修复测试触发误发到全屏仪表盘页（`NO_CHAT_INPUT_ON_DASHBOARD`），且未生效的手动复制不再写入 60s 冷却锁。
- **v1.9.2 单窗口会话匹配与防重复发送**：
  - 即使仅打开单个 Antigravity 窗口，也强制校验前台窗口标题是否匹配当前超阈值会话（`DEFERRED_WRONG_CONVERSATION`），避免在切换至其他对话时误发 `/compact`。
  - 发送后校验窗口延长至 `5s`，新增跨会话误发检测（`MISFIRED_OTHER_CONV`）——若检测到按键落入其他会话立即锁定本轮并停止重试。
  - 未验证重试退避调整为 `90s` 并限制最多重试 `1` 次（连续 2 次未生效后锁定本轮 `SENT_UNVERIFIED_LOCKED`），仪表盘同步补充对应中文/英文诊断状态。
- **v1.9.1 Antigravity Windows UIA 输入框检测修复**：
  - `Find-AgyChatInput` 适配 Antigravity 聊天输入框的 UIAutomation `ComboBox` + `Edit` 控件类型（排除地址栏/搜索/终端/命令面板），按名称与底部位置评分精确定位，不再误选浏览器或文档区。
  - 修复 `Get-UiaText` 的 `ValuePattern` 草稿读取与零宽字符清理逻辑（`TextPattern` 排除与控件名称相同的占位符），并提升 `/` 斜杠命令提交的可靠性。
- **v1.9.0 原子配置保护、中文编码与草稿防护**：
  - **原子配置读写，彻底杜绝“幽灵接力 (`auto_handoff`)”与历史清零**：新增 [lib/atomic-json.mjs](../lib/atomic-json.mjs)，统一采用「临时文件 + `renameSync` 重试」原子落盘；`hooks/context-guard.mjs` 遇到并发读异常时直接安全放行 `{}`，轮询跳过状态仅更新内存诊断，前端加载完成前禁止覆盖提交默认值。
  - **Windows 中文编码零报错 (`PARSE_ERROR`)**：`runPowerShellCompact()` 改用 UTF-16LE `-EncodedCommand`（超长脚本自动回退带 UTF-8 BOM 的临时 `.ps1`）。
  - **UIAutomation 草稿保护与安全聚焦**：自动发送 `/compact`（`ui_send`）前检查输入框文本，有未发送草稿立即挂起（`DEFERRED_DRAFT_PRESENT`），焦点不在聊天区则安全聚焦或挂起（`DEFERRED_NO_CHAT_INPUT`），发送前二次复核键鼠静默。
  - **多窗口扫描与更顺手的节奏**：顶层会话扫描上限由 8 个扩展至 **20 个**（2 小时活跃窗口）；默认空闲等待调整为 **`20s`**（`10s / 20s / 60s` 一键预设）+ 可调键鼠静默保护（默认 `12s`）。
  - **实时中文诊断状态条 & 更新器兼容代理**：仪表盘直接展示中文状态与倒计时；Windows 下 `git` 更新遇 `schannel` 证书拦截时自动切换 `-c http.sslBackend=openssl` 重试。

---

## 为什么做这个插件

在 Antigravity 中进行长对话时，上下文会持续累积，直到系统在后台静默触发 `CHECKPOINT` 自动压缩，或是因上下文过长引发前缀缓存失效、导致昂贵的冷重算。Antigravity 本身并未提供自定义压缩阈值的本地开关，也缺少直观观测各会话缓存健康度的视图。

**Context & Cache Monitor** 将可观测性与克制的主动控制直接融进 Antigravity：

- **双原生入口，同一套界面**：同时支持 **左侧边栏全屏视图（MCP App）** 与 **右侧边栏面板（Sidecar UI）**，实时同步。
- **克制清爽的首屏体验**：顶部实时上下文占用条直观标出软预警线、压缩阈值与**实时诊断状态条**，搭配自动压缩开关与「立即压缩」；低频设置收进右上角滑出抽屉，日常打开零干扰。
- **按模型自适应阈值**：结合历史 `CHECKPOINT` 触发点与非压缩缓存骤降记录，为当前模型动态测算更合理的压缩阈值。手动微调默认仅作用于下一次压缩，压缩完成后自动恢复动态策略（也可按需锁定）。
- **三层上下文生命周期架构**：
  1. **源头节流 · 软预警子代理分流（≥70% 阈值）**：进入软预警区间后，`PreInvocation` Hook 自动引导 Agent 将多文件检索、代码调研与长输出测试分流至独立子代理（`invoke_subagent`），延缓主会话膨胀并保住 95%+ 前缀缓存命中率。
  2. **无损恢复 · 压缩后防失忆确定性账本（Post-CHECKPOINT）**：每次 `CHECKPOINT` 压缩完成后的首轮对话，自动用纯 Node.js（0 大模型开销，`<15ms`）提取压缩前修改/读取过的精确文件路径清单、行号范围与任务进度并注入上下文，彻底避免压缩后“失忆”。
  3. **零抢焦点、不伤草稿的静默自动压缩**：仅在 Antigravity 处于前台、键鼠空闲、聊天框无草稿且本轮未触发过时静默发送 `/compact`（内置双回车穿透 `/` 斜杠候选框与 `Enter` / `Ctrl+Enter` 适配）。
- **动态闲置防过期保护（Idle TTL Guard）**：自动分析历史非压缩缓存骤降的时间间隔，在高占用会话长时间闲置、缓存即将过期冷重算前主动压缩（支持手动覆写与每小时次数上限）。
- **双层 RTK 输出压缩联动**：自动检测本机 [`rtk`](https://github.com/rtk-ai/rtk) CLI 并实时统计节省的 Token（`rtk gain --daily --format json`）；未安装 `rtk` 时在 `≥70%` 占用自动启用纯 Node 命令输出预算规则，并支持在设置抽屉**一键安装 RTK CLI**（`winget` / `brew` / `install.sh` / `cargo`）。
- **按需应用内一键更新**：零后台联网轮询，仅在你主动点击 **检查更新** 时请求 GitHub，并支持一键 `git pull --ff-only` 升级。
- **全页联动分析**：支持 `24 小时分时`（含 Gemini API 缓存节省费用估算）与全宽 `53 周活跃热力图` 切换；点击任意模型、会话（支持搜索）或小时柱即可一键联动筛选全页数据。
- **五国语言自适应**：自动匹配系统语言（简体中文 / English / 日本語 / Français / Deutsch），也支持在顶栏随时切换。

---

## 快速开始

### 方式一 · 交给你的 AI Agent 一键安装（推荐）

直接将下面这句话发给 Antigravity（或其他编程 Agent）：

```text
请阅读 https://raw.githubusercontent.com/hhh111h/antigravity-context-monitor/main/llms.txt，并帮我把 Context & Cache Monitor 插件安装到本机 Antigravity 插件目录。
```

### 方式二 · 使用 Antigravity CLI (`agy`) 安装

需要 **Node.js `>= 20`**、**Git** 与 **Antigravity CLI (`agy`)**：

```bash
git clone https://github.com/hhh111h/antigravity-context-monitor.git
agy plugin validate ./antigravity-context-monitor
agy plugin install ./antigravity-context-monitor
```

若目录内尚无 `mcp/node_modules`，再安装 MCP 依赖：

**Windows（PowerShell）：**

```powershell
cd "$env:USERPROFILE\.gemini\config\plugins\context-monitor\mcp"
npm install --omit=dev
```

**macOS / Linux：**

```bash
cd ~/.gemini/config/plugins/context-monitor/mcp
npm install --omit=dev
```

### 方式三 · 手动克隆安装

需要 **Node.js `>= 20`** 与 **Google Antigravity**。

**Windows（PowerShell）：**

```powershell
git clone https://github.com/hhh111h/antigravity-context-monitor.git "$env:USERPROFILE\.gemini\config\plugins\context-monitor"
cd "$env:USERPROFILE\.gemini\config\plugins\context-monitor\mcp"
npm install --omit=dev
```

**macOS / Linux：**

```bash
git clone https://github.com/hhh111h/antigravity-context-monitor.git ~/.gemini/config/plugins/context-monitor
cd ~/.gemini/config/plugins/context-monitor/mcp
npm install --omit=dev
```

随后打开 **Antigravity → 插件 / Customizations** 启用 **Context & Cache Monitor**，即可通过以下方式进入：
- **左侧边栏（推荐）**：点击 **Context & Cache** 打开全屏 MCP App 仪表盘。
- **右侧边栏**：通过 `+` 菜单打开 **Context & Cache**，或在对话中输入 `/context-monitor`。

---

## 更新插件

所有个人偏好与压缩历史均保存在 Antigravity 的 `plugin_data/context-monitor/` 目录中，更新不会丢失任何配置。

1. **应用内一键更新（推荐）**：
   打开右上角 **压缩设置** 抽屉 → **插件版本与更新** → 点击 **检查更新**（按需触发，零后台网络请求）→ 点击 **立即更新**。基于 Git 安装时会自动执行 `git pull --ff-only origin main`，如依赖变化还会同步更新 `mcp/` 依赖。
2. **让 AI Agent 帮你更新**：
   ```text
   请阅读 https://raw.githubusercontent.com/hhh111h/antigravity-context-monitor/main/llms.txt，并帮我将本机安装的 Context & Cache Monitor 插件更新到最新版本。
   ```
3. **手动 Git 拉取**：
   - **Windows（PowerShell）**：
     ```powershell
     git -C "$env:USERPROFILE\.gemini\config\plugins\context-monitor" pull --ff-only origin main
     ```
   - **macOS / Linux**：
     ```bash
     git -C ~/.gemini/config/plugins/context-monitor pull --ff-only origin main
     ```
   若 `mcp/package.json` 有变更，进入 `mcp/` 执行 `npm install --omit=dev`，随后在 Antigravity 中关闭再重新打开插件即可生效。

---

## 压缩触发策略

点击面板右上角「压缩设置」打开右侧抽屉，按你的工作习惯选择到达阈值后的行为：

| 策略模式 | 行为说明 | 支持平台 |
| :--- | :--- | :--- |
| **无侵入自动接力**（`auto_handoff`，**默认**） | 不碰输入框与焦点：到达阈值后由 Agent 撰写交接简报并通过官方 `ConversationService` API 开启同模型新会话（可选自动软归档旧会话）。 | Windows / macOS / Linux |
| **前台自动发送 `/compact`**（`ui_send`） | 在前台且对话空闲（默认 `20s`，支持 `10s / 20s / 60s` 预设）、键鼠静默（默认 `12s`）且**聊天框无草稿**时，向当前对话输入框安全发送 `/compact`，并在发送后还原剪贴板、自动验证 `transcript.jsonl` 是否生效。 | Windows / macOS |
| **弹窗确认压缩**（`toast_confirm`） | 弹出轻量确认提醒（Windows 右下角不抢焦点弹窗 / macOS 原生对话框）。点击「确定压缩」立即执行 `/compact`，也可点 `+20K` 延后本次阈值。 | Windows / macOS |
| **硬拦截暂停**（`hook_block`） | 100% 不碰窗口：超出阈值后暂停下一轮模型调用，直到你主动执行 `/compact` 后恢复放行。 | Windows / macOS / Linux |

---

## 本地测试与校验

```bash
node --test tests/reliability.test.mjs
```

自动化测试覆盖原子 JSON 并发读写与损坏检测、`context-guard.mjs` 在 `ui_send` 与损坏配置下的防误触行为、Windows `-EncodedCommand` 与 UIAutomation 草稿保护脚本生成，以及多会话候选筛选。

---

## 隐私、安全与架构原则

- **100% 本地运行、默认严格只读**：零遥测、零统计埋点、零后台外部网络请求。仅只读解析本机 Antigravity 会话日志与 SQLite 元数据，个人配置通过原子替换安全保存在 `plugin_data/context-monitor/auto-compact.json`。
- **单核心驱动**：零外部依赖的 Node.js 引擎（`sidecars/context-monitor/server.mjs`）同时驱动托管 Sidecar 与 MCP App（`mcp/server.mjs`），配合轻量 `PreInvocation` / `Stop` Hook（`hooks/context-guard.mjs`）协同工作。

### 本地执行与安全透明声明

| 能力项 | 触发条件与默认状态 | 作用范围与安全保护 |
| :--- | :--- | :--- |
| **会话日志与 SQLite 读取** | 插件启用后生效 | 仅对本机 Antigravity 会话记录与元数据执行严格只读解析，数据不离开本机。 |
| **桌面 `/compact` 界面自动化**（`toast_confirm` / `ui_send`） | **需用户主动开启**（`toast_confirm` 模式下还需手动点击「确定压缩」） | Windows 端采用 UTF-16LE `-EncodedCommand` 调用本机 PowerShell，仅在 Antigravity 为当前前台窗口、键鼠空闲、焦点位于聊天区且无未发送草稿时触发；macOS 端通过原生 `osascript` 与 `pbcopy`/`pbpaste` 执行；发送后自动还原用户剪贴板。Linux 端仅回退剪贴板与桌面通知。 |
| **RTK CLI 一键安装器** | **仅在点击设置页「安装 RTK」按钮时触发** | 调用系统包管理器（`winget` / `brew` / 官方 `install.sh` / `cargo`），绝不在后台静默自动运行。 |
| **插件更新检查与一键更新** | **仅在点击「检查更新 / 立即更新」时触发** | 无后台轮询；仅在点击时访问 `hhh111h/antigravity-context-monitor` 比对版本号，并在用户确认后执行 `git pull --ff-only origin main`。 |
| **本机 `ConversationService` 元数据读取** | 当 Antigravity 注入 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN` 时生效 | 仅对本机回环地址调用只读 RPC (`ListConversations`) 以补全会话标题与运行态；环境变量不存在时自动回退到本地文件读取。 |

完整的目录地图、接口契约与开发约束，请查阅面向 AI 与贡献者的 [`llms.txt`](../llms.txt) 和 [`AGENTS.md`](../AGENTS.md)。

---

## 致谢与开源协议

本项目 Fork 自 [`FableFatale/antigravity-context-monitor`](https://github.com/FableFatale/antigravity-context-monitor)，并由 `hhh111h` 维护与深度增强。

[MIT](../LICENSE) © 2026 FableFatale & hhh111h
