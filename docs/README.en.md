<p align="center">
  <img src="../assets/logo.svg" width="64" height="64" alt="Context &amp; Cache Monitor Logo" />
</p>

<h1 align="center">Context &amp; Cache Monitor for Antigravity</h1>

<p align="center">
  Observe Gemini context occupancy, prefix cache efficiency, and <code>CHECKPOINT</code> compactions directly inside Google Antigravity — and trigger <code>/compact</code> proactively before cache misses spike.
</p>

<p align="center">
  <a href="../README.md">简体中文</a> ·
  <b>English</b> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.de.md">Deutsch</a>
</p>

<p align="center">
  <sub>🤖 <b>For AI Agents &amp; LLMs:</b> Skip human prose — read <a href="../llms.txt"><code>llms.txt</code></a> for machine-friendly install/API contracts and <a href="../AGENTS.md"><code>AGENTS.md</code></a> for architecture invariants.</sub>
</p>

---

## v1.9.0–v1.9.4 Fork Enhancements (hhh111h)

Built on top of upstream `FableFatale/antigravity-context-monitor` (`v1.8.29`), this fork adds hardened Windows/UI-Send reliability, cross-conversation safety, and live diagnostics:

- **v1.9.4 Fix Plain-Text `/compact` Submission (Antigravity v2.43.1+ Slash-Menu Trigger & Real `CHECKPOINT` Verification)**:
  - Root cause: pasting `"/compact"` via clipboard (`Ctrl+V` / `Cmd+V`) does not open Antigravity's `/` slash-command menu, so pressing Enter sends `"/compact"` as plain chat text to the model instead of invoking compaction.
  - Fix (Windows & macOS): replaces clipboard paste with IME-proof Win32 `SendInput` `KEYEVENTF_UNICODE` typing (with hardware `SendKeys("/")` fallback), verifies the menu via UIA `ExpandCollapsePattern` (`Expanded`) and `Find-AgyCompactMenuItem`, selects the command via `InvokePattern`/`SelectionItemPattern`/Enter, and **hard-aborts + clears the composer** (`DEFERRED_SLASH_MENU_NOT_OPEN`) if the menu never opens.
  - Adds UIA stop-button busy detection (`agy-stop-button` / `Cancel (Ctrl+D)`) returning `DEFERRED_AGENT_RUNNING_UI` when the composer is actively generating.
  - Upgrades post-send verification (`waitForCompactionOutcome`) to require a real `CHECKPOINT` transcript entry; detects plain-text fallback (`PLANNER_RESPONSE` without `CHECKPOINT` → `SENT_PLAIN_TEXT_DETECTED`) and locks the turn immediately.
- **v1.9.3 Auto-Compact Reliability Fix (SQLite Fallback, Heartbeat Coordination & Single-Shot Matching)**:
  - Adds a cached read-only `conversation_summaries.db` fallback (`loadConvSummariesFromDb`) so official conversation titles, subagent flags, `not_fully_idle` state, and workspace names are resolved even in processes without `ANTIGRAVITY_LS_ADDRESS` (e.g. `mcp/server.mjs`).
  - Adds `sidecar-heartbeat.json` poller coordination and dead-PID lock reclamation so the MCP process yields when the sidecar is active, eliminating `LOCKED_OTHER_PROCESS` lock starvation.
  - Parses arbitrary workspace suffixes (e.g. `- study`, `- work`, `- 1`) and ellipsis-truncated window titles, scores **all** eligible over-threshold candidates in a **single** PowerShell call via Base64 UTF-8 JSON (removing the 4-candidate cap), and computes auto thresholds per candidate model.
  - Fixes UIA draft protection ordering (locates the chat input box first so unrelated webview editors never cause false `DEFERRED_DRAFT_PRESENT`), prevents non-foreground test triggers from typing into the full-page dashboard (`NO_CHAT_INPUT_ON_DASHBOARD`), and avoids applying the 60s cooldown when a manual trigger only copies to clipboard.
