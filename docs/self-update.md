# 本体を app/ に分ける・アプリ内アップデート 設計

> いつ読むか: 本体の `app/` への分離、古いファイルの片付け、アプリ内アップデートを実装・レビューするとき。
> 2026-12-13 に人と Claude Code で方針を決め、Antigravity のレビュー（`.review/2026-12-13_fix-self-update-design/`）を反映した。完了・`dev` マージ後は要点を `docs/architecture.md` と `AGENTS.md` に移し、このファイルはアーカイブまたは削除する。

---

## 1. 目的

- **アプリ内で更新できるようにする**。今は新しい版を知らせるだけ（`system/updatecheck.py`）で、更新は「zip を上書き展開して」と案内している。
- **Python のフォルダ整理をしても利用者の手間が増えないようにする**。上書き展開ではファイルを足す・置き換えることしかできず、版から消えたファイルや移したファイルの古い方が残る。名前がぶつかると古い方が読み込まれて壊れることもある（例: `util.py` が残ったまま `util/` パッケージを作る）。
- **今使っている人の更新のやり方は変えない**。これからも「zip を今の `PrismUI` フォルダに上書き展開」で更新できる。新しく入れる人のために zip での配布もなくさない。

## 2. 決まったこと

| 項目 | 決定 |
|---|---|
| フォルダの並び | PrismUI フォルダ直下に起動用の `start.bat` と本体の `app/`、あとは利用者のフォルダ（`userdata/` など）。3 章 |
| 更新の方法（手） | 今までどおり zip を上書き展開。版から消えたファイルは起動時に片付ける（5 章） |
| 更新の方法（アプリ内） | zip をダウンロードして `app/` を丸ごと入れ替え、直下の配布ファイル（`start.bat`・`README`・`LICENSE`）も新しくする（6 章） |
| 片付け | 「過去の版で配ったのに今の版にないファイル」の一覧を、過去の版での中身（SHA256）付きで zip に入れる。起動時に、残っていて中身も一致するものだけ `.cache/` へ移す。消さない。上書きで重複した場合も、1.5 以下から版を飛ばした場合も、この 1 つで片付く |
| 取り込む順 | 分離・片付け・アプリ内アップデートを**同じ版**で出す（アプリ内アップデートが `app/` の入れ替えを前提にするため）。Python のフォルダ整理（`app/` の中だけ）も同じ版に入れる（2026-12-13 に変更。1.5 以下には `app/` がないので、`app/` の中に古い `.py` が残ることはなく、`app/` の並びが変わるのも 1 回で済む）。`app/` の直下に残すのは、片付けより先に動く `paths.py`・`applog.py`・`obsolete.py` と、起動の入口の `server.py`、各パッケージをまとめる `services.py`（`services.py` は片付けのあとに読まれる） |
| git で入れた人 | アプリ内アップデートは出さず、`git pull` を案内する（git が消えたファイルも片付けるので片付けの一覧は要らない） |
| 配布の作り方 | タグの push で Actions が `git archive` で zip を作り、片付けの一覧を足す（5.1）。リポジトリの直下を配布の直下にそろえる（4 章） |
| 開発フォルダ | `[ユーザー判断]` 外側の開発フォルダ `D:\hobby\PrismUI\app` を `D:\hobby\PrismUI\repo` に改名する（4 章） |

## 3. フォルダの並び

