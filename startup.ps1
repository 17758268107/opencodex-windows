# ════════════════════════════════════════════════════════════════════
#  OpenCodex Windows Startup Script
#  PowerShell equivalent of the macOS `startup.sh`.
#
#  - Detects existing OpenCodex Windows server on port 8765
#  - Cleans up zombie processes
#  - Installs dependencies on first run
#  - Builds TypeScript sources
#  - Launches the unified HTTP + MCP server
# ════════════════════════════════════════════════════════════════════

$ErrorActionPreference = 'Stop'

Set-Location -LiteralPath $PSScriptRoot

function Log($msg) {
    Write-Host "[OpenCodex] $msg"
}

# ── 1. Sanity checks ──────────────────────────────────────────────
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Log "Node.js is required but was not found on PATH."
    Log "Install Node.js v18+ from https://nodejs.org/ and try again."
    exit 1
}

$nodeVer = node -p "process.versions.node"
Log "Detected Node.js v$nodeVer"

# ── 2. Detect / clean up existing server on port 8765 ────────────
$existing = Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue
if ($existing) {
    $pids = ($existing | Select-Object -ExpandProperty OwningProcess) | Sort-Object -Unique
    foreach ($pid in $pids) {
        $proc = Get-Process -Id $pid -ErrorAction SilentlyContinue
        if ($proc) {
            Log "Stopping previous server: $($proc.ProcessName) (PID $pid)"
            try { Stop-Process -Id $pid -Force -ErrorAction Stop } catch {}
        }
    }
    Start-Sleep -Milliseconds 500
}

# ── 3. Install dependencies on first run ─────────────────────────
if (-not (Test-Path "node_modules")) {
    Log "Installing dependencies (first run)..."
    & npm install
    if ($LASTEXITCODE -ne 0) {
        Log "npm install failed."
        exit 1
    }
}

# ── 4. Build TypeScript ───────────────────────────────────────────
if (-not (Test-Path "dist\server.js")) {
    Log "Building TypeScript sources..."
    & npm run build
    if ($LASTEXITCODE -ne 0) {
        Log "Build failed."
        exit 1
    }
}

# ── 5. Launch ─────────────────────────────────────────────────────
Log "Starting OpenCodex Windows server..."
Log "Dashboard will be available at http://localhost:8765/dashboard"
node "dist\server.js"
