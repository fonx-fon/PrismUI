# PrismUI

日本語 | [English](README.en.md)

ComfyUI / Stable Diffusion WebUI Forge Neo を生成エンジンに、Ollama を LLM に使う、画像生成用の Web UI です。
左に履歴、中央にキャンバス、右に作業台を置いた画面で、プロンプトを書いて生成し、保存した画像やモデルの整理までを1か所で行えます。

生成そのものは ComfyUI / Forge Neo が行い、PrismUI はその手前の「書く・投げる・保存する・整理する」を担当します。
どちらのバックエンドでも同じ画面・同じプロンプトの書き方で使えます。

![スタジオ（生成画面）](.github/images/studio.png)

## 主な機能

- **2つのバックエンドを切り替えて使える**：ComfyUI と Forge Neo を同じ画面から、同じ書き方で使えます
- **プロファイル**：SDXL / Anima を切り替え。フォルダや生成設定をプロファイルごとに覚えます
- **書きやすいプロンプト欄**：色分け、Danbooru タグ補完（日本語でも引ける）、辞書・ワイルドカード、コメントアウト、重みの上げ下げ
- **生成キュー**：生成中でも次を積めます
- **img2img / inpaint / ADetailer**：ComfyUI でも Forge Neo でも、拡張機能なしで同じように使えます
- **LLM（Ollama）**：タグを自然文に変換、日本語の説明からタグを作る、プロンプトを整理する
- **ギャラリー**：保存した画像の検索・絞り込み、キーボード操作、ボツ箱、PNG Info の読み取り
- **モデル管理**：手元のモデルの一覧・整理・削除、Civitai からの情報の取得とダウンロード
- **VRAM 自動管理**：ComfyUI と Forge Neo（と Ollama）を併用するとき、足りなくなった分だけもう一方のメモリを空けます

## 動作環境