```
PrismUI/
├── start.bat          ← 起動するだけ。更新を当てて起動し直す役も持つ（7 章）。ほぼ変えない
├── README.md, README.en.md, LICENSE
├── app/               ← 本体。アプリ内アップデートではここを丸ごと入れ替える
│   ├── server.py, services.py, paths.py, applog.py, obsolete.py, core/, gen/, prompt/, modellib/, system/, backends/, routes/, static/, workflows/（同梱分）, data/, scripts/
│   ├── pyproject.toml, uv.lock, .python-version, engines.json, config.example.json
│   └── obsolete-files.txt   ← リリース時に作る片付けの一覧（5 章）
│
│   ↓ ここから下は利用者のもの。zip に入っておらず、更新では触らない
├── userdata/          ← 設定・辞書・台帳・ワイルドカード
├── workflows/         ← 利用者が足した ComfyUI ワークフロー（5.3）
├── .venv/             ← uv の環境。app/ の外に置いて入れ替えで消えないようにする（3.2）
├── .tools/ .cache/ logs/ engines/ models/
```

### 3.1 コードのパスを 2 つに分ける

今は `BASE = Path(__file__).parent` 1 つで、本体の場所とデータの場所を兼ねている。これを分ける。

| 名前（仮） | 指す場所 | 使うもの |
|---|---|---|
| `APP_DIR` | `PrismUI/app` | `static/`、同梱の `workflows/`、`data/`、`scripts/`、`engines.json`、`config.example.json`、`pyproject.toml`、`system/folderpick.py` |
| `ROOT` | `PrismUI`（`APP_DIR` の 1 つ上） | `userdata/`、`.cache/`、`logs/`、`.tools/`、`engines/`、`models/`、利用者の `workflows/`、`config.json` の `models\...` の相対パスの基準 |

- 両方を、ほかのモジュールを何も import しない小さな `paths.py` に置く。`core/settings.py` はトップでほかの本体モジュール（`prompt/tagdb.py`・`core/i18n.py` など）を import しているので、`core/settings.py` に置くと、それらから import したときに循環する。また `server.py` は最初に `applog` を読み込んでログを始めるので、`applog.py` が `settings` を読むと設定の読み込みがログの開始より先に走ってしまう。
- `core/settings.py`・`applog.py`・`gen/detector.py`・`core/i18n.py`・`prompt/tagdb.py`、その他 `BASE` を使う所はすべて `paths.py` から import する（`core/settings.py` から `BASE` を import している所も含めて置き換え、`BASE` という名前はなくす）。
- 既定の画像保存先 `OLD_OUTPUT_DIR`（`BASE.parent / "outputs"`）と古いワイルドカードの置き場 `OLD_WILDCARDS_DIR` は `ROOT.parent / ...` になる。意味（PrismUI フォルダの隣）は変わらない。
- `ROOT` は `APP_DIR.parent` 固定でよい。リポジトリの並び（4 章）も配布と同じなので、並びが 2 通りになることはない。
- パスはカレントフォルダに頼らず、必ず `APP_DIR` / `ROOT` から組み立てる（7 章で uv の作業フォルダが `app/` になるため）。

### 3.2 `.venv` を app/ の外に置く

`pyproject.toml` が `app/` に入ると、uv は `app/.venv` を作ろうとする。それだと入れ替えのたびに環境が消えて作り直しになる。
`start.bat` で `UV_PROJECT_ENVIRONMENT=%~dp0.venv` を指定して、今までどおり直下の `.venv` を使う。移行した人の今の `.venv` もそのまま使える（足りない部品は `uv run` がそろえる）。

## 4. リポジトリの並び

リポジトリの直下を配布の直下と同じにする（直下に `start.bat`・`README`・`LICENSE`・`app/`）。

