@echo off
setlocal
cd /d "%~dp0"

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
pause
