# uv（Python の実行環境を用意するツール）を、確認してから PrismUI のフォルダ内に入れる
# - start.bat が「uv が見つからない」ときだけ呼ぶ
# - 公式リリースの zip をダウンロードして展開するだけ。ネットのスクリプトは実行しない
# - PC 全体の設定（PATH など）は変えない。PrismUI のフォルダを消せば一緒に消える
# - 終了コード 0 = 入れた / 1 = 入れなかった・失敗した
param([Parameter(Mandatory = $true)][string]$Dest)

$ErrorActionPreference = 'Stop'
# 表示言語が英語でも、地域が日本なら日本語で出す
$ja = ((Get-UICulture).Name -like 'ja*') -or ((Get-Culture).Name -like 'ja*')
function Say([string]$jaText, [string]$enText) { if ($ja) { Write-Host $jaText } else { Write-Host $enText } }

$manualJa = @'
  自分で入れる場合は、次のどちらかのあとに start.bat を開き直してください。
    winget install astral-sh.uv
    https://docs.astral.sh/uv/getting-started/installation/
'@
$manualEn = @'
  To install it yourself, do one of these, then run start.bat again:
    winget install astral-sh.uv
    https://docs.astral.sh/uv/getting-started/installation/
'@

Write-Host ''
Say 'PrismUI の起動には uv（Python の実行環境を用意するツール）が必要ですが、見つかりませんでした。' `
    'PrismUI needs uv (a tool that sets up Python), but it was not found.'
Say 'PrismUI のフォルダ内（.tools）に uv を入れて続けられます。PC 全体の設定は変えず、PrismUI のフォルダを消せば一緒に消えます。' `
    'It can be installed into the PrismUI folder (.tools). No system-wide changes; deleting the PrismUI folder removes it.'
Write-Host ''
$ans = Read-Host $(if ($ja) { 'uv を入れて続けますか？ [Y/N]' } else { 'Install uv and continue? [Y/N]' })
if ($ans -notmatch '^\s*[yY]') {
    Write-Host ''
    Say 'uv を入れずに終了します。' 'Exiting without installing uv.'
    Say $manualJa $manualEn
    exit 1
}

$arch = $env:PROCESSOR_ARCHITEW6432
if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
$target = switch ($arch) {
    'ARM64' { 'aarch64-pc-windows-msvc' }
    'x86' { 'i686-pc-windows-msvc' }
    default { 'x86_64-pc-windows-msvc' }
}
$url = "https://github.com/astral-sh/uv/releases/latest/download/uv-$target.zip"
$zip = Join-Path ([IO.Path]::GetTempPath()) "prismui-uv-$PID.zip"
$work = "$Dest.part"

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $ProgressPreference = 'SilentlyContinue'   # Windows PowerShell 5.1 は進み具合の表示でダウンロードがとても遅くなる
    Write-Host ''
    Say "uv をダウンロードしています: $url" "Downloading uv: $url"
    Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing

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
    Say 'ネットにつながっているか確かめてください。' 'Check your internet connection.'
    Say $manualJa $manualEn
    exit 1
}
finally {
    Remove-Item -Force -ErrorAction SilentlyContinue $zip
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $work
}