- 良いところ: zip は今までどおり `git archive --prefix=PrismUI/` で作れる。git で入れた人も、clone したフォルダがそのまま PrismUI フォルダになる。並びが 1 通りで済む。
- 開発フォルダ: 分ける前は `D:\hobby\PrismUI\app` がリポジトリだったので、そのままでは本体が `app\app` になって取り違えやすかった。`[ユーザー判断]` 分ける作業（P1）で外側を `D:\hobby\PrismUI\repo` に改名し、本体は `repo\app` にした（P1 で実施済み）。外側の `CLAUDE.md`、`AGENTS.md` のコマンドの書き方（`git -C app` → `git -C repo`、`uv --directory app` → `uv --directory repo/app` など）、メモリに書いたパスも直す。
- 中の名前は利用者に見えるので、分かりやすさを優先して `app` にする。
- 直下に置くもの: `AGENTS.md`・`CLAUDE.md`・`docs/`・`.github/`・`.gitattributes`・`.gitignore`。`[ユーザー判断]` 開発用の文書（`docs/`・`AGENTS.md`・`CLAUDE.md`）は配布の zip から外す（`export-ignore`）。前の版で配ったものは片付けの一覧に載り、起動時に `.cache/` へ移る。
- `tests/` は本体と一緒に `app/tests/` に置き、`export-ignore` を `app/tests` に直す。こうすると `pyproject.toml` の pytest の設定（`testpaths = ["tests"]`・`pythonpath = ["."]`）も、テストの中のワークフローのパス（`Path(__file__).parent.parent / "workflows"`）も今のままで合う。

## 5. 古いファイルの片付け

### 5.1 一覧の作り方（リリースの workflow）

zip を作る処理はスクリプト（例 `.github/scripts/build-zip.py`）にまとめ、`smoke`（Windows）と `release`（Ubuntu）の両方で同じものを使う。スモークテストも配布と同じ zip で行うため。

1. checkout は `fetch-depth: 0`（タグも取る）にする。今の `release.yml` は指定がなく、過去のタグが取れない。
2. 今の版を `git archive --prefix=PrismUI/` で zip にし、中のファイル一覧を取る。
3. 過去のすべての `v*` タグについて `git archive <tag>` を作り、中のファイルごとにパスと中身の SHA256 を取る（`git archive` の結果を使うので、改行の変換と `export-ignore` は版ごとに配ったとおりになる）。
4. 「過去にあって今にない」パスを、過去の版での SHA256（複数あれば全部）と一緒に `app/obsolete-files.txt` に書き、zip に足す。リポジトリにはコミットしない（`.gitignore` に `/app/obsolete-files.txt` を足す）。
5. 「今にない」の判定は**大文字・小文字を区別しない**。Windows は区別しないので、`app/Foo.py` → `app/foo.py` のように大文字・小文字だけ変えたとき、古い方を一覧に載せると今のファイルを移してしまう。
6. パスは PrismUI フォルダからの相対パス。分離後は、1.5 以下の直下の `server.py`・`static/...`・`workflows/txt2img.json` なども載る。

### 5.2 起動時の処理

- `server.py` の先頭で、ほかの本体モジュールを import する**前**に行う（読むのは `paths.py` と `applog.py` など最小限だけ）。1.5 以下から移ったときの直下の古いファイルは `sys.path` に入らないが、分離のあとに `app/` の中を整理した版を上書きしたときは、古い `.py` が `APP_DIR`（`sys.path` の中）に残るので、読み込まれる前に片付ける必要がある。
- 片付けは自前の小さな処理で書く（`core/util.py` の `safe_join` などもまだ import しない。`util.py` 自身が整理で `core/util.py` に移ったように、片付けの前に読むモジュールは場所が変わることがあるため）。
- 一覧の各パスについて、PrismUI フォルダの外を指していないこと（`ROOT` からの相対パスに直して `..` で外に出ないこと）を確かめる。`app/obsolete-files.txt` 自身は対象にしない。`app/` の中も対象にする（`app/` の中の整理を片付けるのが主な目的）。今の版にあるファイルは、5.1 の大文字・小文字を区別しない差し引きで一覧に載らず、さらに中身の一致でも守られる。
- ファイルが残っていて、**中身の SHA256 が一覧のどれかと一致したら** `.cache/obsolete/<今の版>/` に同じ並びで移す。消さない（取り消せない操作をしない。何かあったら戻せる）。
- 中身が一致しないものは利用者が書き換えたか、同じ名前で置いたものなので触らない。ログに「残した」と出す。
- `.py` を 1 つ以上移したフォルダ（`ROOT` 自身を含む）の直下の `__pycache__/` を消し、そのあと空になった子フォルダを消す（1.5 以下で直下にできた `PrismUI/__pycache__/` もこれで片付く）。
- 一覧がない（開発中・git で入れた人）ときは何もしない。
- 移したものがあればログに出す。`.cache/obsolete/` は直近 3 回分を残し、古いものから消す。

