# PrismUI v0.4

ComfyUI / Forge Neo と Ollama を裏に置いた、自作の生成画面。
画面のデザインは「Atelier Slate」（左に履歴、中央にキャンバス、右に作業台）。

## 起動

環境は [uv](https://docs.astral.sh/uv/) で管理（`pyproject.toml` / `uv.lock`）。

1. 生成に使う側を起動する（使う方だけでよい）
   - ComfyUI：プレビュー付きで `python main.py --preview-method auto`
   - Forge Neo：API を有効にして起動（`--api`）
2. `start.bat`（または `uv run server.py`）を実行 → ブラウザで http://127.0.0.1:7861
   初回は uv が `.venv` を作って依存を入れ、`config.json` も `config.example.json` から自動生成する。パッケージを足すときは `uv add パッケージ名`

## バックエンドとプロファイル

上の帯で切り替える。どちらも `config.json` に記録される。

- **バックエンド**：`Comfy` / `Forge`（Forge Neo の `/sdapi/v1`）。サンプラー名などの違いはハブが吸収する
- **プロファイル**：`SDXL` / `Anima`。プロファイルごとに次を持つ
  - チェックポイント（Anima はモデル本体）・LoRA・VAE・Text Encoder（Anima のみ）のフォルダ
  - ComfyUI 用のワークフロー（`workflows/txt2img.json` / `workflows/anima.json`）と Forge のプリセット
  - 生成設定の標準値（SDXL：euler_ancestral / normal / CFG 6 / 25、Anima：er_sde / simple / CFG 4 / 28）。
    一度変えた値はプロファイルごとに画面が覚え、切り替えると戻る
  - 最後に選んだチェックポイント・VAE・Text Encoder

フォルダは右上の「設定」→「モデル・フォルダ」で指定する。VAE と Text Encoder のフォルダが空欄なら、
チェックポイントのフォルダと同じ `Models` の下の `VAE` / `TextEncoders` を使う（StabilityMatrix の並び）。

一覧はすべてこのフォルダから読み、生成するときに ComfyUI / Forge 側の名前に対応づけて送る。
ComfyUI / Forge からも同じフォルダが見えている必要がある（StabilityMatrix の共有モデルフォルダなら通常そのままでOK）。

## 生成画面（スタジオ）

- **モデルの横**：MODEL、VAE（標準は「自動」＝チェックポイントに内蔵のもの。Anima は qwen_image_vae）、
  TE（Text Encoder。Anima のときだけ）。↻ でモデル・LoRA・VAE・Text Encoder をまとめて読み直す
- **プロンプト**：入力しながら色分け（LoRA＝青藍 / 辞書＝琥珀 / ワイルドカード＝緑 / 候補 `{a|b}`＝紫 / コメント＝灰）。
  `<lora:名前:0.8>`（`<lora:名前:モデル側:CLIP側>` も可）で LoRA を適用。見つからない LoRA・辞書・ワイルドカードだけ下に警告が出る
  - **コメント（一時無効・メモ）**：`// …` は行末まで、`/* … */` は範囲（複数行も可）を無効にする。生成のときは取り除いて送り、
    元の書き方（`Template:`）には残る。Ctrl+/ で行・選択範囲、Ctrl+Shift+/ で単語・範囲を切り替え（素材の編集欄でも同じ）
  - **Ctrl+↑↓**：カーソル位置の語（または選択範囲）の重みを上げ下げ（A1111 と同じ `(語:1.1)` の形）
- **LoRA の名前の照合**：完全一致 → ファイル名一致（フォルダ違いは無視）→ ゆるい一致
  （StabilityMatrix が付ける末尾の `_1234567` や、大文字小文字・`_` `-` `.` の違いを無視。1つに決まるときだけ）
- **生成キュー**：生成中でも「生成」で次を積める。バッチ回数の分だけ1件ずつ積む（ワイルドカードは1件ごとに展開、シードは1ずつずらす）。
  画像の右上に待ちの一覧（× で取り消し、実行中のものは中断）。「中断」は実行中の1件だけ止めて次へ進む。
  生成中のプレビューと進捗は、ほかのタブ・再読み込み後の画面にも出る
- **バッチサイズ2以上**：終わったらその回の画像を並べて表示。1枚を押すと大きく、左上の「▦ 並べる」とサムネイルで行き来。
  生成中のプレビューは1枚で表示（ComfyUI は1枚目の途中経過だけ、Forge は全体をまとめた1枚が届く）
- **履歴**：左端。クリックで表示、画像の下の「この設定を使う」で入力を復元（辞書・ワイルドカードは元の書き方で戻す）
- **拡大表示**：画像をクリック（または「拡大」）。←→ で前後、クリックで原寸、Esc で閉じる
- **プリセット**：プロンプト全体（ポジ・ネガ）を名前で保存。「プリセット ▾」で入れ替え、「保存」で登録。
  サムネイルは任意（保存済みの生成画像から選ぶ）。`hub\presets.json` に保存
- **PNG Info**：画像を画面のどこかにドロップ（または Ctrl+V / ファイルを選ぶ）。A1111系・ComfyUI・NovelAI の画像から読む。
  「プロンプトを使う」（標準）/「設定もすべて合わせる」。LoRA の名前は手元のファイルに合わせて書き換える
- **チェックポイント / LoRA の一覧**：カードの ⓘ で詳細（`.cm-info.json` のトリガーワード・説明、
  safetensors から読む Training dataset tags・学習情報、Civitai のサンプル画像とその生成パラメータ）。
  LoRA の詳細から「＋ 辞書に登録」で、LoRA のタグ＋トリガーワード入りの辞書項目を作れる
- Ctrl+Enter で生成。右上の ☀ / ☾ でテーマ切替。下のステータスバーで VRAM・各バックエンド・LLM の状態を確認し、メモリを解放できる

## VRAM 自動管理（ComfyUI と Forge Neo を併用するとき）

⚙ 設定 → 全般 の「VRAM 自動管理」。下のステータスバーの「自動VRAM」からも開ける。`config.json` の `auto_vram` など。

- ON にすると、ComfyUI と Forge Neo の生成を共通のキューで1本ずつ順番に実行する（OFF ならそれぞれ独立して動く）
- 依頼する直前に「モデルの大きさ＋余裕マージン（既定 2GB）」と空き VRAM を比べ、足りないときだけもう一方のバックエンドのメモリを自動で解放する。
  同じバックエンド・同じモデルなら解放しない。もう一方が外部の画面から生成中なら、終わるまで待つ（邪魔しない）
- それでも足りないときは Ollama の LLM も解放する（別に ON / OFF できる）
- 解放したときは画面に通知が出る

## 保存

画像は **ハブが** `output_dir`（既定 `..\outputs`）に日付フォルダで保存する
（画面を閉じていても・再読み込みしても保存される。ハブを再起動しても、その間に終わった分は起動時に拾う）。
A1111形式の `parameters` が入るので A1111 の PNG Info や Civitai で読める（ComfyUI の画像はワークフローも入る）。
ComfyUI へは「Save Image」を「Preview Image」（一時保存）に差し替えて送るので二重保存にならない。
辞書・ワイルドカードを使ったときは、展開後のプロンプトと元の書き方（`Template:`）の両方を記録する。

## ギャラリー

上の「ギャラリー」タブ。`output_dir` の画像を一覧する。

- 絞り込み：文字（プロンプト・シード。空白区切りで全部含むもの）、日付、モデル、LoRA、★だけ
- キーボード：←→↑↓ で選ぶ、`1` で★、`X` でボツ、`Enter` でこの設定を使う、`Space` で拡大（拡大中も ←→・`1`・`X` が使える）
- ボツは消さずに `output_dir\_trash\` へ移すだけ（日付フォルダの形のまま）。「ボツ箱」で見て、`X` で戻せる。
  完全に消すときはエクスプローラーで `_trash` を消す
- ★は `hub\gallery_marks.json` に記録（画像には書き込まない）。索引は `hub\.cache\gallery.json`（消しても作り直す）

## ダウンロード（Civitai）

上の「ダウンロード」タブ。Civitai のモデルの URL（または ID）を貼ると、バージョン・ファイル・サンプル画像・トリガーワードを表示して、
チェックポイント / LoRA / VAE をプロファイルのフォルダへダウンロードする。

- **保存先の推測**（`organize.py`）：ベースモデルとタグからフォルダを推測する。
  - ベースモデルの表（Pony → SDXL/Pony など）と、タグ → カテゴリの表で決める
  - パターンは LoRA が `{base_model}/{sub_type}/{category}`、Checkpoint が `{base_model}/{sub_type}`。プロファイルのフォルダが `{base_model}` の階層にあたる
  - フォルダ名は今あるものの綴りに寄せる（Character → Characters）。カテゴリが曖昧なときは候補のボタンから選ぶ。手で変えてもよい
  - 表を変えるときは `organize.py` の `RULES`
- **ダウンロード**（`civdl.py`）：1件ずつ順番に落とす（キュー）。サーバーが Range に対応していれば4分割で並列に落とす。
  右の一覧で進捗・取り消し・再試行・エクスプローラーで表示
- **落とし終わったら**：SHA256 を確かめ、横に `.cm-info.json`（StabilityMatrix 形式）と `.preview.*` を置く → モデル一覧・詳細画面にそのまま出る。
  Civitai に記録されたハッシュと違うときは、大きさが合っていれば残して ⚠ を出す（作者がファイルを差し替えたときによくある）
- ログインが必要なモデルは ⚙ 設定 → 全般 の Civitai APIキー（または環境変数 `CIVITAI_API_KEY`）が要る。一覧は `hub\.cache\downloads.json`
- Civitai の成人向け画像をぼかすかどうかは ⚙ 設定 → 全般（モデル詳細・ダウンロード画面の両方に効く）

## 素材（辞書・ワイルドカード・プリセット）

上の「素材」タブでまとめて管理する。

- `__名前__` `{a|b}` `{2$$a|b|c}` `{0.5::a|b}` … A1111 の Dynamic Prompts と同じ書き方。
  ワイルドカードは `wildcards_dir`（既定 `..\wildcards`）の txt（1行1候補）/ yaml
- `$名前` … 辞書（この画面独自）。名前を書くと登録した中身に置き換わる。`hub\prompt_dict.json` に保存
- お互いの中に書いてもよい（展開して出てきたものをさらに展開）。堂々巡りは右の「チェック」で警告
- 編集欄で `$名前` / `__名前__` にカーソルを置くと中身をちら見せ。Ctrl+クリック / F12 でその項目へ（なければ作る）
- 辞書・ワイルドカードの中にもコメント（`//` `/* */`）を書ける。展開するときに取り除く
- 生成画面：分類ボタンから挿入、`$` `__` で補完、「展開を試す」

## ワークフローの差し替え（ComfyUI）

`workflows/txt2img.json`（SDXL）と `workflows/anima.json`（Anima）はそのまま使える。
別のワークフローを使いたくなったら、ComfyUI でノードに **タイトル** を付けて「Export (API)」で書き出し、
`workflows/` に置いて設定でプロファイルに割り当てる。

| タイトル | ノード | 使う入力 |
|---|---|---|
| `POSITIVE` | ポジティブのテキストエンコード | text |
| `NEGATIVE` | ネガティブ（任意） | text |
| `SAMPLER` | KSampler など | seed（noise_seed）/ steps / cfg / sampler_name / scheduler |
| `LATENT` | 空の潜在画像（任意） | width / height / batch_size |
| `CHECKPOINT` | チェックポイント / UNET の読み込み（任意・無ければ自動で探す） | ckpt_name / unet_name |
| `VAE` | VAE の読み込み（任意） | vae_name |
| `CLIP` | Text Encoder の読み込み（任意） | clip_name |

- LoRA は `SAMPLER` の model 入力と `POSITIVE` の clip 入力の参照元をたどって差し込むので、ローダーノードは置かなくてよい
- VAE を指定したのに雛形に VAE の読み込みノードがない場合（SDXL の `txt2img.json` など）は、VAELoader を足してつなぎ替える

## 構成

```
server.py          起動・終了処理と API ルートの登録・画面ファイルの配信
settings.py        設定（config.json）・プロファイル・フォルダの決まりごと
services.py        キュー・バックエンド・ギャラリーなど、全体で1つずつ持つもの
routes/            画面とのやりとり（機能ごと：モデル・ダウンロード・生成・素材・ギャラリー・設定など）
jobs.py            生成キューと保存（バックエンドから届いた画像を保存して画面に配る）・VRAM 自動管理
backends/          生成バックエンド
  base.py            共通の決まりごと
  comfy.py           ComfyUI（ワークフローに流し込んで /prompt へ）
  forge.py           Forge Neo（/sdapi/v1/txt2img、/progress でプレビュー）
  mapping.py         サンプラー名・モデル名などの対応づけ
gallery.py         保存した画像の索引・★・ボツ
workflow.py        雛形への値の流し込みと LoRA・VAE の差し込み
modelinfo.py       モデル横の情報ファイル・safetensors の学習情報の読み取り
promptexpand.py    辞書・ワイルドカード・{a|b} の展開とコメントの除去
civdl.py           Civitai からのダウンロード（キュー・分割並列・ハッシュ確認・情報ファイル）
organize.py        ダウンロード先フォルダの推測（ベースモデル・タグ → フォルダ）
workflows/         ComfyUI 用の API 形式ワークフロー雛形
static/index.html  画面（v0.3「Atelier Slate」。旧デザインは static/index.*.html）
```

## 次にやること

- LLMタブ：タグ→自然文に変換して「生成に送る」（Anima 向け。ollama-playground の部分を取り込み）
- img2img・アップスケール・Hires.fix などワークフローの切り替え
- 素材：分類ごとの入れ替え（「1つだけ」の分類）、組み合わせ全部（総当たり）、LLMでワイルドカードの中身を作る
- リージョナルプロンプト（Regional Prompter と同じ書き方）
- チェックポイントごとに使う VAE を覚える

## ライセンス

このソフトウェアは [GNU Affero General Public License v3.0](LICENSE)（AGPL-3.0）で公開しています。全文はリポジトリ直下の `LICENSE` を見てください。

- 使う・改変する・再配布するのは自由です。改変したものを配布するときは、そのソースコードも AGPL-3.0 で公開してください。
- 改変したものをサーバーで動かして、ネットワーク越しに他の人に使わせる場合も、利用者がそのソースコードを入手できるようにする必要があります（AGPL が GPL と違う点です）。

### 同梱データ・外部データ

- `data/tags_ac.json.gz`（タグ補完の同梱版）は [qdlabs/danbooru-tags](https://huggingface.co/datasets/qdlabs/danbooru-tags)（Apache License 2.0）から作成しています。出典と変更点は `data/NOTICE.md`、ライセンス全文は `data/LICENSE-Apache-2.0.txt` にあります。
- 設定の「タグ一覧を更新」で取得するデータ（qdlabs/danbooru-tags、[newtextdoc1111/danbooru-tag-csv](https://huggingface.co/datasets/newtextdoc1111/danbooru-tag-csv)）は同梱していません。各自の PC が Hugging Face から直接ダウンロードするもので、それぞれのデータセットのライセンスに従います。
- 依存ライブラリ（`pyproject.toml`）は、それぞれのライセンスに従います。