- **v1.9.2 Unconditional Title Matching & Retry Cap**:
  - Enforces foreground conversation title matching even when only a single Antigravity window is open (`DEFERRED_WRONG_CONVERSATION`), preventing `/compact` from firing into a different chat.
  - Extends post-send verification to `5s`, adds cross-conversation misfire detection (`MISFIRED_OTHER_CONV`) to immediately lock the turn if keys land elsewhere, and backs off unverified sends for `90s` with a max of `1` retry before locking (`SENT_UNVERIFIED_LOCKED`).
- **v1.9.1 Antigravity Windows UIA Input Detection**:
  - Updates `Find-AgyChatInput` to target Antigravity's `ComboBox` + `Edit` chat input controls while excluding address bars, search boxes, terminals, and command palettes.
  - Fixes `Get-UiaText` `ValuePattern` draft checking with zero-width character stripping (ignoring placeholder-equal `TextPattern` reads) and improves reliable slash-command submission.
- **v1.9.0 Atomic Config Protection, Encoding & Draft Safety**:
  - **Atomic Config Protection (`lib/atomic-json.mjs`)**: Temp-file + `renameSync` retries across sidecar and hooks; prevents transient read failures from falling back to `auto_handoff` or wiping `history`, stops skip-polling disk writes, and guards frontend settings saves until initial load finishes.
  - **Windows UTF-16LE `-EncodedCommand` PowerShell Execution**: Eliminates Chinese codepage (`PARSE_ERROR`) issues when triggering `/compact` or Desktop Toasts on Chinese Windows.
  - **UIAutomation Draft Protection & Smart Focus**: Checks the active chat input box before sending `/compact` (`DEFERRED_DRAFT_PRESENT`), avoids misdirected pastes when focus is outside chat (`DEFERRED_NO_CHAT_INPUT`), and enforces a configurable keyboard/mouse grace window (`inputIdleSeconds`, default `12s`).
  - **Multi-Window Matching & Live Diagnostics**: Scans up to 20 top-level sessions (2h window), lowers default `idleSeconds` to `20s` (with `10s / 20s / 60s` presets), shows human-readable live status/countdowns, and adds automatic `http.sslBackend=openssl` fallback for Git update checks on Windows.

---

## Why This Plugin Exists

Long Gemini sessions inside Antigravity silently accumulate context until an automatic `CHECKPOINT` compaction fires — or until prefix cache drops force expensive cold recomputation. Antigravity does not expose a local switch to customize its compaction threshold, nor a native view into per-session cache health.

**Context & Cache Monitor** brings full visibility and calm, proactive control natively into Antigravity:

- **Left-Sidebar Full-Page MCP App** and **Right-Pane Sidecar Dashboard** sharing one live UI.
- **Calm, Distraction-Free First Screen**: A single live context bar at the top shows your active session's current occupancy, early warning line, compaction threshold, and real-time trigger diagnosis — while low-frequency settings stay tucked inside a slide-over drawer.
- **Dynamic Per-Model Thresholds**: Learns from your historical `CHECKPOINT` triggers and non-compaction cache drops to suggest an optimal compaction threshold per model. Manual overrides apply once by default and automatically return to adaptive mode after the next compaction (or can be locked).
- **3-Layer Context Lifecycle Architecture**:
  1. **Soft-Warning Subagent Offloading (`≥70%` threshold)**: Before context bloats to the compaction cliff, the `PreInvocation` hook guides the agent to offload multi-file searches, exploratory reads, and verbose test loops to isolated subagents (`invoke_subagent`) — preserving a 95%+ main-thread prefix cache hit rate.
  2. **Post-Compaction Deterministic Memory Ledger (`CHECKPOINT` recovery)**: On the very first turn after a compaction (`CHECKPOINT`), the hook automatically scans pre-checkpoint tool calls (`<15ms`, zero LLM cost) and re-injects an exact manifest of modified files, inspected line ranges, recent commands, and active task steps — curing post-compaction symbol/line-number amnesia.
  3. **Zero-Focus-Steal Silent Auto-Compact**: Only sends `/compact` (with double-Enter autocomplete pass-through, UIAutomation draft protection, per-turn deduplication, native `Stop` hook `fullyIdle` verification, and multi-window foreground guard) when Antigravity is in the foreground and your keyboard/mouse are idle.