- **Windows 10 / 11**
- [uv](https://docs.astral.sh/uv/)（Python などは uv が用意します）
  - 入っていなければ、`start.bat` が確認してから PrismUI のフォルダ内（`.tools`）に入れます。PC 全体の設定は変えません
- 生成エンジン：[ComfyUI](https://github.com/comfyanonymous/ComfyUI) または [Stable Diffusion WebUI Forge Neo](https://github.com/Haoming02/sd-webui-forge-classic/tree/neo)（どちらか一方でも可）
- 任意：[Ollama](https://ollama.com/)（LLM 機能を使うとき）

PrismUI 自身は GPU を使わないので、生成に使う VRAM を減らしません。

## インストールと起動

### zip で入れる（おすすめ）

1. [Releases](https://github.com/fonx-fon/PrismUI/releases/latest) から `PrismUI-x.y.z.zip` をダウンロードします
2. zip を右クリック →「プロパティ」→ 下の「許可する」にチェックを入れて OK を押します
   - これをしないと、`start.bat` を開くたびに Windows のセキュリティの警告が出ることがあります
3. 好きな場所に展開します。`PrismUI` フォルダができます
   - 生成した画像は、`PrismUI` フォルダと同じ場所の `outputs` に保存されます（設定で変更可）

### git で入れる

```powershell
git clone https://github.com/fonx-fon/PrismUI.git
cd PrismUI
.\start.bat
```

### 起動

1. 使う生成エンジンを先に起動しておきます（使う方だけで構いません）
   - ComfyUI：生成中のプレビューを出すため `--preview-method auto` を付けて起動
   - Forge Neo：`--api` を付けて起動
     - 起動のたびにブラウザが開くのが邪魔なら、`--nowebui` で起動して「Forge Neo」タブの URL を `http://127.0.0.1:7861` にしてください
2. `start.bat` を実行し、ブラウザで **http://localhost:7870** を開きます

初回は必要なものをダウンロードするので、少し時間がかかります。

uv が PC に入っていないときは、`start.bat` が入れてよいか聞いてきます。Y と答えると、uv の公式リリースを PrismUI のフォルダ内（`.tools`）に入れ、Python やキャッシュもそこに置きます。PC 全体の設定は変えないので、PrismUI のフォルダを消せば一緒に消えます。すでに uv が入っていれば、そちらを使います。

## 最初の設定

初めて開いたときは「かんたん設定」が開きます。StabilityMatrix のフォルダを指定すると、モデルのフォルダと ComfyUI / Forge Neo の接続先を自動で埋め、起動引数の不足（`--api` など）やつながるかどうかも確かめます。あとから「設定」→「かんたん設定」「接続の確認」で開き直せます。

StabilityMatrix を使っていない場合は、次のように手で設定します。

右上の「設定」→「モデル・フォルダ」で、プロファイルごとにチェックポイントと LoRA のフォルダを指定します。
VAE などのフォルダは、空欄なら近くのフォルダから自動で探します。

**ComfyUI / Forge Neo からも同じフォルダが見えている必要があります**（StabilityMatrix の共有モデルフォルダならそのままで大丈夫です）。

ComfyUI / Forge Neo の接続先は「ComfyUI」「Forge Neo」タブで変えられます。
画像の保存先、Ollama の接続先、Civitai の API キー、VRAM 自動管理は「全般・保存先」タブにあります。

## 使い方

### スタジオ（生成画面）

- 上の帯でバックエンド（Comfy / Forge）とプロファイル（SDXL / Anima）を切り替え、モデルを選びます
- **Ctrl+Enter** で生成。生成中でも次を積めます
- 「中断」は実行中の1枚だけを止めて次へ進みます。待ちの一覧からは × で取り消せます
- **保存モード**：「一時保存」にすると、次に起動したとき自動で片付けます。試し打ちに便利です
- **履歴**：左端。「この設定を使う」でそのときの入力に戻せます
- **PNG Info**：画像を画面にドロップ（または Ctrl+V）すると、プロンプトや設定を読み取ります
- **プリセット**：プロンプト全体に名前を付けて保存・呼び出し
- モデル・LoRA のカードの ⓘ で、トリガーワードやサンプル画像などの詳細を見られます
- **ショートカット一覧**：入力欄の外で `?` を押すか、右上のキーボードのボタンで開きます

### プロンプトの書き方

| 書き方 | 意味 |
|---|---|
| `<lora:名前:0.8>` | LoRA を使う |
| `$名前` | 辞書。登録した中身に置き換わります |
| `__名前__` | ワイルドカード。ワイルドカードフォルダの txt / yaml から1つ選びます |
| `{a\|b}` | 候補から1つ選ぶ |
| `// …` `/* … */` | コメント（生成には使われません） |

- **Ctrl+/** でコメントにする / 戻す
- **Ctrl+↑↓** でカーソル位置の語の重みを上げ下げ
- 入力すると Danbooru タグの候補が出ます（オフでも Ctrl+Space で出せます）

### img2img / inpaint / ADetailer

右上の `txt2img` / `img2img` / `ADetailer` で切り替えます。

- **img2img**：入力画像を置いて描き直します。「マスク」をオンにすると、塗った部分だけを描き直す inpaint になります
- **ADetailer**：顔などを自動で見つけて、その部分だけをきれいに描き直します。生成後に自動でかけることもできます
  - 検出モデル（`.pt` / `.onnx`）は自分で用意して、ADetailer のフォルダに置いてください

マスク編集では、左ドラッグで塗り、右ドラッグで消します。ホイールでズーム、Space（または Ctrl）を押しながらドラッグで移動できます。
よく使う操作は画面の下に出ています。

![inpaint のマスク編集](.github/images/inpaint.png)

### プロンプト管理

上の「プロンプト管理」タブで、辞書・ワイルドカード・プリセットをまとめて編集します。
見つからない辞書や LoRA などがあれば、編集欄の右に表示されます。
左の一覧を右クリックすると、開かずにスタジオへの挿入・コピー・複製・削除ができます。

![プロンプト管理](.github/images/prompts.png)

### ギャラリー

保存した画像の一覧です。「保存済み」「一時保存」「ボツ箱」を切り替えて見られます。

- 絞り込み：文字、日付、モデル、LoRA
- キーボード：←→↑↓ で選ぶ、`X` でボツ、`S` で一時保存の画像を保存、`Enter` でこの設定を使う、`Space` で拡大
- ボツにした画像はすぐには消えません。設定で、一定日数後に自動で消すこともできます

![ギャラリー](.github/images/gallery.png)

### モデル管理・ダウンロード

- **一覧**：手元のモデルを種類ごとに表示し、容量の確認やメモ、分類ができます
- **情報の取得**：Civitai からモデルの情報とプレビュー画像を取ってきます
- **ダウンロード**：Civitai のモデルの URL を貼ると、適切なフォルダに保存します。
  ログインが必要なモデルには Civitai の API キー（「設定」→「全般・保存先」）が要ります

### LLM（Ollama）

プロンプト欄の「LLM」ボタンから使います。

- **自然文に変換**：タグを自然な英文にします（Anima 向け）
- **説明文から作る**：場面の説明（日本語でも英語でも）からタグを作ります
- **整理する**：タグを種類ごとに並べ替えます。タグそのものは変わりません

上の「LLM」タブで、使うモデルや指示を調整できます。

### VRAM 自動管理

ComfyUI と Forge Neo を両方使うときの機能です（「設定」→「全般・保存先」、または下のステータスバーの「自動VRAM」）。
オンにすると、VRAM が足りないときだけ、使っていない方のメモリを自動で空けてから生成します。

## 画像の保存

画像は PrismUI が保存します（既定は PrismUI のフォルダの隣の `outputs`）。ブラウザを閉じていても保存されます。
プロンプトや設定も画像に記録されるので、A1111 の PNG Info や Civitai でそのまま読めます。

## データの保存場所

| 場所 | 中身 | |
|---|---|---|
| `userdata/` | 設定、辞書、プリセット、入力中のプロンプトなど | **バックアップ推奨**。消えると元に戻せません |
| `.cache/` | サムネイルなど | 消しても大丈夫です |
| `../outputs/` | 生成した画像（設定で変更可） | |
| `../wildcards/` | ワイルドカード（設定で変更可） | |

## 更新

設定や履歴（`userdata/`）、入れた uv（`.tools/`）は zip に入っていないので、上書きしても消えません。念のため、更新の前に `userdata/` をバックアップしておくと安心です。

新しい版が出ると、1日1回の確認で見つけて、画面下のステータスバーにお知らせを出します。

- **zip で入れた場合**：新しい zip を、今の `PrismUI` フォルダがある場所に展開し、「ファイルを置き換える」を選びます
- **git で入れた場合**：`PrismUI` フォルダで `git pull` を実行します

## ComfyUI のワークフローを差し替える

そのままで使えるので、普通は不要です。
自分のワークフローを使いたいときは、ComfyUI でノードに次のタイトルを付けて「Export (API)」で書き出し、`workflows/` に置いて設定で選びます。

| タイトル | ノード |
|---|---|
| `POSITIVE` | ポジティブのプロンプト |
| `NEGATIVE` | ネガティブのプロンプト（任意） |
| `SAMPLER` | KSampler など |
| `LATENT` | 画像サイズ（任意） |
| `CHECKPOINT` | モデルの読み込み（任意） |
| `VAE` | VAE の読み込み（任意） |
| `CLIP` | Text Encoder の読み込み（任意） |

LoRA のノードや画像保存のノードは置かなくて構いません（PrismUI が対応します）。

## 開発

```text
server.py      起動・ルートの登録
settings.py    設定とプロファイル
services.py    キュー・バックエンド・ギャラリーなど共有するもの
routes/        API（機能ごと）
backends/      ComfyUI / Forge Neo との接続
jobs.py        生成キュー・画像の保存・VRAM 自動管理
pipeline.py    img2img / inpaint / ADetailer
static/        画面（ビルド不要の HTML / CSS / JS）
```

- 依存ライブラリの追加・削除は `uv add` / `uv remove` で行います
- Python を変更したら `uv run ruff check --select F .` で確認してください
- アクセスログは標準では出しません。出したいときは `userdata/config.json` に `"access_log": true` を書いて再起動してください

## ライセンス

このソフトウェアは [GNU Affero General Public License v3.0](LICENSE)（AGPL-3.0）で公開しています。全文はリポジトリ直下の `LICENSE` を見てください。
ADetailer の検出で使っている [Ultralytics](https://github.com/ultralytics/ultralytics) が AGPL-3.0 のため、それに合わせています。

- 使う・改変する・再配布するのは自由です。改変したものを配布するときは、そのソースコードも AGPL-3.0 で公開してください。
- 改変したものをサーバーで動かして、ネットワーク越しに他の人に使わせる場合も、利用者がそのソースコードを入手できるようにする必要があります（AGPL が GPL と違う点です）。

### 同梱データ・外部データ

- `data/tags_ac.json.gz`（タグ補完の同梱版）は [qdlabs/danbooru-tags](https://huggingface.co/datasets/qdlabs/danbooru-tags)（Apache License 2.0）から作成しています。出典と変更点は `data/NOTICE.md`、ライセンス全文は `data/LICENSE-Apache-2.0.txt` にあります。
- 設定の「タグ一覧を更新」で取得するデータ（qdlabs/danbooru-tags、[newtextdoc1111/danbooru-tag-csv](https://huggingface.co/datasets/newtextdoc1111/danbooru-tag-csv)）は同梱していません。各自の PC が Hugging Face から直接ダウンロードするもので、それぞれのデータセットのライセンスに従います。
- 依存ライブラリ（`pyproject.toml`）は、それぞれのライセンスに従います。
