# アプリ内アップデートで、ダウンロード済みの新しい版に app/ と直下の配布ファイルを入れ替える（docs/self-update.md 6.2）
# - サーバーが .cache\update\new\ に展開し、このファイル（新しい版のもの）を .cache\update\apply.ps1 に写してから終了コード 42 で終わる。
#   start.bat がそれを見て、サーバーが止まってからこのファイルを動かす（app\ の中のスクリプトを動かしたままでは app\ を移せないため）
# - 古い版は .cache\update\backup-<旧版>-<日時>\ に、PrismUI フォルダと同じ並びで退避する（直近 2 回分を残す）
# - 途中で失敗したら、移したものを元に戻して古い版のまま起動させる。new\ と ready.json は消す（次の起動で同じ更新をやり直さない）
# - 成功・失敗どちらでも、ダウンロードした zip（.cache\update\dl\）は消す
# - -Explain: 更新のあとの起動に失敗したときに start.bat が呼ぶ。退避先と戻し方を表示するだけ
# - 終了コード 0 = 入れ替えた / 1 = 入れ替えなかった（どちらでも start.bat は起動し直す）
param(
    [Parameter(Mandatory = $true)][string]$Root,
    [switch]$Explain
)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path -LiteralPath $Root).Path.TrimEnd('\')
$ja = ((Get-UICulture).Name -like 'ja*') -or ((Get-Culture).Name -like 'ja*')
function Say([string]$jaText, [string]$enText) { if ($ja) { Write-Host $jaText } else { Write-Host $enText } }

$work = Join-Path $Root '.cache\update'
$new = Join-Path $work 'new'
$ready = Join-Path $work 'ready.json'
$lastBackup = Join-Path $work 'last-backup.txt'
$topFiles = @('start.bat', 'README.md', 'README.en.md', 'LICENSE')
$keep = 2

if ($Explain) {
    $dir = if (Test-Path -LiteralPath $lastBackup) { (Get-Content -LiteralPath $lastBackup -Raw -Encoding UTF8).Trim() } else { '' }
    if (-not $dir -or -not (Test-Path -LiteralPath $dir)) { exit 0 }
    Write-Host ''
    Say '更新のあとの起動がうまくいきませんでした。上に出ているエラーを確かめてください。' `
        'PrismUI did not start after the update. Please check the error above.'
    Say '前の版に戻すときは、次のフォルダの中身（app フォルダと start.bat など）を PrismUI のフォルダに上書きで戻してください。' `
        'To go back to the previous version, move the contents of this folder (the app folder, start.bat and so on) back into the PrismUI folder, replacing what is there:'
    Write-Host "  $dir"
    Say '（先に PrismUI フォルダの app フォルダを消すか、別の名前に変えてから戻してください）' `
        '(Delete or rename the app folder in the PrismUI folder first.)'
    exit 0
}

function Clear-Pending {
    Remove-Item -LiteralPath $new -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $work 'dl') -Recurse -Force -ErrorAction SilentlyContinue   # ダウンロードした zip
    Remove-Item -LiteralPath $ready -Force -ErrorAction SilentlyContinue
}

# 準備がそろっているかを自分でも確かめる。そろっていなければ何もしない（app\ だけ移して起動できなくなるのを防ぐ）
$ok = (Test-Path -LiteralPath $ready) -and
      (Test-Path -LiteralPath (Join-Path $new 'app\server.py')) -and
      (Test-Path -LiteralPath (Join-Path $new 'app\pyproject.toml'))
$info = $null
if ($ok) {
    try { $info = Get-Content -LiteralPath $ready -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $ok = $false }
}
if (-not $ok -or -not $info.to) {
    Say '更新の準備がそろっていなかったので、入れ替えずにそのまま起動します。' `
        'The update was not fully prepared, so PrismUI starts without replacing anything.'
    Clear-Pending
    exit 1
}
$from = if ($info.from) { [string]$info.from } else { 'old' }
$to = [string]$info.to

Write-Host ''
Say "PrismUI を v$from から v$to に入れ替えています…" "Replacing PrismUI v$from with v$to..."

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = Join-Path $work "backup-$from-$stamp"

# フォルダやファイルを移す。ウイルス対策ソフトやエクスプローラーがつかんでいることがあるので、何度か待ってやり直す
# Move-Item は使わない: Windows PowerShell 5.1 の Move-Item は、フォルダを丸ごと移せないと中身を 1 つずつ移し始め、
# 途中で失敗すると半分だけ移った状態になる。.NET の Move は同じドライブの中では名前の付け替えだけなので、
# 移るか、何も変わらずに失敗するかのどちらか（退避先も new\ も PrismUI フォルダの中なので、いつも同じドライブ）
function Move-WithRetry([string]$src, [string]$dst) {
    for ($i = 1; ; $i++) {
        try {
            if ([System.IO.Directory]::Exists($src)) { [System.IO.Directory]::Move($src, $dst) }
            else { [System.IO.File]::Move($src, $dst) }
            return
        }
        catch {
            if ($i -ge 10) { throw }
            Start-Sleep -Milliseconds 1000
        }
    }
}

$done = New-Object System.Collections.Generic.List[object]   # 移したもの（失敗したら逆の順に戻す）
function Move-Step([string]$src, [string]$dst) {
    Move-WithRetry $src $dst
    $done.Add(@($src, $dst))
}

try {
    New-Item -ItemType Directory -Path $backup -Force | Out-Null
    # 1. 古い app\ を退避する  2. 新しい app\ を置く
    Move-Step (Join-Path $Root 'app') (Join-Path $backup 'app')
    Move-Step (Join-Path $new 'app') (Join-Path $Root 'app')
    # 3. 直下の配布ファイル（古いものは退避し、新しいものを置く）
    foreach ($f in $topFiles) {
        $old = Join-Path $Root $f
        $neu = Join-Path $new $f
        if (-not (Test-Path -LiteralPath $neu)) { continue }
        if (Test-Path -LiteralPath $old) { Move-Step $old (Join-Path $backup $f) }
        Move-Step $neu $old
    }
}
catch {
    $err = $_.Exception.Message
    # 移したものを逆の順に戻す
    $restored = $true
    for ($i = $done.Count - 1; $i -ge 0; $i--) {
        try { Move-WithRetry $done[$i][1] $done[$i][0] }
        catch {
            $restored = $false
            Say "元に戻せませんでした: $($done[$i][1])" "Could not move back: $($done[$i][1])"
        }
    }
    Write-Host ''
    Say "入れ替えに失敗したので、v$from のまま起動します: $err" "Could not replace the files, so PrismUI v$from starts again: $err"
    Say 'エクスプローラーやエディターで PrismUI の app フォルダを開いていたら閉じて、もう一度更新してください。' `
        'If the app folder of PrismUI is open in Explorer or an editor, close it and try the update again.'
    if ($restored) {
        Clear-Pending
        # 念のため、空のときだけ消す（何か残っていれば、戻し切れていないかもしれないので残す）
        if (-not (Get-ChildItem -LiteralPath $backup -Force -ErrorAction SilentlyContinue)) {
            Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
        }
    }
    else {
        # 戻し切れなかった: 退避も新しい版の展開も消さない（手で戻せるように）。ready.json だけ消して同じ更新をやり直さない
        Remove-Item -LiteralPath $ready -Force -ErrorAction SilentlyContinue
        Say '一部を元に戻せませんでした。PrismUI が起動しないときは、次のフォルダの中身を PrismUI のフォルダに戻してください:' `
            'Some files could not be moved back. If PrismUI does not start, move the contents of this folder back into the PrismUI folder:'
        Write-Host "  $backup"
    }
    exit 1
}

# 4. 後片付け。退避先を覚えておく（起動に失敗したときの案内で使う）
Clear-Pending
[System.IO.File]::WriteAllText($lastBackup, $backup, (New-Object System.Text.UTF8Encoding $false))
# 退避した旧版は直近 2 回分を残す（名前の日時の順。今回の分は必ず残す）
Get-ChildItem -LiteralPath $work -Directory -Filter 'backup-*' |
    Where-Object { $_.FullName -ne $backup } |
    Sort-Object { $_.Name.Substring($_.Name.LastIndexOf('-', $_.Name.LastIndexOf('-') - 1) + 1) } -Descending |
    Select-Object -Skip ($keep - 1) |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }

Say "v$to に入れ替えました。前の版は次のフォルダに退避しました:" "Updated to v$to. The previous version was moved to:"
Write-Host "  $backup"
exit 0
