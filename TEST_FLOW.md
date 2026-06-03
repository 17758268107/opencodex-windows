# OpenCodex Windows — Test Flow

End-to-end manual verification steps for the Windows port.

## 0. Prerequisites

- Windows 10 / 11
- Node.js 18+ (`node -v` should print v18 or higher)
- Codex Desktop installed and `codex` available on PATH (`codex --version` should print a version)
- PowerShell 5.1+ (already on Windows)

```powershell
node -v
codex --version
powershell -Command "$PSVersionTable.PSVersion"
```

## 1. Build & install

```powershell
cd opencodex-windows
npm install
```

`npm install` triggers `postinstall` which runs `tsc`. The build should complete without errors.

Expected output:
```
> opencodex-windows@0.1.0 postinstall
> tsc
```

After this, you should see a `dist\` folder:

```powershell
Get-ChildItem dist
```

## 2. Run the smoke test

```powershell
node test_opencodex.mjs
```

Expected output (with the test cursor moved to a non-fatal area):
```
🧪 Starting OpenCodex Core Integration Verification

📸 [1/4] Verifying Screenshot Capture...
   ✅ Success! Screenshot size: <N> KB

🖱️  [2/4] Verifying Mouse coordinates clicking...
   ✅ Success! click(150, 150) simulated successfully

⌨️  [3/4] Verifying keyboard press simulation...
   ✅ Success! pressKey("esc") simulated successfully

🌐  [4/4] Verifying Proxy HTTP Server and Dashboard bindings...
   ✅ Success! Health check responded: {"status":"ok","version":"1.0.0","opencodex":true,"platform":"win32"}
   ✅ Success! Web Dashboard rendered successfully (HTTP 200)

✨ Verification Suite Completed!
```

> **Note:** The mouse and keyboard tests actually drive the OS input stream, so be sure your cursor is over a non-fatal area (e.g. the desktop) before running.

## 3. Start the server

```powershell
npm start
```

The server prints something like:
```
[OpenCodex] Loaded providers configuration: C:\Users\<you>\.opencodex\providers.json
[OpenCodex] Written helper python script to C:\Users\<you>\AppData\Local\Temp successfully.
[OpenCodex] Checking logs_2.sqlite size: <N> MB
[OpenCodex] Unified HTTP server listening on port 8765
[OpenCodex] Web Dashboard UI → http://localhost:8765/dashboard
[OpenCodex] Dashboard → http://localhost:8765/dashboard
[OpenCodex] MCP Server connected and ready.
```

Open http://localhost:8765/dashboard in your browser.

## 4. Auto-patch verification

If `~/.codex/config.toml` did not already have `# >>> opencodex managed >>>`, OpenCodex creates a backup and patches it. Confirm:

```powershell
Get-ChildItem $env:USERPROFILE\.codex
```

You should see:
- `config.toml` (now contains a managed block referencing the opencodex model provider)
- `config.toml.bak_<timestamp>` (the original backup)

Re-run `npm start` and verify the patch message no longer appears.

## 5. Dashboard walkthrough

1. Switch the language between English and 中文. UI strings should refresh instantly.
2. Add an API key and a base URL. Click **Save** — the config file at `~/.opencodex/providers.json` should be updated.
3. Add a model name in the Models section. Click **Save** — the model catalog at `~/.opencodex/custom_model_catalog.json` should be updated.
4. Verify the live log panel updates as you click **Test Log**.
5. Click **Restart Codex** — the dashboard should report success, and the Codex Desktop process should respawn (if it was running).
6. Click **Reset to native Codex** — the managed blocks in `config.toml` should be removed and the catalog reset to `{"models": []}`.

## 6. Computer Use (MCP) test

Use any MCP-compatible host (e.g. Codex Desktop with the opencodex model). The MCP server should advertise these tools:

- `screenshot`
- `click`
- `drag`
- `scroll`
- `page_scroll`
- `type_text`
- `press_key`
- `get_windows`
- `focus_window`

A minimal end-to-end test from a model:

```
Take a screenshot, then click at (200, 200) and take another screenshot.
```

The model should receive two `[OpenCodexScreenshotCached: ...]` placeholders, which are then expanded by the Vision Bridge (or shown directly to native-vision models).

## 7. Voice settings (optional)

The dashboard exposes STT / TTS engines that work on Windows out of the box:

- **STT engines**: `local-whisper` (uses `uvx --with openai-whisper` if `uv` is on PATH), `openai-compatible` (POST to `/audio/transcriptions`).
- **TTS engines**: `edge-tts` (uses `uvx edge-tts` or `edge-tts` on PATH), `kokoro` (POST to `http://127.0.0.1:8766/tts`), `openai-compatible` (POST to `/audio/speech`).

To test local Whisper on Windows:

```powershell
# Install uv (one-time)
irm https://astral.sh/uv/install.ps1 | iex
```

Then in the dashboard pick `local-whisper` and use the dashboard's voice buttons.

To test Edge-TTS:

```powershell
uv tool install edge-tts
```

The dashboard's TTS button should now play audio through the configured voice.

## 8. Stopping the server

Press `Ctrl+C` in the terminal where the server is running. The HTTP server, MCP server, and any in-flight PowerShell child processes will be terminated. The temp helper script at `%TEMP%\ocb_transcribe.py` is left in place for reuse on the next run.

## 9. Troubleshooting

- **"Cannot find module './proxy/index.js'"** — you skipped `npm install`. Run `npm install` first; the `postinstall` script builds the project.
- **"PowerShell ... execution of scripts is disabled"** — run `Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned` from a regular (non-admin) PowerShell.
- **Screenshot returns 0 bytes** — your PowerShell session may be sandboxed (e.g. under a CI runner without a desktop). Run from a normal interactive desktop session.
- **`uvx` not found** — install `uv` (https://docs.astral.sh/uv/). The local Whisper STT and edge-tts TTS will fall back to a system `python` and `edge-tts` respectively, but `uvx` is recommended for clean dependency isolation.
- **MCP server doesn't connect** — the server uses stdio transport. Make sure the host (Codex Desktop) is configured to launch `node dist/server.js` as the MCP server, with the `cwd` set to the `opencodex-windows` directory.
