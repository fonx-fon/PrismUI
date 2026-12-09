# 開発環境の準備

> いつ読むか: 新しい PC で開発を始めるとき、開発に使う道具が思ったとおりに動かないとき。ここに書くのは PC ごとの準備で、作業の進め方は書かない（レビューの進め方は `docs/review-protocol.md`）。

## Antigravity CLI（画面なしのレビュー）

`docs/review-protocol.md` の 6 章で、Claude Code は Antigravity CLI（`agy`）を画面なしで起動してレビューを頼む。画面なしの `agy` は許可を聞けないので、許可していない操作は自動で断られて止まる。PC ごとに一度、次の許可を入れておく。

### 許可の設定

`~/.gemini/antigravity-cli/settings.json` に次を入れる（BOM なしで保存する。BOM が付くと読み込みに失敗する）。

```json
{
  "permissions": {
    "allow": [
      "command(regex:git (diff|show|log)( .*)?)",
      "write_file(<ワークスペースの絶対パス>/.review)"
    ]
  }
}
```

- Windows ではコマンドの許可が行全体の完全一致になる。`command(git)` では引数の付いた `git log ...` が通らないので、`regex:` で書く。
- 作業フォルダ（`app/`）の中は、読み書きとも許可なしでできる。`.review/` は外なので絶対パスで許す（`../.review` は効かない）。書く許可を出した場所は読むこともできる。
- `git diff` / `git show` / `git log` 以外の git（`checkout`・`commit` など）は通らないので、レビュー側が作業ツリーやブランチを変えることはない。

### 起動する場所が `app/` でなければならない理由

- `agy` はコマンドの実行場所を変えられない。ワークスペース直下で起動すると `git -C app` が要るが、`-C` 付きのコマンドは許可しても断られる。
- `--add-dir` で `.review/` を足すと、git の実行場所が `app/` から外れて失敗する。

### 確かめ方

`app/` で次を実行し、`git log` の結果が返れば許可は効いている（許可がないと答えが空で、`denied_actions` が付く）。

```powershell
agy -p "git log -1 --oneline を実行して出力だけ答えてください。" --mode accept-edits --output-format json
```
