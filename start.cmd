@echo off
echo ========================================
echo  OpenCodex Windows - Starting...
echo ========================================
echo.

echo [1/3] Installing dependencies...
call npm install
if errorlevel 1 (
    echo ERROR: npm install failed
    pause
    exit /b 1
)

echo.
echo [2/3] Building TypeScript...
call npx tsc
if errorlevel 1 (
    echo ERROR: TypeScript build failed
    pause
    exit /b 1
)

echo.
echo [3/3] Starting server...
echo.
echo Dashboard: http://localhost:8765/dashboard
echo.
node dist/server.js
