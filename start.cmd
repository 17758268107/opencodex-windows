@echo off
REM ════════════════════════════════════════════════════════════════════
REM  OpenCodex Windows Launcher
REM  Builds (if needed) and starts the OpenCodex Windows server.
REM ════════════════════════════════════════════════════════════════════

setlocal EnableExtensions EnableDelayedExpansion

cd /d "%~dp0"

REM ─── Sanity checks ───
where node >nul 2>nul
if errorlevel 1 (
    echo [OpenCodex] Node.js is required but not found on PATH.
    echo [OpenCodex] Please install Node.js v18+ from https://nodejs.org/
    exit /b 1
)

for /f "tokens=1" %%v in ('node -p "process.versions.node"') do set NODE_VER=%%v
echo [OpenCodex] Detected Node.js v%NODE_VER%

REM ─── Install dependencies on first run ───
if not exist "node_modules" (
    echo [OpenCodex] Installing dependencies...
    call npm install
    if errorlevel 1 (
        echo [OpenCodex] npm install failed.
        exit /b 1
    )
) else (
    REM ─── Build if dist is missing or stale ───
    if not exist "dist\server.js" (
        echo [OpenCodex] Building TypeScript sources...
        call npm run build
        if errorlevel 1 (
            echo [OpenCodex] Build failed.
            exit /b 1
        )
    )
)

echo [OpenCodex] Starting server on http://localhost:8765/dashboard
echo.
node dist\server.js
