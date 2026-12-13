# 配布用 zip から起動できるかの確認（GitHub Actions の windows-latest で動かす）
# 1. リリースと同じスクリプト（build-zip.py。片付けの一覧も入る）で zip を作る
#    本体を app/ に分ける前の版（直下に server.py がある最新のタグ）を先に展開し、自作のワークフローと
#    書き換えた同梱ワークフローを置いてから、新しい zip を上書き展開する（docs/self-update.md 8 章の移行）
# 2. PC に uv がある状態（PATH に偽の uv）で start.bat を動かし、.tools\uv を入れるか聞かれたら Y と答える
#    start.bat は PC の uv を使わず、engines.json に固定した版を .tools\uv に入れて使うはず
# 3. サーバーが立ち上がり、画面のファイルと API が返ることを確かめる
# 4. 前の版の本体が .cache\obsolete に片付き、自作と書き換えたワークフローが残っていることを確かめる
# リポジトリの直下で動かす。過去のタグを使うので、checkout は fetch-depth: 0 にしておく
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
python .github/scripts/build-zip.py $zip HEAD
if ($LASTEXITCODE -ne 0) { throw 'build-zip.py failed' }
$app = Join-Path $Work 'PrismUI'

# 分ける前の版（直下に server.py がある最新の v* タグ。build-zip.py と同じく HEAD から辿れるものだけ）
$oldTag = git tag --list 'v*' --merged HEAD --sort=-v:refname | Where-Object { git ls-tree --name-only $_ server.py } | Select-Object -First 1
if ($oldTag) {
    $oldZip = Join-Path $Work 'old.zip'
    git archive --format=zip --prefix=PrismUI/ -o $oldZip $oldTag
    if ($LASTEXITCODE -ne 0) { throw "git archive $oldTag failed" }
    Expand-Archive -Path $oldZip -DestinationPath $Work
    $mine = Join-Path $app 'workflows\smoke-mine.json'
    Copy-Item (Join-Path $app 'workflows\txt2img.json') $mine
    Add-Content -Path (Join-Path $app 'workflows\txt2img.json') -Value ' ' -NoNewline
    Write-Host "前の版 $oldTag を展開して、自作のワークフローを置きました"
} else {
    Write-Host '分ける前の版のタグがないので、移行の確認は飛ばします'
}
Expand-Archive -Path $zip -DestinationPath $Work -Force
foreach ($f in 'start.bat', 'app\obsolete-files.txt', 'app\scripts\install-uv.ps1', 'app\scripts\uv-isolated.toml', 'app\engines.json', 'app\server.py', 'app\pyproject.toml', 'app\uv.lock', 'app\.python-version', 'app\static\index.html') {
    if (-not (Test-Path (Join-Path $app $f))) { throw "zip に $f がありません" }
}
$bat = [IO.File]::ReadAllBytes((Join-Path $app 'start.bat'))
if (($bat | Where-Object { $_ -gt 127 }).Count) { throw 'start.bat に ASCII 以外の文字があります' }
Write-Host "zip OK: $app"

# ---------- 2. PC に uv がある状態で start.bat ----------
# PATH の先頭に偽の uv を置く。呼ばれたら目印のファイルを作るので、使われていないことを確かめられる
$fakeDir = Join-Path $Work 'fake-uv'
$fakeMark = Join-Path $Work 'fake-uv-called.txt'
New-Item -ItemType Directory -Force $fakeDir | Out-Null
Set-Content -Path (Join-Path $fakeDir 'uv.bat') -Value "@echo called> `"$fakeMark`"`r`n@exit /b 1" -Encoding ascii
$env:Path = "$fakeDir;$env:Path"
if ((Get-Command uv -ErrorAction SilentlyContinue).Source -ne (Join-Path $fakeDir 'uv.bat')) { throw '偽の uv を PATH に置けませんでした' }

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

    # PC の uv は使われず、engines.json の版の uv がフォルダ内に入り、.tools の Python 3.12 で環境ができていること
    if (Test-Path $fakeMark) { throw 'PC の uv（PATH の uv）が使われました' }
    $uvExe = Join-Path $app '.tools\uv\uv.exe'
    if (-not (Test-Path $uvExe)) { throw '.tools\uv\uv.exe がありません' }
    $want = (Get-Content -Raw -Encoding UTF8 (Join-Path $app 'app\engines.json') | ConvertFrom-Json).uv.version
    $got = ((& $uvExe --version) -split ' ')[1]
    if ($got -ne $want) { throw "uv の版が engines.json と違います: $got（engines.json は $want）" }
    # 環境は app\ の外（PrismUI フォルダ直下の .venv）にできること（docs/self-update.md 3.2）
    if (Test-Path (Join-Path $app 'app\.venv')) { throw 'app\.venv ができています（直下の .venv を使うはず）' }
    $venvCfg = Join-Path $app '.venv\pyvenv.cfg'
    $pyver = (Select-String -Path $venvCfg -Pattern '^version_info = (.+)$').Matches[0].Groups[1].Value
    # uv の版によって 3.12 だけのことも 3.12.x のこともある
    if ($pyver -notmatch '^3\.12(\.|$)') { throw "Python が 3.12 ではありません: $pyver" }
    $pyhome = (Select-String -Path $venvCfg -Pattern '^home = (.+)$').Matches[0].Groups[1].Value
    if (-not $pyhome.StartsWith((Join-Path $app '.tools\python') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw "Python が .tools の外にあります: $pyhome" }

    # ---------- 4. 前の版からの移行 ----------
    if ($oldTag) {
        $ver = (Select-String -Path (Join-Path $app 'app\pyproject.toml') -Pattern '^version = "(.+)"').Matches[0].Groups[1].Value
        $moved = Join-Path $app ".cache\obsolete\$ver"
        foreach ($f in 'server.py', 'pyproject.toml', '.python-version', 'routes\system.py', 'static\index.html') {
            if (Test-Path (Join-Path $app $f)) { throw "前の版の $f が直下に残っています" }
            if (-not (Test-Path (Join-Path $moved $f))) { throw "前の版の $f が $moved に移っていません" }
        }
        foreach ($d in 'routes', 'static', 'backends') {
            if (Test-Path (Join-Path $app $d)) { throw "前の版の $d\ が直下に残っています" }
        }
        if (-not (Test-Path $mine)) { throw '自作のワークフローが消えました' }
        if (-not (Test-Path (Join-Path $app 'workflows\txt2img.json'))) { throw '書き換えた同梱ワークフローが消えました' }
        $wf = Invoke-RestMethod "$base/api/workflows"
        if ($wf.workflows -notcontains 'smoke-mine' -or $wf.workflows -notcontains 'anima') { throw "/api/workflows が想定と違います: $($wf.workflows -join ', ')" }
        Write-Host "OK: $oldTag からの上書きで、前の版のファイルが片付きました"
    }

    Show-Logs
    Write-Host "OK: start.bat から起動できました（Python $pyver）"
}
finally {
    if (-not $proc.HasExited) { & taskkill /T /F /PID $proc.Id | Out-Null }
}