### 5.3 利用者が本体の中に置いていたもの

1.5 以下では、本体と同じフォルダに利用者がファイルを置く場所があった。

| 場所 | 扱い |
|---|---|
| `workflows/`（自作の ComfyUI ワークフロー） | `[ユーザー判断]` 直下の `workflows/` をそのまま利用者用にする。同梱分は `app/workflows/` に移る。直下に残った同梱の `txt2img.json`・`anima.json` は、中身が過去の版と一致すれば片付けで移され、書き換えていれば残る。自作分は一覧に載らないので残る。**引っ越しは要らない**。一覧（`/api/workflows`）と ComfyUI バックエンドの読み込みは両方を合わせ、同じ名前なら利用者の方を使う |
| 直下の `presets.json` などの古い個人データ | どの版の zip にも入っていないので、片付けの一覧に載らず触らない（`.gitignore` に名前が残っているだけで、今のコードに `userdata/` へ移す処理はない） |
| 直下の `config.json`（ごく古い版） | 同じく zip に入っていないので触らない |

ほかに利用者が置くもの（`userdata/`・`.venv/`・`.tools/`・`.cache/`・`logs/`・`engines/`・`models/`）は、もともと zip に入っていないので片付けの対象にならない。

## 6. アプリ内アップデート

### 6.1 流れ

1. ステータスバーの新しい版の知らせ（`views/update.js`）と設定の「バージョン」欄に「更新する」を出す。
2. 押すと `askConfirm`（変更点へのリンク付き）。
3. サーバーは更新を始めるときに**更新中のロック**を取る（配布 zip の情報を問い合わせる前に取り、問い合わせのあとでもう一度忙しさを確かめる。生成・導入・ダウンロードの側も、入口と、実際に積む直前の両方で確かめる）。生成キューが動いている・エンジン導入中・モデルのダウンロード中・すでに更新中なら断る。ロック中は、生成の受け付け・エンジン導入・ダウンロード・2 回目の更新を断る（ダウンロードと展開に時間がかかるので、押した時点の確認だけでは足りない）。
4. リリースの zip（`PrismUI-x.y.z.zip`）をダウンロードし、SHA256 を照合する。照合値は GitHub API のアセットの `digest` を使い、なければ workflow で出す `.sha256` を使う。**どちらも取れなければ中止する**（照合なしでは進めない）。進み具合は WebSocket で画面に出す。
5. zip を `.cache/update/new/` に展開する（`new/app/` と、直下の配布ファイルは `new/` の直下）。中のパスが展開先の外を指すもの（`../` など）があれば中止する（`system/engines.py` の `_extract` と同じ確かめ方）。展開するのは `PrismUI/app/` と、直下の配布ファイル（`start.bat`・`README.md`・`README.en.md`・`LICENSE`）。展開したら `app/pyproject.toml` と `app/server.py` があり、版がタグと合っているか確かめる。
6. **新しい版の** `apply.ps1`（`new/app/scripts/apply.ps1`）を `.cache/update/apply.ps1` に写す。新しい版の並びや手順を知っているのは新しい版の方なので、そちらを使う。
7. 全部そろったら、印のファイル `.cache/update/ready.json`（新しい版・旧版・日時）を書く。
8. サーバーを普段どおり終了する（PrismUI が起動したエンジンも止める）。終了コードは **42**（更新専用。uvicorn が待ち受けに失敗したときの 3 と分ける）。終わるときに接続が閉じ切るのを待つ時間には上限（`timeout_graceful_shutdown` = 5 秒）を付ける。無制限だと、閉じ切らない接続が 1 つ残っただけで終わらず、42 が `start.bat` に届かない（実際に起きた）。
9. `start.bat` が終了コード 42 を見て `apply.ps1` を実行する（6.2・7 章）。
10. 新しい版が起動すると、5 章の片付けが走る。画面は起動し直しを待って自動で読み込み直す（新しいブラウザのタブは開かない。7 章）。

