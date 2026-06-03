# OpenCodex for Windows 🚀

[English](#english) | [简体中文](#简体中文)

> **This is a Windows-compatible rewrite of [AITabby/opencodex](https://github.com/AITabby/opencodex).**
> The original was macOS-only (CGEvent / sips / osascript / OpenCodexBar). This port replaces every macOS-specific dependency with a PowerShell + User32 + System.Drawing stack and a fully cross-platform proxy / dashboard.

---

<a id="english"></a>

# English

> **Note on the Voice Companion:** The original OpenCodexBar is a macOS-only SwiftUI menu bar app. A Windows port of the bar app is not included here, so the **Voice Companion Launch** button in the dashboard accepts a custom command (e.g. `start "" "C:\Path\To\MyBar.exe"`) which you can set under the **Voice Settings** panel.

**OpenCodex** is a plug-and-play local gateway that unlocks Codex Desktop for third-party APIs, featuring a premium web dashboard, custom Computer Use engine, and Vision Bridge for text-only models.

## 🌟 Key Features

- **Zero-Config Setup**: Start the server, it auto-patches `~/.codex/config.toml` with backups. No CLI, no manual editing.
- **Premium Web Dashboard** (`http://localhost:8765/dashboard`):
  - 🌐 Bilingual (EN/中文) with instant switch
  - 🔑 API key & endpoint management
  - 📝 Add/delete custom models, toggle visibility in Codex
  - 📡 Live SSE log streaming
  - 🚀 One-click Codex restart
  - ↺ One-click reset to native Codex
- **Custom Computer Use Engine** (PowerShell + User32 SendInput):
  - 🖱️ Native Windows mouse / keyboard / window control
  - 📸 Screenshot capture via `System.Drawing.CopyFromScreen` (BitBlt fallback)
  - 🪟 `EnumWindows`-based window enumeration and focus
  - 🎯 Smooth (stepped) drag, wheel / h-wheel scroll, full keyboard layout
- **Vision Bridge**:
  - 👁️ For text-only models (DeepSeek, etc.)
  - Auto-compresses screenshots via `System.Drawing` (replaces macOS `sips`)
  - Describes screenshots via a multimodal model, injects the description into the prompt
  - Supports any OpenAI-compatible vision model (configurable endpoint, model, API key)

## 🔌 Multi-Protocol Provider Support

OpenCodex is no longer tied to OpenAI-compatible APIs. Each provider can declare its own upstream protocol via a `protocol` field in the dashboard or `providers.json`:

| Protocol | Auth header | Endpoint shape | Adapter |
| --- | --- | --- | --- |
| `openai-compatible` *(default)* | `Authorization: Bearer <key>` | `POST {base_url}/chat/completions` | `providers/openai.ts` |
| `anthropic` | `x-api-key: <key>` + `anthropic-version: 2023-06-01` | `POST {base_url}/v1/messages` | `providers/anthropic.ts` |
| `gemini` | `x-goog-api-key: <key>` | `POST {base_url}/v1beta/models/{model}:generateContent` | `providers/gemini.ts` |
| `ollama` | *(none)* | `POST {base_url}/api/chat` | `providers/ollama.ts` |

The proxy translates between Codex's Anthropic-style Responses API and the upstream protocol on every request (streaming included), so the Codex UI never knows which upstream is actually being called.

### Adding an Anthropic provider

1. Open the dashboard → **API Providers** → **+ Add Provider**.
2. Set `name = "claude"`, `Protocol = "Anthropic"`, `base_url = "https://api.anthropic.com"`, `api_key = "sk-ant-..."`.
3. In the **Models** box, add `claude:claude-sonnet-4-5`.
4. **Save** — Codex will list `claude:claude-sonnet-4-5` in its dropdown.

### Adding a Gemini provider

1. **+ Add Provider** → `name = "gemini"`, `Protocol = "Google Gemini"`, `base_url = "https://generativelanguage.googleapis.com"`, `api_key = "AIza..."`.
2. Models: `gemini:gemini-2.0-flash`, `gemini:gemini-1.5-pro`, etc.
3. **Save**.

### Adding a local Ollama provider

1. Start Ollama locally and `ollama pull llama3.2`.
2. **+ Add Provider** → `name = "ollama"`, `Protocol = "Ollama (Local)"`, `base_url = "http://localhost:11434"`, `api_key = ""` (Ollama needs no key on localhost).
3. Models: `ollama:llama3.2`, `ollama:qwen2.5-coder:7b`, etc.
4. **Save**.

### Verifying the adapter layer

```powershell
node test-adapters.mjs
```

Spins up in-process mock backends for each of the four protocols and asserts the request URL, headers, body translation, and response decoding. All six checks should print `PASS`.

## 🦀 Rust Cross-Platform Core (PoC, dual-path demo)

A Rust crate `core/` replaces the platform-specific PowerShell calls (GDI screenshots, `SendInput` mouse/keyboard, `EnumWindows`) with a portable `OsAdapter` trait. The crate ships a **stdio JSON-RPC bridge** so Node talks to Rust via long-lived child process — no N-API build required.

### Layout

```
core/
├── Cargo.toml          # crate-type = ["rlib"], bin = opencodex-core-bridge
├── src/
│   ├── lib.rs          # pub mod os; pub mod adapter;
│   ├── adapter.rs      # default_adapter(): cfg-gates on platform
│   ├── os/
│   │   ├── mod.rs      # OsAdapter trait + Rect/WindowInfo/MouseButton/KeyCode/...
│   │   ├── windows.rs  # real impl: BitBlt, EnumWindows, SendInput
│   │   ├── macos.rs    # Quartz / CGEvent stub
│   │   └── linux.rs    # X11 / Wayland stub
│   └── bin/opencodex_core.rs   # JSON-RPC stdio bridge binary
├── node-binding/index.cjs       # Node.js binding (singleton, auto-restart)
├── demo.mjs                     # End-to-end dual-path demo
└── examples/                    # (planned) cargo run --example inspect

src/
├── cu/
│   ├── screenshot.ts   # ScreenshotTaker → bridge.screenshot()   (was: PowerShell)
│   ├── actions.ts      # ActionPerformer → bridge.{click,drag,scroll,type,press,windows,focus}
│   ├── core-bridge.ts  # TS glue: loads the .cjs binding, adapts shapes, defaults dryRun=false
│   └── ...             # (other CU helpers — UIA, accessibility, etc.)
└── proxy/
    ├── index.ts        # ProxyServer
    └── ...             # (LLM providers, translator, dashboard)
```

### Bridge ↔ CU layer wiring

The Computer-Use actions that used to spawn `powershell.exe` with
embedded C# P/Invoke now go through a single Rust process via stdio
JSON-RPC. The data flow is:

```
MCP model
   │
   ▼
ProxyServer (src/proxy/index.ts)
   │
   ▼
ActionPerformer / ScreenshotTaker (src/cu/{actions,screenshot}.ts)
   │
   ▼
core-bridge.ts  (src/cu/core-bridge.ts)   ← adapts shapes, defaults dryRun=false
   │
   ▼
Node binding  (core/node-binding/index.cjs)   ← child process, auto-restart
   │
   ▼  stdio JSON-RPC
opencodex-core-bridge.exe  (target/release/)   ← SendInput / BitBlt / EnumWindows
```

The TS layer is intentionally thin — it converts the binding's
string `id` into a number, maps `cmd+shift+l` style combos into the
bridge's `keyboardCombo` form, and forwards everything else
verbatim. Every side-effecting method passes `dryRun: false`
explicitly so the binding's "default-dry" contract is overridden
for the production path.

### Building the whole tree

```powershell
# 1. TypeScript (the existing project, now using the bridge)
$env:RUSTUP_HOME = 'C:\rustup'
$env:CARGO_HOME  = 'C:\cargo'
& 'C:\cargo\bin\rustup.exe' default stable
& 'C:\cargo\bin\cargo.exe' build --manifest-path core\Cargo.toml --bin opencodex-core-bridge --release
npx tsc
```

Produces:
- `target\release\opencodex-core-bridge.exe`  (≈5 MB)
- `dist\cu\{screenshot,actions,core-bridge}.js`
- `dist\proxy\index.js` (and the rest of the project)

### Quick smoke test

```powershell
$env:OPENCODEX_BRIDGE = "C:\...\target\release\opencodex-core-bridge.exe"
node test_cu_bridge.mjs      # Screenshot + getWindows + focusWindow
node test_cu_dry.mjs         # All 9 input methods, dry-run via bridge
node test_opencodex.mjs      # Full MCP server verification suite
```

### Pure Rust end-to-end example

```powershell
cargo run --release --example inspect --manifest-path core/Cargo.toml
```

Expected output (excerpt):

```
[inspect] adapter: OsAdapter
[inspect] dry_run: ON
[inspect] enumerate_windows → 12 visible windows
  [SpeedBall.exe] "SpeedBall" @ 1495,150 212x150
  [douyin.exe] "抖音" @ -7,-7 1721x1033
  ...
[inspect] screenshot(full) → 1707x1067 Rgba8
[inspect] screenshot(800x600 region) → ok
[inspect] focus_window(hwnd=12650082) → ok (dry)
[inspect] mouse_click(150,150, Left) → ok (dry)
[inspect] mouse_click(960,540, Right) → ok (dry)
[inspect] mouse_drag(100,100 → 500,500) → ok (dry)
[inspect] mouse_scroll(960,540, dy=-3) → ok (dry)
[inspect] keyboard_type("hello") → ok (dry)
[inspect] keyboard_press(Enter) → ok (dry)
[inspect] keyboard_combo(Ctrl+Shift+l) → ok (dry)
[inspect] keyboard_combo(Ctrl+a) → ok (dry)
[inspect] run_command("cmd /c echo hi") → exit=0 stdout="hi"
[inspect] DONE — all 12 methods exercised.
```

This example exercises every public method on the `OsAdapter` trait
in dry-run mode, so no real input events are fired. It's ideal for
CI pipelines and quick regression checks — a single `cargo build`
target that validates the entire Rust core without any Node
dependency.

### Running the dual-path demo

```powershell
node --experimental-strip-types core/demo.mjs
```

Expected output (excerpt):

```
── Path 1: Rust core (cdylib-free, stdio JSON-RPC) ─────────────
bridge: C:\Users\...\target\release\opencodex-core-bridge.exe
ping    : pong
screenshot: 1707x1067 PNG (843572 bytes, 128 ms) → demo-screenshot.png
windows  : 12 visible, returned in 4 ms
top 5:
  [SpeedBall.exe] "SpeedBall" @ 1495,150 212x150
  [BaiduNetdiskUnite.exe] "百度网盘" @ 1686,164 160x50
  [douyin.exe] "抖音" @ -7,-7 1721x1033
  ...

── Path 1b: input methods (DRY RUN) ────────────────────────────
focusWindow(hwnd=12650082, dry)
  → { dry_run: true, ok: true }
mouseClick(960, 540, 'left', dry)
  → { dry_run: true, ok: true }
keyboardType('hello from opencodex', dry)
  → { dry_run: true, len: 20, ok: true }
keyboardPress('Enter', dry)
  → { dry_run: true, ok: true }

── Path 1c: runCommand (real) ──────────────────────────────────
  exit_code: 0
  stdout   : "hello from opencodex\r\n"

── Path 2: UIA (PowerShell + UIAutomationClient) ───────────────
process: douyin    title: "抖音"
control-type histogram:
  Window           1
  Pane             1

── Cross-check ─────────────────────────────────────────────────
UIA foreground title: "抖音"
Rust window list contains 1 windows whose title overlaps
matches:
  [douyin.exe] "抖音"
```

The demo shows six things:

1. **Rust path works** — `screenshot()` returns a real PNG of the desktop, `enumerateWindows()` returns 12+ visible windows via `EnumWindows`.
2. **Input methods dispatch correctly** — `focusWindow` / `mouseClick` / `keyboardType` / `keyboardPress` round-trip through the bridge and respect `dry_run: true` (no real `SendInput` is called).
3. **`runCommand` runs for real** — even with dry-run enabled, the `cmd /c echo …` invocation executes and its stdout is captured.
4. **UIA path works** — the PowerShell + `UIAutomationClient` walker correctly identifies the foreground process and walks its control tree.
5. **The two paths agree** — `cross-check` shows the Rust window list contains a window whose title overlaps the UIA-reported foreground title, proving both engines see the same desktop state.
6. **dry-run toggle** — `set_dryRun(false)` restores real input dispatch for the next caller.

### Rust core bridge — public API

| Node binding (`core/node-binding/index.cjs`) | RPC method            | Win32 back-end                                            | Side effect |
| ------------------------------------------- | --------------------- | --------------------------------------------------------- | ----------- |
| `ping()`                                    | `ping`                | —                                                         | none        |
| `screenshot(region?)`                       | `screenshot`          | `BitBlt` + `GetDIBits`                                    | reads screen |
| `enumerateWindows()`                        | `enumerate_windows`   | `EnumWindows` + `GetWindowTextW` + `GetWindowRect`        | none        |
| `setDryRun(on)`                             | `set_dry_run`         | atomic flag                                              | none        |
| `focusWindow(hwnd, opts)`                   | `focus_window`        | `SetForegroundWindow` + `AttachThreadInput` + `SetFocus`  | **yes** (unless `dryRun`) |
| `mouseClick(x, y, btn?, opts)`              | `mouse_click`         | `SetCursorPos` + `SendInput` `MOUSEINPUT`                 | **yes** (unless `dryRun`) |
| `keyboardType(text, opts)`                  | `keyboard_type`       | `SendInput` `KEYBDINPUT` + `KEYEVENTF_UNICODE`            | **yes** (unless `dryRun`) |
| `keyboardPress(key, opts)`                  | `keyboard_press`      | `SendInput` `KEYBDINPUT` virtual-key                      | **yes** (unless `dryRun`) |
| `runCommand(cmd, args?)`                    | `run_command`         | `tokio::process::Command`                                  | spawns child process |

**Dry-run contract:** every `opts.dryRun` defaults to `true` in the binding, so calling `mouseClick(x, y)` without `{ dryRun: false }` will only log to stderr and return `{ ok: true }` — the cursor never moves. To execute a real input event you must explicitly pass `{ dryRun: false }` (or call `setDryRun(false)` once for the process).

### IPC: stdio JSON-RPC vs. N-API

The PoC ships **stdio JSON-RPC** (`option b` from the design doc), with N-API `cdylib` (`option a`) as a future swap. To migrate from PowerShell scripts to the Rust core, replace `src/cu/screenshot.ts` and the corresponding `actions.ts` methods with `await screenshot()` / `await enumerateWindows()` from the Node binding. See `core/src/os/windows.rs` for the per-method API mapping.

## 🪟 Windows-specific Engine Notes

All macOS-specific implementations have been replaced with Windows-native equivalents:

| Concern | macOS (original) | Windows (this port) |
| --- | --- | --- |
| Screenshot | Swift `CGDisplayCreateImage` + `screencapture` | PowerShell `System.Drawing` (`CopyFromScreen`) with `BitBlt` fallback |
| Mouse / Keyboard | Swift `CGEvent` (`mouseClick`, `CGEventPost`) | User32 `SendInput` via embedded C# P/Invoke |
| Window list | `CGWindowListCopyWindowInfo` | `EnumWindows` via P/Invoke |
| Image compression | `sips -Z 1200` | PowerShell `System.Drawing` resize + JPEG quality |
| Process management | `pkill`, `killall` | `Stop-Process` via PowerShell |
| App launch | `open -a Codex.app` | `Start-Process` |
| Voice bar | OpenCodexBar (Swift) | Custom command (configurable, opt-in) |
| Temp paths | hardcoded `/tmp/` | `os.tmpdir()` (resolves to `%TEMP%`) |

## 🚀 Quick Start

### Prerequisites

- **Windows 10 or 11** (PowerShell 5.1+ ships with the OS)
- **Node.js 18+** — https://nodejs.org/
- **Codex Desktop** installed and on PATH (so the `codex` CLI command resolves in your shell)
- (Optional) **uv** — https://docs.astral.sh/uv/. Used for `openai-whisper` STT and `edge-tts` TTS auto-discovery.
- (Optional) **python** on PATH (only if you want to use a custom Python for STT / TTS).

### Install & Run

#### Option A — single command via `start.cmd`

```cmd
cd opencodex-windows
start.cmd
```

The launcher installs dependencies, builds TypeScript, and starts the server.

#### Option B — via PowerShell

```powershell
cd opencodex-windows
.\startup.ps1
```

#### Option C — manual `npm`

```powershell
cd opencodex-windows
npm install
npm start
```

### What happens on first launch

1. The server binds to `http://localhost:8765`.
2. `http://localhost:8765/dashboard` is served.
3. If `~/.codex/config.toml` is unpatched, OpenCodex creates a timestamped backup (`config.toml.bak_<ts>`), injects the `opencodex` model provider, and dispatches a Codex restart in the background.
4. Open the dashboard, add your API key and model names, click **Save** — done.

> Tip: To reset to the native Codex configuration, click **Reset to native Codex** in the dashboard. It removes the managed blocks from `config.toml`, resets the model catalog, and restarts Codex.

## 🧪 Verification

```powershell
node test_opencodex.mjs
```

Verifies screenshot capture, simulated mouse click, simulated keyboard press, and that the HTTP server + dashboard bind correctly. All four checks should report `✅ Success!`.

## 🛠️ Architecture

```
src/
├── server.ts           # MCP server (stdio) + Proxy HTTP server bootstrap
├── cu/
│   ├── screenshot.ts   # PowerShell + System.Drawing screen capture
│   └── actions.ts      # PowerShell + User32 SendInput (mouse / keyboard / windows)
└── proxy/
    ├── index.ts        # HTTP proxy, dashboard routes, Codex config auto-patch
    ├── dashboard.ts    # HTML / CSS / JS for the web dashboard
    ├── visualizer.ts   # Standalone visualizer lab page
    └── translator.ts   # Responses API → Chat Completions, Vision Bridge, image compression
```

## ⚙️ Configuration

- `~/.opencodex/providers.json` — provider list, API keys, base URLs.
- `~/.opencodex/custom_model_catalog.json` — model catalog (auto-managed).
- `~/.opencodex/voice_settings.json` — STT / TTS / VAD / Voice Bar command.
- `~/.codex/config.toml` — Codex Desktop config (auto-patched, with backups).
- `os.tmpdir()\ocb_transcribe.py` — helper script for local Whisper STT.

## 🔐 Notes on Permissions

The first time you run OpenCodex on a fresh Windows machine, PowerShell may show a "Windows Defender SmartScreen prevented an unrecognized app" prompt when the `dist/server.js` spawns `powershell.exe`. This is expected — click **Run anyway** to allow it. To suppress it permanently, run from an elevated PowerShell session:

```powershell
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
```

---

<a id="简体中文"></a>

# 简体中文

> **重要提示:** 原版 [OpenCodexBar](https://github.com/AITabby/opencodex-bar) 是 macOS 原生 SwiftUI 菜单栏应用，**Windows 平台暂未提供**。本项目在仪表盘的「语音伴侣」按钮中**预留了一个自定义启动命令**输入框，您可以在「语音设置」面板中配置任意可执行命令（例如 `start "" "C:\Path\To\MyBar.exe"`）来对接自己的语音伴侣。

**OpenCodex** 是一款即插即用的本地网关，为 Codex Desktop 解锁第三方 API。配备高颜值 Web 控制台、自研 Computer Use 引擎，以及让纯文本模型也能看图操作的 Vision Bridge。

## 🌟 核心特性

- **零配置启动** ：启动后自动修补 `~/.codex/config.toml`，并保留备份。
- **高颜值 Web 控制台** （`http://localhost:8765/dashboard`）：
  - 🌐 中英文一键切换
  - 🔑 图形化管理 API Key 和接口地址
  - 📝 自由增删模型，勾选控制哪些显示在 Codex
  - 📡 实时 SSE 日志流
  - 🚀 一键重启 Codex
  - ↺ 一键还原原生 Codex
- **自研 Computer Use 引擎** （PowerShell + User32 SendInput）：
  - 🖱️ Windows 原生鼠标 / 键盘 / 窗口控制
  - 📸 使用 `System.Drawing.CopyFromScreen` 截图（失败时回退到 `BitBlt`）
  - 🪟 `EnumWindows` 枚举可见窗口并切换焦点
  - 🎯 平滑（阶梯式）拖拽、滚轮 / 横向滚轮、完整键盘布局
- **视觉降级（Vision Bridge）** ：
  - 👁️ 纯文本模型（DeepSeek 等）也能跑 Computer Use
  - 自动压缩截图 → 多模态模型描述 → 注入文字到 Prompt
  - 支持任意 OpenAI 兼容的多模态模型（可配接口、模型名、Key）

## 🔌 多协议上游支持

OpenCodex 不再局限于 OpenAI 兼容 API。每一个 Provider 都可以在仪表盘或 `providers.json` 中通过 `protocol` 字段声明自己的上游协议：

| 协议 | 鉴权 Header | 接口形态 | 适配器 |
| --- | --- | --- | --- |
| `openai-compatible` *(默认)* | `Authorization: Bearer <key>` | `POST {base_url}/chat/completions` | `providers/openai.ts` |
| `anthropic` | `x-api-key: <key>` + `anthropic-version: 2023-06-01` | `POST {base_url}/v1/messages` | `providers/anthropic.ts` |
| `gemini` | `x-goog-api-key: <key>` | `POST {base_url}/v1beta/models/{model}:generateContent` | `providers/gemini.ts` |
| `ollama` | *(无)* | `POST {base_url}/api/chat` | `providers/ollama.ts` |

代理层会把 Codex 的 Anthropic 风格 Responses API 与上游协议做实时转换（含流式 SSE），所以 Codex UI 完全无感它实际在跟谁对话。

### 添加 Anthropic 提供商

1. 打开仪表盘 → **API Providers** → **+ Add Provider**。
2. 填 `name = "claude"`，`Protocol = "Anthropic"`，`base_url = "https://api.anthropic.com"`，`api_key = "sk-ant-..."`。
3. 在「模型」框中添加 `claude:claude-sonnet-4-5`。
4. 点 **保存** —— `claude:claude-sonnet-4-5` 就会出现在 Codex 下拉框中。

### 添加 Google Gemini 提供商

1. **+ Add Provider** → `name = "gemini"`，`Protocol = "Google Gemini"`，`base_url = "https://generativelanguage.googleapis.com"`，`api_key = "AIza..."`。
2. 模型行：`gemini:gemini-2.0-flash`、`gemini:gemini-1.5-pro` 等。
3. **保存**。

### 添加本地 Ollama 提供商

1. 启动本地 Ollama 并 `ollama pull llama3.2`。
2. **+ Add Provider** → `name = "ollama"`，`Protocol = "Ollama (Local)"`，`base_url = "http://localhost:11434"`，`api_key = ""`（本机无需 Key）。
3. 模型行：`ollama:llama3.2`、`ollama:qwen2.5-coder:7b` 等。
4. **保存**。

### 验证 Adapter 层

```powershell
node test-adapters.mjs
```

该脚本会在内存里为四种协议各起一个 mock 后端，断言请求 URL、Headers、请求体转换与响应解码是否正确。预期六项检查全部输出 `PASS`。

## 🪟 Windows 引擎替换说明

所有 macOS 专属实现均已替换为 Windows 原生方案：

| 关注点 | macOS（原版） | Windows（本端口） |
| --- | --- | --- |
| 截图 | Swift `CGDisplayCreateImage` + `screencapture` | PowerShell `System.Drawing`（`CopyFromScreen`，失败回退 `BitBlt`） |
| 鼠标 / 键盘 | Swift `CGEvent` | User32 `SendInput`（嵌入式 C# P/Invoke） |
| 窗口列表 | `CGWindowListCopyWindowInfo` | `EnumWindows`（P/Invoke） |
| 图像压缩 | `sips -Z 1200` | PowerShell `System.Drawing` 缩放 + JPEG 质量参数 |
| 进程管理 | `pkill` / `killall` | `Stop-Process`（PowerShell） |
| 应用启动 | `open -a Codex.app` | `Start-Process` |
| 语音伴侣 | OpenCodexBar（Swift） | 自定义命令（可选配） |
| 临时路径 | 硬编码 `/tmp/` | `os.tmpdir()`（即 `%TEMP%`） |

## 🚀 快速上手

### 准备工作

- **Windows 10 或 11**（系统自带 PowerShell 5.1+）
- **Node.js 18+** — https://nodejs.org/
- **已安装 Codex Desktop**，且 `codex` 命令在 PATH 中
- （可选）**uv** — https://docs.astral.sh/uv/。本地 Whisper 和 edge-tts 自动通过 `uvx` 启动。
- （可选）`python` 在 PATH 中（仅当您想用自定义 Python 跑 STT / TTS）。

### 安装与启动

#### 方式 A —— `start.cmd` 一键启动

```cmd
cd opencodex-windows
start.cmd
```

启动器会先安装依赖、构建 TypeScript，然后启动服务器。

#### 方式 B —— PowerShell

```powershell
cd opencodex-windows
.\startup.ps1
```

#### 方式 C —— 手动 `npm`

```powershell
cd opencodex-windows
npm install
npm start
```

### 首次启动行为

1. 服务器监听 `http://localhost:8765`。
2. 提供 `http://localhost:8765/dashboard` 控制台页面。
3. 若 `~/.codex/config.toml` 尚未打过补丁，OpenCodex 会先创建带时间戳的备份（`config.toml.bak_<ts>`），然后注入 `opencodex` 模型提供者，并在后台派发一次 Codex 重启。
4. 打开控制台，填写 API Key 和模型名，点击 **保存** 即可使用。

> 提示：若要还原到 Codex 原生配置，请点击控制台中的「还原到原生 Codex」。它会移除 `config.toml` 中由 OpenCodex 管理的块，重置模型目录，并重启 Codex。

## 🧪 验证测试

```powershell
node test_opencodex.mjs
```

验证截图捕获、模拟鼠标点击、模拟键盘按键以及 HTTP 服务器 / 控制台是否正常绑定。预期四个步骤均显示 `✅ Success!`。

## 🛠️ 项目结构

```
src/
├── server.ts           # MCP 服务器（stdio）+ HTTP 代理服务器引导
├── cu/
│   ├── screenshot.ts   # PowerShell + System.Drawing 截图
│   └── actions.ts      # PowerShell + User32 SendInput（鼠标 / 键盘 / 窗口）
└── proxy/
    ├── index.ts        # HTTP 代理、控制台路由、Codex 配置自动补丁
    ├── dashboard.ts    # Web 控制台 HTML / CSS / JS
    ├── visualizer.ts   # 独立动效实验页面
    ├── translator.ts   # Responses API → Chat Completions 转换、Vision Bridge、图像压缩
    ├── poc/            # 企业级 PoC（多实例、mDNS、WS 隧道、用量、配额）
    │   ├── multi-instance-manager.ts
    │   ├── mdns-broadcast.ts
    │   ├── ws-tunnel.ts
    │   ├── usage-tracker.ts
    │   └── quota-alert.ts
    ├── cu-v2/          # Computer-Use v2 PoC
    │   ├── cu-v2-uia.ts        # UIA（PowerShell + UIAutomationClient）
    │   ├── cu-v2-playwright.ts # Playwright（跨平台，仅浏览器）
    │   ├── extension/         # Chrome MV3 扩展（暂缓）
    │   └── RECOMMENDATION.md  # 选型结论：Playwright 为主，UIA 兜底
    └── providers/      # 可插拔的上游 API 适配器（每种协议一个文件）
        ├── types.ts    #   - ProviderAdapter 接口、getAdapter() 工厂
        ├── openai.ts   #   - OpenAI 兼容 /chat/completions
        ├── anthropic.ts#   - Anthropic /v1/messages（含 SSE event parser）
        ├── gemini.ts   #   - Google Gemini :generateContent
        └── ollama.ts   #   - 本地 Ollama /api/chat

core/                   # Rust 跨平台 OS 适配器（PoC）
├── Cargo.toml          #   - rlib + cdylib + bin 目标
├── src/
│   ├── lib.rs          #   - pub mod os; pub mod adapter;
│   ├── adapter.rs      #   - 按 target_os 选择 default_adapter()
│   ├── os/{mod,windows,macos,linux}.rs
│   └── bin/opencodex_core.rs  # stdio JSON-RPC bridge
├── node-binding/index.cjs     # Node 绑定（长连接单例）
├── demo.mjs                   # 端到端双路径演示
└── examples/inspect.rs
```

## ⚙️ 配置文件

- `~/.opencodex/providers.json` — 提供商列表、API Key、Base URL。
- `~/.opencodex/custom_model_catalog.json` — 模型目录（自动维护）。
- `~/.opencodex/voice_settings.json` — STT / TTS / VAD / 语音伴侣启动命令。
- `~/.codex/config.toml` — Codex Desktop 配置（自动补丁，含备份）。
- `os.tmpdir()\ocb_transcribe.py` — 本地 Whisper 辅助脚本。

## 🔐 权限说明

在全新的 Windows 机器上首次运行 OpenCodex 时，当 `dist/server.js` 派生 `powershell.exe` 时可能会弹出「Windows Defender SmartScreen 阻止了无法识别的应用」提示——这是正常现象，点击「仍要运行」即可。若希望永久抑制该提示，请在管理员 PowerShell 中执行：

```powershell
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
```
