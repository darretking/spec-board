@echo off
rem Rebuild Specboard after pulling or changing code: installs dependencies, then builds the
rem server and the web UI into dist\.
rem   rebuild-specboard.bat          rebuild only
rem   rebuild-specboard.bat start    rebuild, then start Specboard
rem A Specboard server that is already running keeps the old code until you restart it.

setlocal
title Specboard rebuild
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install Node.js 22.13 or newer from https://nodejs.org and try again.
  goto :fail
)

echo Installing dependencies...
call npm install --no-audit --no-fund
if errorlevel 1 goto :fail

echo.
echo Building Specboard...
call npm run build
if errorlevel 1 goto :fail

echo.
echo Build finished.
if /i "%~1"=="start" (
  node dist\cli\index.js start
  if errorlevel 1 goto :fail
  exit /b 0
)
echo If Specboard is running, restart it to use the new build:
echo   press Ctrl+C in its window, then run start-specboard.bat
pause
exit /b 0

:fail
echo.
echo The rebuild failed. See the message above.
pause
exit /b 1