### 6.1.1 リリースノートの表示

- `system/updatecheck.py` は `releases/latest` ではなく `releases?per_page=10` を読む（問い合わせは 1 回のまま）。下書き・プレリリースを除いて版の新しい順に並べ、先頭を最新版とする（`releases/latest` と同じもの）。版を飛ばした人に、間の版のノートも見せるため。
- 本文（Markdown）は「`## ダウンロード / Download`」の見出し、または「`**Full Changelog**`」から下を落として `.cache/update.json` に覚える（1 版 2 万字まで）。ノートは**この見出しより上に書く**こと。
- `/api/update` は `notes`（今より新しい版のノート。新しい順）と `current_notes`（今の版のノート）を返す。1.6.0 までのキャッシュにはノートがないので、うまく取れていたキャッシュでも一度だけ問い合わせ直す。
- 画面（`views/update.js`）は `core/mdlite.js` で表示する。扱うのは見出し・入れ子の箇条書き・段落・太字・コード・http(s) のリンクだけで、`innerHTML` は使わない（外から来る文なので）。見出しに「注意」（Caution / Important / Warning）を含む節は囲んで目立たせる。
- 出す場所: 「更新する」の確認ダイアログ（`askConfirm` の `body`）と、設定の「バージョン」欄の「変更点を見る」（新しい版があればその分、なければ今の版の分）。
- 更新のあとの最初の起動（6.1 の 10）: トーストの「vX に更新しました」に加えて、ステータスバーの知らせの場所に「vX に更新しました · 変更点」を出し、押すと今の版のノートを開く（ノートがなければリリースページ）。トーストは押せないので、× で閉じるまで残す（`sessionStorage` に覚えるので、同じタブで読み込み直しても残り、タブを閉じれば消える）。新しい版の知らせがあるときはそちらを先に出す。ノートは日本語だけなので、英語の画面でもそのまま出す（画面の文言ではなく中身なので i18n の対象外）。

### 6.2 入れ替え（apply.ps1）

- `apply.ps1` は `app/scripts/` にあり、サーバーが写した新しい版のもの（`.cache/update/apply.ps1`。6.1 の 6）を動かす（`app/` の中のスクリプトを動かしたまま `app/` は移せない）。カレントフォルダは PrismUI フォルダにする。
- 実行するのはサーバーが止まってから。`app/` の中のファイルが開かれていない状態で入れ替える。
- 最初に `ready.json` があり、`.cache/update/new/app/server.py` と `new/app/pyproject.toml` があることを自分でも確かめる。そろっていなければ何もせずに終わる（`app/` だけ移して起動できなくなるのを防ぐ）。
- 退避先は `.cache/update/backup-<旧版>-<日時>/`（日時を付けて、前に退避したものと名前がぶつからないようにする）。中は PrismUI フォルダと同じ並びに保ち、戻すときはそのまま元の位置へ戻せばよいようにする。
- 手順:
  1. `app/` を `<退避先>/app/` に移す。
  2. `.cache/update/new/app/` を `app/` に移す。
  3. 直下の配布ファイル（`start.bat`・`README.md`・`README.en.md`・`LICENSE`）の古いものを `<退避先>/` の直下に移し、`new/` の直下の新しいものを置く。
  4. `.cache/update/new/` と `ready.json` を消す。`<退避先>` のパスを `.cache/update/last-backup.txt` に書く（7 章の失敗時の案内で使う）。
