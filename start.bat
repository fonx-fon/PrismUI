@echo off
setlocal
cd /d "%~dp0"
rem After an in-app update start.bat calls itself again: with --after-update when the files were replaced,
rem with --no-browser when replacing failed and the old version starts again. In both cases the open page
rem reloads by itself, so the server opens no new browser tab.
rem Clear them first so values left in this window from an older run are never used.
set "PRISMUI_AFTER_UPDATE="
set "PRISMUI_NO_BROWSER="
if "%~1"=="--after-update" set "PRISMUI_AFTER_UPDATE=1"
if "%~1"=="--after-update" set "PRISMUI_NO_BROWSER=1"
if "%~1"=="--no-browser" set "PRISMUI_NO_BROWSER=1"
rem Tells the server that it was started by start.bat, which can apply an update (exit code 42).
set "PRISMUI_LAUNCHER=1"

rem PrismUI always uses the uv inside its own folder (.tools\uv), never a uv installed on this PC.
rem The program itself lives in app\. Your data (userdata, .venv, .tools, .cache, logs ...) stays next to this file.
rem Python, caches and tools also stay in .tools, so deleting the PrismUI folder leaves nothing behind.
rem If .tools\uv is missing, app\scripts\install-uv.ps1 asks first, then installs the version pinned in app\engines.json.
rem Keep this file ASCII only: cmd misreads UTF-8 batch files. Messages for people live in the .ps1.

set "APP=%~dp0app"
set "TOOLS=%~dp0.tools"
set "UV=%TOOLS%\uv\uv.exe"

if exist "%UV%" goto run

rem When start.bat is opened from PowerShell 7, PSModulePath still lists PowerShell 7's module folders,
rem and Windows PowerShell 5.1 then loads modules it cannot run (Get-FileHash, Expand-Archive ... fail).
rem Without PSModulePath, Windows PowerShell 5.1 uses only its own default module folders.
rem The inner setlocal keeps this to the install step, so the server below always gets the original PSModulePath.
setlocal
set "PSModulePath="
powershell -NoProfile -ExecutionPolicy Bypass -File "%APP%\scripts\install-uv.ps1" -Dest "%TOOLS%\uv" -Manifest "%APP%\engines.json"
if errorlevel 1 (
  endlocal
  pause
  exit /b 1
)
endlocal

:run
rem Drop uv settings that come from this PC's environment (UV_NO_CONFIG, UV_PROJECT_ENVIRONMENT,
rem UV_PYTHON, UV_INDEX_URL, UV_OFFLINE ...): they would break the isolation or the first setup.
rem Only network settings people may need behind a proxy are kept.
rem The 2>nul goes first: "set UV_ 2>nul" would look for names starting with "UV_ " (with the space).
for /f "delims==" %%i in ('2^>nul set UV_^| findstr /b /i /v "UV_NATIVE_TLS= UV_HTTP_TIMEOUT= UV_HTTP_RETRIES= UV_REQUEST_TIMEOUT= UV_CONCURRENT_DOWNLOADS= UV_CONCURRENT_BUILDS= UV_CONCURRENT_INSTALLS="') do set "%%i="
set "VIRTUAL_ENV="
set "PYTHONHOME="
set "PYTHONPATH="
set "UV_CACHE_DIR=%TOOLS%\cache"
set "UV_PYTHON_INSTALL_DIR=%TOOLS%\python"
set "UV_PYTHON_BIN_DIR=%TOOLS%\python\bin"
set "UV_TOOL_DIR=%TOOLS%\tool"
set "UV_TOOL_BIN_DIR=%TOOLS%\tool\bin"
rem Without this, uv writes a lock file to %APPDATA%\uv\credentials when it looks at an extra package index.
set "UV_CREDENTIALS_DIR=%TOOLS%\credentials"
rem Use only Pythons that uv installed into .tools (not a Python installed on this PC)
set "UV_PYTHON_PREFERENCE=only-managed"
rem An empty config file: the PC's uv settings (%APPDATA%\uv\uv.toml etc.) are not read.
rem UV_NO_CONFIG is not used because it also ignores .python-version.
set "UV_CONFIG_FILE=%APP%\scripts\uv-isolated.toml"
rem Keep the environment (.venv) next to this file, outside app\, so replacing app\ does not remove it.
set "UV_PROJECT_ENVIRONMENT=%~dp0.venv"

rem --directory makes app\ uv's working folder: uv reads app\.python-version and runs app\server.py,
rem never an old server.py or .python-version left next to this file by an older version.
"%UV%" --directory "%APP%" run server.py
set "RC=%ERRORLEVEL%"

rem Exit code 42: the server downloaded and checked an update in .cache\update. Apply it and start again.
rem Compare with == (if errorlevel 42 would also match 43 and above).
rem Everything up to calling start.bat again is inside one pair of parentheses: cmd reads the whole block first,
rem so it is not confused when apply.ps1 replaces this start.bat. %~f0 is expanded when the block is read.
rem The two endlocal close the inner and the first setlocal, so nothing is carried over to the new start.bat.
rem Without call, the new start.bat runs from the top and never returns here.
rem apply.ps1 exits with 1 when it did not replace the files (the old version is still in place).
if "%RC%"=="42" if exist "%~dp0.cache\update\ready.json" if exist "%~dp0.cache\update\apply.ps1" (
  setlocal
  set "PSModulePath="
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0.cache\update\apply.ps1" -Root "%~dp0."
  if errorlevel 1 (
    endlocal
    endlocal
    "%~f0" --no-browser
  ) else (
    endlocal
    endlocal
    "%~f0" --after-update
  )
)

rem The first start after an update failed: show where the old version was kept and how to go back.
if defined PRISMUI_AFTER_UPDATE if not "%RC%"=="0" if exist "%~dp0.cache\update\apply.ps1" (
  setlocal
  set "PSModulePath="
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0.cache\update\apply.ps1" -Root "%~dp0." -Explain
  endlocal
)
pause
