@echo off
setlocal
cd /d "%~dp0"

rem Order to find uv:
rem   1. uv installed inside the PrismUI folder (.tools\uv)
rem   2. uv already on this PC (PATH, or the official installer's default place)
rem   3. none: scripts\install-uv.ps1 asks first, then installs it into .tools\uv
rem When the folder-local uv is used, Python and caches also stay in .tools (no system-wide changes).
rem Keep this file ASCII only: cmd misreads UTF-8 batch files. Messages for people live in the .ps1.

set "TOOLS=%~dp0.tools"
set "UV="

if exist "%TOOLS%\uv\uv.exe" goto use_local

for /f "delims=" %%i in ('where uv 2^>nul') do if not defined UV set "UV=%%i"
if not defined UV if exist "%USERPROFILE%\.local\bin\uv.exe" set "UV=%USERPROFILE%\.local\bin\uv.exe"
if defined UV goto run

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-uv.ps1" -Dest "%TOOLS%\uv"
if errorlevel 1 (
  pause
  exit /b 1
)

:use_local
set "UV=%TOOLS%\uv\uv.exe"
set "UV_CACHE_DIR=%TOOLS%\cache"
set "UV_PYTHON_INSTALL_DIR=%TOOLS%\python"
set "UV_PYTHON_BIN_DIR=%TOOLS%\python\bin"
set "UV_TOOL_DIR=%TOOLS%\tool"
set "UV_TOOL_BIN_DIR=%TOOLS%\tool\bin"

:run
"%UV%" run server.py
pause
