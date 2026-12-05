# 配布用 zip から起動できるかの確認（GitHub Actions の windows-latest で動かす）
# 1. リリースと同じ git archive で zip を作って展開する
# 2. uv がない状態で start.bat を動かし、uv を入れるか聞かれたら Y と答える
# 3. サーバーが立ち上がり、画面のファイルと API が返ることを確かめる
# 生成（GPU・ComfyUI / Forge）は確かめない。そこは開発中に実際の環境で確かめている
param(
    [string]$Work = (Join-Path $env:RUNNER_TEMP 'smoke'),
    [int]$TimeoutSec = 900
)
$ErrorActionPreference = 'Stop'
$port = 7870
$base = "http://127.0.0.1:$port"

# ---------- 1. zip を作って展開 ----------
if (Test-Path $Work) { Remove-Item -Recurse -Force $Work }
New-Item -ItemType Directory -Force $Work | Out-Null
$zip = Join-Path $Work 'PrismUI.zip'
git archive --format=zip --prefix=PrismUI/ -o $zip HEAD
if ($LASTEXITCODE -ne 0) { throw 'git archive failed' }
Expand-Archive -Path $zip -DestinationPath $Work
$app = Join-Path $Work 'PrismUI'
foreach ($f in 'start.bat', 'scripts\install-uv.ps1', 'server.py', 'pyproject.toml', 'uv.lock', '.python-version', 'static\index.html') {
    if (-not (Test-Path (Join-Path $app $f))) { throw "zip に $f がありません" }
}
$bat = [IO.File]::ReadAllBytes((Join-Path $app 'start.bat'))
if (($bat | Where-Object { $_ -gt 127 }).Count) { throw 'start.bat に ASCII 以外の文字があります' }
Write-Host "zip OK: $app"

# ---------- 2. uv がない状態で start.bat ----------
# PATH から uv のあるフォルダを外し、公式の入れ方の既定の場所にもないことを確かめる
$env:Path = ($env:Path -split ';' | Where-Object { $_ -and -not (Test-Path (Join-Path $_ 'uv.exe')) }) -join ';'
$localUv = Join-Path $env:USERPROFILE '.local\bin\uv.exe'
if (Test-Path $localUv) { Rename-Item $localUv 'uv.exe.smoke-hidden' }
if (Get-Command uv -ErrorAction SilentlyContinue) { throw 'uv を PATH から外せませんでした' }

$answer = Join-Path $Work 'answer.txt'
Set-Content -Path $answer -Value 'y' -Encoding ascii
$out = Join-Path $Work 'start.out.log'
$err = Join-Path $Work 'start.err.log'
$proc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', "`"$app\start.bat`"" -WorkingDirectory $app `
    -RedirectStandardInput $answer -RedirectStandardOutput $out -RedirectStandardError $err -PassThru -NoNewWindow

function Show-Logs {
    foreach ($f in $out, $err) {
        if (Test-Path $f) { Write-Host "----- $(Split-Path $f -Leaf) -----"; Get-Content $f -Encoding utf8 | Write-Host }
    }
}

try {
    # ---------- 3. 立ち上がるまで待って確かめる ----------
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $state = $null
    while ((Get-Date) -lt $deadline) {
        if ($proc.HasExited) { Show-Logs; throw "start.bat が途中で終了しました（終了コード $($proc.ExitCode)）" }
        try { $state = Invoke-RestMethod "$base/api/setup/state" -TimeoutSec 5; break } catch { Start-Sleep -Seconds 5 }
    }
    if (-not $state) { Show-Logs; throw "$TimeoutSec 秒待っても起動しませんでした" }
    if ($state.needed -ne $true) { throw "まっさらな状態なのに、かんたん設定が必要と判定されませんでした: $($state | ConvertTo-Json -Compress)" }

    # 画面のファイル（/ は localhost への転送になるので、転送先と JS を確かめる）
    # Invoke-WebRequest は転送を返すだけの応答をエラーにするので、curl で状態コードと転送先を見る
    $code, $loc = (& curl.exe -s -o NUL -w '%{http_code} %{redirect_url}' "$base/") -split ' ', 2
    if ($code -ne '307' -or $loc -notlike 'http://localhost*') { throw "/ の転送が想定と違います: $code $loc" }
    $js = Invoke-WebRequest "$base/js/main.js"
    if ($js.StatusCode -ne 200 -or $js.Content -notmatch 'initSetup') { throw '/js/main.js が返りません' }
    $cfg = Invoke-RestMethod "$base/api/config"
    if (-not $cfg.profiles) { throw '/api/config が想定と違います' }

    # uv がフォルダ内に入り、Python 3.12 の環境ができていること
    if (-not (Test-Path (Join-Path $app '.tools\uv\uv.exe'))) { throw '.tools\uv\uv.exe がありません' }
    $pyver = (Select-String -Path (Join-Path $app '.venv\pyvenv.cfg') -Pattern '^version_info = (.+)$').Matches[0].Groups[1].Value
    if ($pyver -notlike '3.12.*') { throw "Python が 3.12 ではありません: $pyver" }

    Show-Logs
    Write-Host "OK: start.bat から起動できました（Python $pyver）"
}
finally {
    if (-not $proc.HasExited) { & taskkill /T /F /PID $proc.Id | Out-Null }
    if (Test-Path "$localUv.smoke-hidden") { Rename-Item "$localUv.smoke-hidden" 'uv.exe' }
}
