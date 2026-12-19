@echo off
rem KeyPilot - Doubao Skill launcher (ASCII only, keep this file non-UTF8-safe)
rem Usage: kp.cmd list / doctor / screenshot / <toolname> "{json}"
chcp 65001 >nul
setlocal
set "KP_HOME=%~dp0"
set "NODE_EXE="
where node >nul 2>nul && set "NODE_EXE=node"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_EXE (
  echo NODE_NOT_FOUND: install Node.js 20+ or add node to PATH
  exit /b 3
)
"%NODE_EXE%" "%KP_HOME%kp.js" %*
exit /b %ERRORLEVEL%
