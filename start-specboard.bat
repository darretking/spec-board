@echo off
rem Start Specboard: double-click this file, or run it from a terminal.
rem   start-specboard.bat          start the server and open the board in your browser
rem   start-specboard.bat build    rebuild first (after pulling new code), then start
rem Stop the server with Ctrl+C in this window (or just close the window).

setlocal
title Specboard
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install Node.js 22.13 or newer from https://nodejs.org and try again.
  goto :fail
)

if not exist "node_modules\" (
  echo Installing dependencies ^(first run^)...
  call npm install
  if errorlevel 1 goto :fail
)

if /i "%~1"=="build" goto :build
if not exist "dist\cli\index.js" goto :build
goto :start

:build
echo Building Specboard...
call npm run build
if errorlevel 1 goto :fail

:start
node dist\cli\index.js start
if errorlevel 1 goto :fail
exit /b 0

:fail
echo.
echo Specboard did not start. See the message above.
pause
exit /b 1