- **Dynamic Idle TTL Guard**: Automatically derives idle-timeout compaction thresholds from your historical non-compaction cache-drop gaps and active threshold, compacting high-occupancy idle sessions before cache TTL expires (with manual override and hourly rate cap).
- **Dual-Layer RTK Output Condenser Integration**: Automatically detects local [`rtk`](https://github.com/rtk-ai/rtk) CLI to display real-time token savings (`rtk gain --daily --format json`) in the dashboard and cooperate with RTK in the `PreInvocation` hook. If `rtk` is not installed, zero-dependency pure-Node command output-budget rules automatically kick in at `≥70%` context, paired with a **1-click RTK CLI auto-installer** (`winget` / `brew` / official `install.sh` / `cargo`).
- **On-Demand In-App Plugin Updater**: Check for new GitHub releases and fast-forward update directly from the Settings drawer with **zero background network calls** (only contacts GitHub when you explicitly click **Check Updates**).
- **Interactive Analytics & Cross-Filtering**: Switch between `24h Hourly` charts and a full-width `53-Week Activity Heatmap`. Click any model, session (with full search), or hour bar to cross-filter the entire dashboard with one-click removable filter chips.
- **5-Language Auto-Detection**: Automatically matches your system language (`简体中文`, `English`, `日本語`, `Français`, `Deutsch`) with a live topbar switcher.

---

## Quick Start

### Option A · Let Your AI Agent Install It (Recommended)

Paste this into Antigravity (or any coding agent):

```text
Read https://raw.githubusercontent.com/hhh111h/antigravity-context-monitor/main/llms.txt and install Context & Cache Monitor into my Antigravity plugins directory.
```

### Option B · Antigravity CLI (`agy`)

Requires **Node.js `>= 20`**, **Git**, and the **Antigravity CLI (`agy`)**:

```bash
git clone https://github.com/hhh111h/antigravity-context-monitor.git
agy plugin validate ./antigravity-context-monitor
agy plugin install ./antigravity-context-monitor
```

Then install the MCP App server dependencies (if `mcp/node_modules` is not yet present):

**Windows (PowerShell):**

```powershell
cd "$env:USERPROFILE\.gemini\config\plugins\context-monitor\mcp"
npm install --omit=dev
```

**macOS / Linux:**

```bash
cd ~/.gemini/config/plugins/context-monitor/mcp
npm install --omit=dev
```

### Option C · Manual Installation (`git clone`)

Requires **Node.js `>= 20`** and **Google Antigravity**.

**Windows (PowerShell):**

```powershell
git clone https://github.com/hhh111h/antigravity-context-monitor.git "$env:USERPROFILE\.gemini\config\plugins\context-monitor"
cd "$env:USERPROFILE\.gemini\config\plugins\context-monitor\mcp"
npm install
```

**macOS / Linux:**

```bash
git clone https://github.com/hhh111h/antigravity-context-monitor.git ~/.gemini/config/plugins/context-monitor
cd ~/.gemini/config/plugins/context-monitor/mcp
npm install
```

Then open **Antigravity → Plugins / Customizations**, enable **Context & Cache Monitor**, and launch it from:
- **Left Sidebar (Recommended)**: Click **Context & Cache** for the full-page MCP App view.
- **Right Side Pane**: Open **Context & Cache** from the `+` menu, or type `/context-monitor` in chat.

---

## Updating

Your preferences and history stored in Antigravity's `plugin_data/context-monitor/` directory are always preserved across updates.

1. **In-App One-Click Update (Recommended)**:
   Open the **Settings** drawer → **Plugin Version & Updates** → click **Check Updates** (on-demand only — zero background network calls) → click **Update Now**. For git-based installs, this runs `git pull --ff-only origin main`, refreshes `mcp/` dependencies if `mcp/package.json` changed, and prompts you to reload the plugin.
2. **Let Your AI Agent Update It**:
   ```text
   Read https://raw.githubusercontent.com/hhh111h/antigravity-context-monitor/main/llms.txt and update my installed Context & Cache Monitor plugin to the latest version.
   ```
3. **Manual Git Pull**:
   - **Windows (PowerShell)**:
     ```powershell
     git -C "$env:USERPROFILE\.gemini\config\plugins\context-monitor" pull --ff-only origin main
     ```
   - **macOS / Linux**:
     ```bash
     git -C ~/.gemini/config/plugins/context-monitor pull --ff-only origin main
     ```
   If `mcp/package.json` changed, run `npm install --omit=dev` inside `mcp/`, then reload **Context & Cache Monitor** in Antigravity.

---

## Compaction Modes

Open the **Settings** drawer in the top-right corner of the dashboard to choose how the plugin reacts when a session reaches its threshold:

| Mode | Behavior | Platform |
| :--- | :--- | :--- |
| **Non-Intrusive Auto-Handoff** (`auto_handoff`, **Default**) | Zero input/focus intrusion: once threshold is reached, the agent writes a semantic handoff brief and opens a fresh same-model conversation via `ConversationService` API. | Windows / macOS / Linux |
| **Foreground Auto-Send `/compact`** (`ui_send`) | Antigravity has no background `/compact` API, so this mode sends `/compact` in the foreground chat input box when idle (default idle wait: `20s`, with draft protection & post-send verification) and restores your clipboard afterward. | Windows / macOS |
| **Toast Confirm** (`toast_confirm`) | Shows a lightweight confirmation prompt (bottom-right toast on Windows, native dialog on macOS). Click **Compact** to send `/compact` immediately, or **+20K** to defer. | Windows / macOS |
| **Hard Block** (`hook_block`) | 100% window-free: pauses the next model invocation once the threshold is exceeded until you run `/compact`. | Windows / macOS / Linux |

---

## Development & Tests

```bash
node --test tests/reliability.test.mjs
```

---

## Privacy, Security & Architecture

- **100% Local & Read-Only by Default**: Zero telemetry, zero analytics, and zero background network requests. Reads local Antigravity conversation logs and SQLite metadata strictly read-only, storing your preferences in Antigravity's native `plugin_data/context-monitor/auto-compact.json` via atomic file replacement.
- **Single-Source Architecture**: One zero-dependency Node.js engine (`sidecars/context-monitor/server.mjs`) powers both the managed Sidecar and the MCP App (`mcp/server.mjs`), paired with a lightweight `PreInvocation` hook (`hooks/context-guard.mjs`).

### Local Execution & Security Disclosure

| Capability | Trigger & Default State | Scope & Safeguards |
| :--- | :--- | :--- |
| **Transcript & SQLite Reading** | Active when plugin is enabled | Strictly read-only access to local Antigravity conversation transcripts and metadata. No data leaves your machine. |
| **Desktop `/compact` UI Automation** (`toast_confirm` / `ui_send`) | **Opt-in only** (requires user selection in Settings; `toast_confirm` requires an explicit click on **Compact**) | On Windows, runs a UTF-16LE `-EncodedCommand` PowerShell helper only when Antigravity is foreground, keyboard/mouse are idle, focus is safely in chat input, and no unsent draft is present; restores clipboard afterward. On macOS, uses native `osascript` + `pbcopy`/`pbpaste`. On Linux, falls back to clipboard + notification only. |
| **RTK CLI Auto-Installer** | **Explicit button click only** (**Install RTK** in Settings) | Invokes the OS package manager (`winget`, `brew`, official `install.sh`, or `cargo`) solely when the user clicks the install button. |
| **Plugin Update Check & Apply** | **Explicit button click only** (**Check Updates** / **Update Now** in Settings) | Zero background polling. Contacts GitHub only when clicked (`hhh111h/antigravity-context-monitor`), and runs `git pull --ff-only origin main` only on explicit confirmation. |
| **Local `ConversationService` Metadata** | Active when `ANTIGRAVITY_LS_ADDRESS` & `ANTIGRAVITY_CSRF_TOKEN` are provided by Antigravity | Read-only localhost RPC (`ListConversations`) to enrich conversation titles and `runState`; gracefully falls back to local files when absent. |

For complete file maps, API contracts, and contributor invariants, see [`llms.txt`](../llms.txt) and [`AGENTS.md`](../AGENTS.md).

---

## Credits & License

Forked from [`FableFatale/antigravity-context-monitor`](https://github.com/FableFatale/antigravity-context-monitor) and enhanced by `hhh111h`.

[MIT](../LICENSE) © 2026 FableFatale & hhh111h
