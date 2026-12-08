# uv（Python の実行環境を用意するツール）を、確認してから PrismUI のフォルダ内に入れる
# - start.bat が「.tools\uv に uv がない」ときに呼ぶ。PC に入っている uv は使わない（PrismUI のフォルダを消せば跡が残らないように）
# - 入れる版・URL・sha256 は engines.json に固定してある。ダウンロードした zip は sha256 を照合してから展開する
# - 公式リリースの zip を展開するだけ。ネットのスクリプトは実行しない
# - PC 全体の設定（PATH など）は変えない。ダウンロードの途中のファイルも PrismUI のフォルダ内（.tools）に置く
# - 終了コード 0 = 入れた / 1 = 入れなかった・失敗した
param(
    [Parameter(Mandatory = $true)][string]$Dest,
    [Parameter(Mandatory = $true)][string]$Manifest
)

$ErrorActionPreference = 'Stop'
# 表示言語が英語でも、地域が日本なら日本語で出す
$ja = ((Get-UICulture).Name -like 'ja*') -or ((Get-Culture).Name -like 'ja*')
function Say([string]$jaText, [string]$enText) { if ($ja) { Write-Host $jaText } else { Write-Host $enText } }

# CPU の種類（engines.json のキー）
$arch = $env:PROCESSOR_ARCHITEW6432
if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
$key = switch ($arch) {
    'ARM64' { 'aarch64' }
    'x86' { 'i686' }
    default { 'x86_64' }
}

try {
    $uvInfo = (Get-Content -Raw -Encoding UTF8 $Manifest | ConvertFrom-Json).uv
    $file = $uvInfo.files.$key
    if (-not $file -or -not $file.url -or -not $file.sha256) { throw "engines.json に uv ($key) の項目がありません" }
}
catch {
    Write-Host ''
    Say "engines.json を読めませんでした: $($_.Exception.Message)" "Couldn't read engines.json: $($_.Exception.Message)"
    Say 'PrismUI の zip を展開し直してください。' 'Please extract the PrismUI zip again.'
    exit 1
}
$url = $file.url
$sha = $file.sha256.ToLowerInvariant()

$manualJa = @"
  自分で入れる場合は、次の zip をダウンロードして展開し、中の uv.exe・uvx.exe・uvw.exe を
  $Dest
  に置いてから start.bat を開き直してください。
    $url
"@
$manualEn = @"
  To install it yourself, download and extract this zip, put uv.exe, uvx.exe and uvw.exe in
  $Dest
  and run start.bat again:
    $url
"@

Write-Host ''
Say 'PrismUI は、PrismUI のフォルダ内（.tools）に入れた uv（Python の実行環境を用意するツール）で動きます。まだ入っていないので、入れて続けられます。' `
    'PrismUI runs with its own copy of uv (a tool that sets up Python) in the PrismUI folder (.tools). It is not there yet; it can be installed now.'
Say 'PC に別の uv が入っていても、そちらは使いません。PC 全体の設定は変えず、PrismUI のフォルダを消せば一緒に消えます。' `
    'Any uv already on this PC is not used. No system-wide changes; deleting the PrismUI folder removes it.'
Say '前の版から更新した場合は、初回だけ Python と部品の入れ直しが走り、少し時間がかかります。' `
    'If you updated from an earlier version, Python and packages are set up again once, which takes a while.'
Write-Host ''
$ans = Read-Host $(if ($ja) { "uv $($uvInfo.version) を入れて続けますか？ [Y/N]" } else { "Install uv $($uvInfo.version) and continue? [Y/N]" })
if ($ans -notmatch '^\s*[yY]') {
    Write-Host ''
    Say 'uv を入れずに終了します。' 'Exiting without installing uv.'
    Say $manualJa $manualEn
    exit 1
}

$zip = "$Dest.zip"
$work = "$Dest.part"
$shaFailed = $false

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $ProgressPreference = 'SilentlyContinue'   # Windows PowerShell 5.1 は進み具合の表示でダウンロードがとても遅くなる
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Dest) | Out-Null
    Write-Host ''
    Say "uv をダウンロードしています: $url" "Downloading uv: $url"
    Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing

    $got = (Get-FileHash -Algorithm SHA256 -Path $zip).Hash.ToLowerInvariant()
    if ($got -ne $sha) { $shaFailed = $true; throw "sha256 mismatch (expected $sha, got $got)" }

    if (Test-Path $work) { Remove-Item -Recurse -Force $work }
    # Expand-Archive は使わない：PowerShell 7 から start.bat を開くと、7 の Archive モジュールが読み込まれて
    # Windows PowerShell 5.1 では動かない（ExtractToDirectory の引数が合わない）。.NET の展開なら両方で動く
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $work)
    # zip の中がフォルダに入っていても直下に集める
    $exe = Get-ChildItem -Path $work -Recurse -Filter 'uv.exe' | Select-Object -First 1
    if (-not $exe) { throw 'uv.exe not found in the archive' }
    if (Test-Path $Dest) { Remove-Item -Recurse -Force $Dest }
    New-Item -ItemType Directory -Force -Path $Dest | Out-Null
    Get-ChildItem -Path $exe.DirectoryName -File | Move-Item -Destination $Dest -Force

    & (Join-Path $Dest 'uv.exe') --version
    if ($LASTEXITCODE -ne 0) { throw 'uv.exe did not run' }
    Say "uv を入れました: $Dest" "uv installed: $Dest"
    Write-Host ''
    exit 0
}
catch {
    Write-Host ''
    Say "uv を入れられませんでした: $($_.Exception.Message)" "Couldn't install uv: $($_.Exception.Message)"
    if ($shaFailed) {
        Say 'ダウンロードしたファイルが、PrismUI が確かめたものと違いました。安全のため入れていません。もう一度試してください。' `
            'The downloaded file did not match the one PrismUI was tested with, so it was not installed. Please try again.'
    }
    else {
        Say 'ネットにつながっているか確かめてください。' 'Check your internet connection.'
    }
    Say $manualJa $manualEn
    exit 1
}
finally {
    Remove-Item -Force -ErrorAction SilentlyContinue $zip
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $work
}
