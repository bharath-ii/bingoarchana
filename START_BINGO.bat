@echo off
title Notebook Bingo - College Multiplayer Server
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
    echo.
    echo [ERROR] Node.js is not installed on this computer.
    echo Please install Node.js LTS from https://nodejs.org and try again.
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo Installing required packages for the first time...
    call npm install
    if %errorlevel% neq 0 (
        echo.
        echo [ERROR] Package installation failed. Check your internet connection.
        pause
        exit /b 1
    )
)

echo.
echo Starting Notebook Bingo...
echo Keep this black window open while you and your friends play!
echo.
node server.js --open
pause
