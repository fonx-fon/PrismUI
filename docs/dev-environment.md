# 開発環境の準備

> いつ読むか: 新しい PC で開発を始めるとき、開発に使う道具が思ったとおりに動かないとき。ここに書くのは PC ごとの準備で、作業の進め方は書かない（レビューの進め方は `docs/review-protocol.md`）。

## Antigravity CLI（画面なしのレビュー）

`docs/review-protocol.md` の 6 章で、Claude Code が実装したときは Antigravity CLI（`agy`）を画面なしで起動してレビューを頼む。画面なしの `agy` は許可を聞けないので、許可していない操作は自動で断られる。1 回でも断られると、ほかの読み方に切り替えずにその場で終わる（レビューは書かれない）。PC ごとに一度、次の許可を入れておく。

### 許可の設定

`~/.gemini/antigravity-cli/settings.json` に次を入れる（BOM なしで保存する。BOM が付くと読み込みに失敗する）。

```json
{
  "permissions": {
    "allow": [
      "command(regex:git (diff|show|log)( [^;&|<>`$()]*)?)",
      "write_file(<ワークスペースの絶対パス>/.review)"
    ]
  }
}
```

- `<ワークスペースの絶対パス>` は `/` で区切って書く（例: `D:/hobby/PrismUI/.review`）。エクスプローラーからコピーした `\` 区切りのままだと JSON として読めない。
- Windows ではコマンドの許可が行全体の完全一致になる。`command(git)` では引数の付いた `git log ...` が通らないので、`regex:` で書く。
- 正規表現で `;` `&` `|` `<` `>` `` ` `` `$` `(` `)` を締め出しているのは、`git log ...; <別のコマンド>` のようにつないだコマンドを通さないため。`( .*)?` と書くと、つないだ別のコマンドまで通ってしまう（試して確かめた）。これらの記号は引数の中にあっても断られる（`git show ... | Select-Object ...` のようなパイプも、`git log --format="%h (%ad)"` のような括弧も）。また `git --no-pager diff` のように git とサブコマンドのあいだにオプションを挟んでも合わない。どちらも `docs/review-protocol.md` 6 章の依頼文で使わないよう指示している。
- 作業フォルダ（`repo/`）の中は、読み書きとも許可なしでできる。`.review/` は外なので絶対パスで許す（`../.review` は効かない）。書く許可を出した場所は読むこともできる。
- この許可で止まるのは git の操作（`checkout`・`commit` など）とほかのコマンドまで。`repo/` の中のファイルの書き換えは止まらないので、書き換えないことは依頼文で指示し、終わったあとに作業ツリーを確かめる（`docs/review-protocol.md` 6 章）。`git diff --output` のように git 自身がファイルを書くオプションも、この正規表現では止まらない。

### 起動する場所が `repo/` でなければならない理由

- `agy` はコマンドの実行場所を変えられない。ワークスペース直下で起動すると `git -C repo` が要るが、`-C` 付きのコマンドは許可しても断られる。
- `--add-dir` で `.review/` を足すと、git の実行場所が `repo/` から外れて失敗する。

### 確かめ方

`repo/` で次を実行する。`git log` の結果が返り、`.review/` に `_check.txt` ができていれば、両方の許可が効いている（許可がないと答えが空で、`denied_actions` が付く）。確かめたら `_check.txt` は消す。

```powershell
agy -p "git log -1 --oneline を実行し、その出力をファイル編集の機能で <ワークスペースの絶対パス>\.review\_check.txt に書いてください。" --mode accept-edits --output-format json
```

## Claude Code CLI（画面なしのレビュー）

`docs/review-protocol.md` の 6 章で、Antigravity が実装したときは Claude Code CLI（`claude`）を画面なしで起動してレビューを頼む。

### ログイン

- PowerShell から起動する `claude` は、デスクトップアプリとは別にログインを持つ。切れていると `Failed to authenticate`（401）で何もせずに終わるので、`claude` を起動して `/login` でログインし直す。
- Claude のプラン（Pro・Max）でログインすれば、使った分はプランの利用枠から引かれ、別料金にはならない（結果の JSON の `total_cost_usd` は定価で計算した目安）。ログイン方法は `claude` の `/status` で分かる。

### 許可

許可は設定ファイルに書かず、起動のたびにコマンドで渡す（`docs/review-protocol.md` 6 章のコマンド）。ふだんの設定（`~/.claude/settings.json`）はデスクトップアプリの Claude も読むので、レビューのときだけの制限を入れると、ふだんの作業まで止まる。

- `--setting-sources=`（値を空にする）で、設定ファイル（`~/.claude/settings.json`、プロジェクトの `.claude/settings.json`・`settings.local.json` など）を読み込まずに起動する。読み込むと、そこにたまった許可（画面で「常に許可」を選んだものなど）が起動コマンドの許可に足し合わされて通ってしまう（フォルダの `settings.local.json` に書き込みの許可を置いて試すと、読み込んだときは書け、`--setting-sources=` では断られた）。読み込まなくてもログインは外れない。
- `.review` への書き込みは `Edit(<.review のパス>/**)` と `Write(<.review のパス>/**)` で許す。`<.review のパス>` は、`.review` の絶対パスの先頭に `//` を付け、ドライブ名を小文字にしてコロンを外し、`/` で区切った形にする（例: `D:\hobby\PrismUI\.review` → `//d/hobby/PrismUI/.review`）。Windows のパスはこの形に直して照らし合わされる。`//D:/...`・`../.review` の形は効かない（試して確かめた）。`agy` の許可（`D:/hobby/PrismUI/.review`）とは書き方が違う。
- `repo/` の中には書く許可を出さないので、Claude の編集の機能では `repo/` を書き換えられない。ただし `git diff --output=...` のように git 自身がファイルを書く形は `Bash(git diff:*)` などでは止まらないので、終わったあとに作業ツリーを確かめる（`docs/review-protocol.md` 6 章）。`--permission-mode acceptEdits` と `--disallowedTools "Edit(./**)"` で `repo/` を禁じる形は、`.review` への書き込みまで断られた（試して確かめた）。
- `--disallowedTools "PowerShell"` は、Bash で断られた git を PowerShell の機能で実行し直すのを止めるため。
- `git status` や `echo` のように読むだけのコマンドは、許可しなくても通る。
- `--strict-mcp-config` は、ふだんの MCP サーバーを読み込まずに起動するため。
- 断られても、`agy` と違ってその場では終わらない。

### 確かめ方

Claude Code の外の PowerShell で、`repo/` から次を実行する。結果の JSON が `is_error` が `false`・`permission_denials` が空で、`.review/` に `_check.txt` ができていれば、ログインと許可の書き方が合っている（ログインが切れていると `is_error` が `true` で `Failed to authenticate` が出る）。確かめたら `_check.txt` は消す。

```powershell
claude -p "git log -1 --oneline を実行し、その出力をファイルを書く機能（Write）で <ワークスペースの絶対パス>\.review\_check.txt に書いてください。" --setting-sources= --add-dir "<ワークスペースの絶対パス>\.review" --allowedTools "Bash(git log:*)" "Write(<.review のパス>/**)" --disallowedTools "PowerShell" --strict-mcp-config --output-format json
```

### Claude Code の中からは起動できない

Claude Code の中（デスクトップアプリの端末や、Claude が実行するコマンド）から `claude` を起動すると、「Claude Code cannot be launched inside another Claude Code session」と出て断られる。入れ子で起動すると、動いている会話がまとめて落ちるおそれがあるため。試すときは、Claude Code の外の PowerShell から起動する。