- 移動には .NET の `Directory.Move` / `File.Move` を使う（同じドライブの中では名前の付け替えだけで、途中まで動くことがない）。Windows PowerShell 5.1 の `Move-Item` は、フォルダを丸ごと移せないと中身を 1 つずつ移し始めるので使わない（途中で失敗して半分だけ移った）。
- フォルダの移動に失敗したら（ウイルス対策ソフトやエクスプローラーが開いているなど）何度か待ってやり直す。だめなら移したものを元に戻し、`new/` と `ready.json` を消して、古い版のまま起動する（次の起動で同じ更新をやり直そうとしない）。
- 戻し切れなかったときは、退避先と `new/` を消さずに残し、退避先のパスを表示する（`ready.json` だけ消す）。戻し切れたときも、退避先は空のときだけ消す。
- 退避した旧版は直近 2 回分を残し、古いものから消す（名前の日時の順。今回の分は必ず残す）。
- 成功・失敗どちらでも、ダウンロードした zip（`.cache/update/dl/`）は消す。
- 更新のあとの起動に失敗したときの案内（7 章）も `apply.ps1` が出す（`-Explain`。`start.bat` は ASCII だけなので、日本語の文はこちらに置く）。

### 6.3 出さない・使えないとき

- 更新の API は、PrismUI を動かしている PC からだけ受け付ける。LAN に公開していても、ほかの PC や別のサイトからのリクエストでは動かない（`system/engines.py` の `local_problem` と同じ確かめ方。Origin / `Sec-Fetch-Site` も見る）。
- PrismUI フォルダに `.git` がある: `git pull` を案内する。
- `start.bat` から起動していない（`uv run server.py` を直接動かした開発中など）: 終了コード 42 を受け取る人がいないので出さない。`start.bat` が環境変数（例 `PRISMUI_LAUNCHER=1`）を渡し、それがあるときだけ出す。
- 更新の確認（`update_check`）を切っている: 今までどおり出さない。

### 6.4 元に戻す

- 直前の版は `.cache/update/backup-<旧版>-<日時>/` に、PrismUI フォルダと同じ並び（`app/`・`start.bat`・`README` など）で残る。
- 新しい版が起動できなかったときの戻し方を README に書く（退避先の中身を PrismUI フォルダに戻す）。
- 自動では戻さない。部品のそろえ直しに数分かかる正常な起動と見分けにくく、誤って戻す方が原因を調べにくくするため。起動に失敗したときは窓を閉じずに、退避先のパスと戻し方を表示する。

## 7. start.bat

更新を当てて起動し直す役を持つが、それ以外は本体（`app/`）に寄せない。cmd は実行中のバッチを少しずつ読み直すので、実行中に中身が変わると続きがおかしくなる。

- uv の呼び方: `"%UV%" --directory "%~dp0app" run server.py`。
  - 作業フォルダを `app/` にするので、1.5 以下から上書きした直後に直下に残った古い `server.py` を動かすことはない。
  - uv は作業フォルダから `.python-version` を探すので、直下に残った古い `.python-version` を拾わない（将来 Python の版を上げた版へ 1.5 以下から飛んだときに、片付けの前に起動に失敗するのを防ぐ）。この探し方は実装のときに実機で確かめる。
  - `--directory` が変えるのは uv の作業フォルダだけで、`start.bat`（cmd）のカレントフォルダは PrismUI フォルダのまま。uv が終われば `app/` を開いているものはない。
