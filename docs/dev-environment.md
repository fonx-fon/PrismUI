# 開発環境の準備

> いつ読むか: 新しい PC で開発を始めるとき、開発に使う道具が思ったとおりに動かないとき。ここに書くのは PC ごとの準備で、作業の進め方は書かない（レビューの進め方は `docs/review-protocol.md`）。

## Antigravity CLI（画面なしのレビュー）

`docs/review-protocol.md` の 6 章で、Claude Code は Antigravity CLI（`agy`）を画面なしで起動してレビューを頼む。画面なしの `agy` は許可を聞けないので、許可していない操作は自動で断られる。1 回でも断られると、ほかの読み方に切り替えずにその場で終わる（レビューは書かれない）。PC ごとに一度、次の許可を入れておく。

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
- 作業フォルダ（`app/`）の中は、読み書きとも許可なしでできる。`.review/` は外なので絶対パスで許す（`../.review` は効かない）。書く許可を出した場所は読むこともできる。
- この許可で止まるのは git の操作（`checkout`・`commit` など）とほかのコマンドまで。`app/` の中のファイルの書き換えは止まらないので、書き換えないことは依頼文で指示し、終わったあとに作業ツリーを確かめる（`docs/review-protocol.md` 6 章）。`git diff --output` のように git 自身がファイルを書くオプションも、この正規表現では止まらない。

### 起動する場所が `app/` でなければならない理由

- `agy` はコマンドの実行場所を変えられない。ワークスペース直下で起動すると `git -C app` が要るが、`-C` 付きのコマンドは許可しても断られる。
- `--add-dir` で `.review/` を足すと、git の実行場所が `app/` から外れて失敗する。

### 確かめ方

`app/` で次を実行する。`git log` の結果が返り、`.review/` に `_check.txt` ができていれば、両方の許可が効いている（許可がないと答えが空で、`denied_actions` が付く）。確かめたら `_check.txt` は消す。

```powershell
agy -p "git log -1 --oneline を実行し、その出力をファイル編集の機能で <ワークスペースの絶対パス>\.review\_check.txt に書いてください。" --mode accept-edits --output-format json
```