- uv の環境変数: `UV_PROJECT_ENVIRONMENT=%~dp0.venv` を足す（3.2）。`UV_CONFIG_FILE` は `%~dp0app\scripts\uv-isolated.toml` に変わる。どちらも今の `UV_*` の掃除の**あと**に設定する。
- `install-uv.ps1` は `app\scripts\`、`engines.json` は `app\` に変わる。
- 起動ループ: uv の終了コードが **42 と完全に一致し**、かつ `.cache\update\ready.json` があるときだけ `apply.ps1` を実行して起動し直す。`if errorlevel 42` は「42 以上」に一致するので使わず、`if "%ERRORLEVEL%"=="42"` で比べる。42 以外ならこれまでどおり `pause` して終わる。
- `apply.ps1` は `install-uv.ps1` と同じく、内側の `setlocal` で `set "PSModulePath="` を空にしてから Windows PowerShell 5.1 で呼ぶ（PowerShell 7 から `start.bat` を開いたときにモジュールの読み込みで失敗しないように）。
- 起動し直し: 「`apply.ps1` を実行 → 自分を呼び直す」は 1 つの括弧の中に書く。cmd は括弧の中を先に全部読むので、`apply.ps1` が `start.bat` を置き換えても続きを読み違えない。
  - 呼び直す前に `endlocal` して、冒頭の `setlocal` を閉じる（閉じないと環境変数が引き継がれ、`setlocal` の入れ子も増える）。`%~f0` は括弧を読んだ時点で展開されるので、`endlocal` のあとでも使える。
  - `call` を付けずに `"%~f0"` を呼ぶと、新しい `start.bat` を最初から実行して、古い方には戻らない。
  - 更新のあとの起動だと分かるように、環境変数ではなく**引数**を付けて呼ぶ（`"%~f0" --after-update`）。`endlocal` のあとに環境変数を設定すると、`start.bat` を開いた親の cmd の環境に残り、次に手で開いたときまで持ち越してしまうため。
  - 新しい `start.bat` は冒頭の `setlocal` の内側で、まず `set "PRISMUI_AFTER_UPDATE="` で消してから、`if "%~1"=="--after-update" set "PRISMUI_AFTER_UPDATE=1"` とする。`setlocal` の内側なので親の環境は汚さない。
  - `apply.ps1` が入れ替えなかった（終了コード 1）ときは、`--after-update` ではなく `--no-browser` で呼び直す（前の版のまま起動するので、7 章の失敗時の案内は出さない）。どちらの引数でも `PRISMUI_NO_BROWSER=1` にし、サーバーはこれがあるときブラウザを開かない（画面は 6.1 の 10 で自分で読み込み直す）。
  - サーバーは起動時に、使われずに残った準備（`new/`・`ready.json`・ダウンロードした zip）を消す（`start.bat` は起動の前に `apply.ps1` を動かすので、起動した時点で残っているものはもう使わない）。
- 更新のあとの起動（`--after-update`）で、uv の終了コードが 0 でも 42 でもないとき（部品のそろえ直しの失敗や、起動前のエラーで Python に届かなかったときも含む）は、`.cache\update\last-backup.txt` の退避先のパスと戻し方を表示してから `pause` する（6.4）。`start.bat` は ASCII だけなので、案内は英語の短い文にするか、案内用の `.ps1` を呼んで日本語で出す。
- 今の `start.bat` の中身（`.tools\uv` の確認と導入、uv の環境変数の掃除）はそのまま残す。
- ASCII だけで書くこと（今と同じ。スモークテストで確かめている）。

## 8. 移行（1.5 以下 → 分離した版）

1.5 以下にはアプリ内アップデートがないので、利用者がこの版の zip を一度手で上書き展開する（今までどおりの手順）。

1. 上書き直後: 新しい `start.bat` と `app/`、直下に古い本体の残り（`server.py`・`routes/`・`static/`・`pyproject.toml`・`.python-version` など）、利用者のフォルダはそのまま。
2. 新しい `start.bat` は `app\` を作業フォルダにして起動する（7 章）。直下の古い `.py` や `.python-version` は使われない。
3. 起動の最初に、5 章の片付けで直下の古い本体を `.cache/obsolete/` に移す。自作の `workflows/` と、書き換えた同梱ワークフローは残る（5.3）。
4. `.venv` は直下のものをそのまま使う（3.2）。

版を飛ばしても同じ。分離と同じ版で Python のフォルダ整理もしたが、1.5 以下からの上書きでは `app/` が新しく置かれるだけなので、`app/` の中に古い `.py` は残らない。これからの版で `app/` の中をまた整理しても、一覧は過去のすべての版を見ているので片付く。

別の場所に展開した人は、今までどおり古いフォルダの `userdata/` を写してもらう（README の「更新」）。

## 9. 確かめること

- スモークテスト（`.github/scripts/smoke-test.ps1`）を `app/` の並びに合わせ、zip は 5.1 の共通スクリプトで作る（片付けの一覧も入った、配布と同じ zip で確かめる）。
- スモークテストに移行の確認を足す: `v1.5.0` の zip を展開 → 自作のワークフロー（テスト用）と書き換えた `workflows/txt2img.json` を置く → 新しい zip を上書き → 起動できること、直下の古い `server.py` などが `.cache/obsolete/` に移っていること、自作と書き換えたワークフローが残っていること。
- アプリ内アップデートは、手元で古い版と新しい版の zip を用意して実機で確かめる（GitHub のリリースを指す URL を差し替えられるようにしておく）。途中で失敗させたとき（移動の失敗、`new/` の欠け）に古い版のまま起動できることも確かめる。
- ポートが使えず起動に失敗したとき（終了コード 3）に、更新を当てようとせず止まることを確かめる。

## 10. 段階

1. **P1**（`feature/split-app-dir` で実装。利用者の `workflows/` との合わせ方は P2）: `paths.py` を作り、パスを `APP_DIR` / `ROOT` に分ける。リポジトリを `app/` の並びにし、開発フォルダを `repo` に改名する。あわせて直すもの:
   - `start.bat`（7 章のうち、`app\` を作業フォルダにする・`.venv` の置き場・パス。起動ループは P3）、`release.yml`（版の確認を `app/pyproject.toml` に）、スモークテスト（`app/` の並び）
   - `.gitattributes`（`export-ignore` を `app/tests` に、開発用の文書 `docs/`・`AGENTS.md`・`CLAUDE.md` を足す）
   - `README`、`AGENTS.md`、`docs/architecture.md`、`docs/review-protocol.md`・`docs/dev-environment.md`（`git -C app` や「作業フォルダが `app/`」の前提）、外側の `CLAUDE.md`、メモリに書いたパス
2. **P2**（`feature/obsolete-cleanup` で実装）: 片付けの一覧（workflow。`fetch-depth: 0`、zip の作り方を共通スクリプトに、`.gitignore` に `/app/obsolete-files.txt`）と起動時の片付け。利用者の `workflows/` との合わせ方。移行のスモークテスト。
3. **P3**（`feature/self-update` で実装）: アプリ内アップデート（ロック・ダウンロード・照合・展開・`apply.ps1`・`start.bat` の起動ループ・画面）。`release.yml` で `PrismUI-<版>.zip.sha256` も載せる。
   - サーバー側は `system/selfupdate.py`（`/api/update` の中身と `POST /api/update/apply`）。配布 zip の URL・SHA256 は `system/updatecheck.py` がリリースのアセットから覚える。
   - 開発中の確かめ用に、環境変数 `PRISMUI_UPDATE_ZIP` に手元の zip を指定すると、GitHub の代わりにそれを使う（照合の値は隣の `<zip>.sha256`）。
4. P1〜P3 をまとめて 1 つの版で出す。
5. Python のフォルダ整理（`fix/py-packages`。`app/` の中だけ）も 4 と同じ版に入れる（2 章「取り込む順」）。直下の `.py` を `core/`・`gen/`・`prompt/`・`modellib/`・`system/` のパッケージに分けた（`docs/architecture.md`）。

## 11. 未決

なし。
