# PrismUI — プロジェクトコンテキスト

> このファイルは AI エージェントが新規セッション開始時にプロジェクト全体像・設計意図・開発方針を即座に把握するためのリファレンスです。

## 1. プロジェクト概要

**PrismUI** は、ComfyUI / Stable Diffusion WebUI Forge Neo（画像生成）と Ollama（LLM）をバックエンドに統合して扱う自作 Web UI（デザインコンセプト: **Atelier Slate** — 左に履歴、中央にキャンバス、右に作業台）。

- **動作環境**: Windows / Python 3.12（`uv` で環境・依存管理。バージョンは `.python-version` で固定）
- **フォルダの並び**: リポジトリの直下（= 配布 zip の直下）に `start.bat`・文書、本体は `app/`。設定・ログ・`.venv` などの利用者のデータは `app/` の外（直下）に置く。コードでは `paths.py` の `APP_DIR`（本体）/ `ROOT`（直下）からパスを組み立てる（設計は `docs/self-update.md`）
- **文書の中のパスの書き方**: このファイルと `docs/` では、本体のファイル（`server.py`・`routes/*.py`・`static/...`・`scripts/...` など）は `app/` を省いて `app/` からの相対で書く。利用者のデータ（`userdata/`・`.cache/`・`.venv/`・`.tools/`・`logs/`・`workflows/` など）と直下の配布ファイル（`start.bat` など）は直下からの相対。どちらか紛らわしいときは `app/` を付けて書く
- **起動方法**: `start.bat`（`app\` を作業フォルダにして `uv run server.py`。環境は直下の `.venv`）→ `http://127.0.0.1:7870`
- **初回起動挙動**: `uv` が `.venv` を構築し、`userdata/` を自動作成して `userdata/config.json` がなければ `config.example.json` から自動生成する

---

## 2. 技術スタック

### バックエンド
- **言語 / ランタイム**: Python 3.12（管理: `uv`, `.python-version`, `pyproject.toml`, `uv.lock`）
- **Web サーバー**: FastAPI + Uvicorn（REST API `/api/*` + WebSocket `/ws` + 静的ファイル配信）
- **HTTP / WS クライアント**: `httpx`, `websockets`
- **画像・設定処理**: `pillow` (PIL), `pyyaml`
- **物体検出（After Detailer）**: `torch`, `torchvision`（**`pytorch-cpu` インデックス固定・VRAM 消費ゼロ**）, `ultralytics`（YOLO / SAM 2.1）
- **OS / GPU 計測**: `ctypes` 経由で NVIDIA NVML (`nvml.dll`)、Windows DXGI / PDH / `iphlpapi` を直接参照（追加パッケージなし）

### フロントエンド
- **構成**: ビルドツール・フレームワーク不使用の **Vanilla HTML + CSS + ネイティブ ES Modules**
- **エントリポイント**: `static/index.html` → `<script type="module" src="/js/main.js">`
- **通信**: `fetch` (`/api/*`) + WebSocket (`/ws`: キュー状態・ステップ進捗・バイナリプレビュー・保存/完了通知)
- **フォント**: システムフォント（`system-ui` / `ui-monospace`）

### 連携する外部サービス
- **ComfyUI** (既定 `http://127.0.0.1:8188`): REST + WebSocket
- **Forge Neo** (既定 `http://127.0.0.1:7860`): `/sdapi/v1/*`
- ComfyUI / Forge Neo は、PrismUI のフォルダの中に入れて起動・停止を任せることもできる（`system/engines.py`。設計は `docs/engine-install.md`）。その場合 URL はポートから決まり、今のバックエンドだけ PrismUI と一緒に起動する（起動が終わる前の生成はキューで待つ）
- **Ollama** (既定 `http://127.0.0.1:11434`): ステータス確認・VRAM 解放（LLM タブ統合予定）
- **Civitai API**: モデル詳細・サンプル画像取得・並列ダウンロード

---

## 3. 詳細ドキュメント（必要なときに読む）

毎回は読まなくてよい詳細は `docs/` に分けてある。該当する作業のときに読むこと。

- `docs/architecture.md` — ディレクトリ構成とモジュール責務・Git 管理外のローカルファイル。ファイルの置き場所や責務を知りたいとき、ファイルを追加・移動・削除するときに読む。
- `docs/i18n.md` — 表示言語（`t()` / `tr()`・`data-i18n` 属性・辞書 JSON）の詳細ルール。画面やサーバーから出る文言を追加・変更するときに読む。
- `docs/roadmap.md` — 予定している機能・検討事項。次に何を作るか考えるとき、機能を作り終えて項目の状態を更新するときに読む。
- `docs/i2i-stage-input.md` — I2I 系入力画像 UX 刷新（ステップ 1a〜3。3 は ADetailer の検出プレビュー）の設計方針・実装メモ。I2I の入力・候補・履歴まわりや検出プレビューを直すときに読む。
- `docs/engine-install.md` — ComfyUI / Forge Neo を PrismUI から入れて起動を管理する機能（`feature/engine-install`）の設計・決定事項・段階の計画。この機能を実装・レビューするときに読む。
- `docs/self-update.md` — 本体を `app/` に分ける・版から消えたファイルの片付け・アプリ内アップデートの設計（`fix/self-update-design` で作成）。この機能を実装・レビューするとき、フォルダの並びや更新の仕組みを変えるときに読む。
- `docs/dict-hierarchy.md` — 辞書（`$名前`）の親子（`$親/子`。親は 1 つのプロンプトに 1 回だけ入る・3 段まで）の設計と、LoRA キャラシートとの関係。辞書の展開・補完・プロンプト管理のツリーを直すときに読む。
- `docs/lora-sheet.md` — LoRA シート（LoRA ごとのセット・差分パーツをシートにまとめて `%名前` で展開する。LLM で下書きを作るところは試作中）の設計・下書きの作り方・段階の計画。この機能を実装・レビューするときに読む。
- `docs/branching.md` — いつブランチを切るか・ブランチの種類・切る元とマージ先・レビューの要否。ファイルを変える作業を始めるとき（今が `dev` / `main` のとき、今のブランチと関係のない作業のときは必ず）、マージ・リリースするときに読む。
- `docs/review-protocol.md` — Claude Code と Antigravity の相互レビューの進め方（`.review/` のファイルで受け渡す。実装側がもう片方の CLI を画面なしで起動してレビューを頼む）。レビューに出す・レビューする・指摘に答えるときに読む。
- `docs/dev-environment.md` — PC ごとの開発環境の準備（Antigravity CLI・Claude Code CLI の許可やログインなど）。新しい PC で開発を始めるとき、開発に使う道具が思ったとおりに動かないときに読む。
---

## 4. アーキテクチャと設計上の重要原則

1. **バックエンド差異の完全吸収 (`backends/`)**
   - ハブ内部では ComfyUI 互換の正規化キー（例: `euler_ancestral` / `normal`）を共通表現とし、`backends/mapping.py` で A1111/Forge Neo と相互変換する。
   - モデル一覧はローカルフォルダから走査し、投入時に各バックエンド側のモデル名・LoRA名へ照合（完全一致 → ファイル名一致 → ゆるい一致）する。
   - ComfyUI ワークフローはノード ID ではなく `_meta.title`（`POSITIVE`, `NEGATIVE`, `SAMPLER`, `LATENT`, `CHECKPOINT`, `VAE`, `CLIP`）でノードを探索する。SaveImage は PreviewImage に置換し、**保存は必ずハブ側で行う**（二重保存防止・A1111 `parameters` 埋め込み統一）。

2. **プロファイル設計 (`sdxl` / `anima` / `krea2`)**
   - `core/settings.py` の `PROFILE_DEFS` で管理し、設定画面・フォルダの割り当て・系統の判定などはすべてここから組み立てる（モデル名で分岐を書かない。足し方は `docs/architecture.md`「プロファイル（モデルの系統）を足すとき」）。フォルダ構成は StabilityMatrix の `Models/` 階層を想定し、VAE / TextEncoders / ADetailer パスが空欄の場合はチェックポイントフォルダから兄弟ディレクトリを自動推測する。

3. **拡張不要の Inpaint / After Detailer パイプライン (`gen/pipeline.py`, `gen/detector.py`, `gen/cropstitch.py`, `gen/inputs.py`)**
   - ComfyUI / Forge Neo どちらのバックエンドでも拡張ノードに依存せず同一品質を出すため、検出（CPU YOLO / SAM 2.1）→ マスク整形・クロップ＆リサイズ → バックエンドの標準 `run_step` → 境界フェザリング合成をハブ側で完結させている。
   - 入力画像・マスクは `InputStore`（`.cache/inputs/`）に保存し、キューや WebSocket には短い ID のみ流す。

4. **実測ベース VRAM 自動管理 (`system/vram.py`, `gen/jobs.py`)**
   - バックエンド API の報告値ではなく、ローカル接続時は NVML / Windows DXGI+PDH で物理 VRAM とポート単位のプロセス専用 VRAM を直接計測する。
   - `auto_vram` ON 時は共通キューで直列実行し、必要時のみ他バックエンド（および設定により Ollama）の VRAM を解放する。外部 UI で生成中のバックエンドは待機して妨害しない。

5. **画像保存とメタデータ互換 (`gen/jobs.py`, `gen/gallery.py`)**
   - 保存先 `output_dir`（または一時保存 `temp_dir`）へ日付フォルダ形式で PNG 保存し、A1111 互換 `parameters` チャンク（および ComfyUI ワークフロー、展開前プロンプトの `Template:`、ADetailer 情報）を埋め込む。

6. **モデル管理台帳と個人データ集約 (`userdata/`, `modellib/modelmgr.py`)**
   - 消えてはいけない個人設定・資産はすべて `userdata/` に集約（再生成可能な `.cache/` と明確に分離）。
   - 画面の状態は `store`（`static/js/core/dom.js`）経由で保存する。localStorage はブラウザ・オリジン（localhost / 127.0.0.1・ポート）ごとに別物なので、消えると困るキーは `SYNC_KEYS` に入れて `userdata/ui_state.json` にも保存する（起動時にトップレベル await で読込、変更は 0.8 秒まとめて送信、画面を閉じる直前は sendBeacon）。パネル幅・開閉・一覧の絞り込みなど表示の好みは localStorage のみ。新しく `store.set` するキーを足すときは、どちらに置くかを決めること。
   - `server.py` は `127.0.0.1` で画面（`/`）を開いたときに `localhost` へ 307 転送する（同じ理由の保険）。
   - 開いている画面（タブ・モデル管理のサブタブ）だけは `store` ではなく URL の `#`（`#gallery`・`#models/dl` など。`dom.js` の `setViewHash`）に書き、読み込み直したら `views/prompts.js` の `restoreModeFromUrl` で戻す。タブごとに持つので、新しく開くとスタジオから始まる。履歴は足さない（`replaceState`）。
   - モデル管理タブは毎回ディスク走査・判定を行わず `userdata/models_registry.json`（台帳）から即表示する。差分同期時のみ新規・変更ファイルに対してサイドカー→safetensorsヘッダの順でベースモデルを1回だけ判定し、ユーザーが手動確定した分類（`base_source == "manual"`）やメモは再同期・補完でも保護する。

---

## 5. 開発ルール・コーディング規約

- **編集の前にブランチを確かめる**: ファイル（コード・`docs/`・`AGENTS.md` など）を変える前に、今のブランチを確かめる。`dev` / `main` にいるとき、または今のブランチと関係のない作業のときは、最初の編集より前に、`docs/branching.md` の表の「切る元」からブランチを切る（今のブランチからは切らない。人に言われなくても切る。`dev` と `main` には直接コミットしない）。種類と切る元、うっかり違うブランチで編集してしまったときの戻し方は `docs/branching.md`。
- **パッケージ管理**: Python 依存の追加・更新は必ず `app/` で `uv add` / `uv remove` を使用する。`torch` / `torchvision` は VRAM を消費しないよう `pytorch-cpu` インデックスを維持すること。
- **設定スキーマ変更**: 新しい設定項目を追加する場合は `config.example.json` と `core/settings.py` の `_normalize_cfg()` の両方を更新し、既存 `config.json` との後方互換性を保つ。
- **フロントエンド構成**: ビルド工程・外部フレームワークは導入せず、Vanilla ES Modules + Plain CSS の責務分割（`core/` / `prompt/` / `studio/` / `views/` と対応 CSS）を維持する。
- **責務の境界**:
  - バックエンド固有仕様は `backends/comfy.py`, `backends/forge.py`, `backends/mapping.py` に閉じ込める。
  - ブロッキング I/O や CPU 推論（YOLO / 画像処理）は FastAPI イベントループを塞がないようスレッドプール (`run_in_threadpool` / `asyncio.to_thread`) で実行する。
- **共通処理の利用（`core/util.py` / `modellib/civitai.py`）**:
  - 利用者が指定した相対パスでファイルを開くときは、自前で `resolve()` せず `safe_join` / `safe_image` を通す（`../` によるフォルダ外アクセス防止）。
  - `userdata/` 配下や利用者の資産（ワイルドカード等）の保存は `atomic_write_json` / `atomic_write_text` を使う（書き込み途中で落ちても元ファイルを壊さない）。
  - Civitai API は `civitai.get_json` を使い、`CivitaiError` を各層の例外（`HTTPException` 等）に変換する。
- **API ルートの追加**: 新しいエンドポイントは該当する `routes/*.py` の `router` に追加する（新機能なら `routes/` にファイルを足し、`server.py` の登録タプルに加える）。共有オブジェクトは `services.py`、設定は `core/settings.py` から import し、`routes` 同士では import し合わない。
- **Python の置き場所**: 本体のモジュールは `core/`（土台）・`gen/`（画像生成）・`prompt/`・`modellib/`・`system/` のどれかに置き、`from core.settings import CFG` / `from gen import jobs` のように書く（構成は `docs/architecture.md`）。`app/` の直下に置くのは、片付けより先に動く `paths.py`・`applog.py`・`obsolete.py` と、起動の入口の `server.py`、各パッケージをまとめる `services.py` だけ。ファイルを移したり消したりしても、上書き展開で残る古いファイルは起動時に片付く（`docs/self-update.md` 5 章）。
- **静的チェック**: Python を変更したら `app/` で `uv run ruff check --select F .` を実行し、未使用 import・未定義名がないことを確認する（ruff は dev 依存）。
- **開発中の uv**: `app/` で uv を動かすときは、環境変数 `UV_PROJECT_ENVIRONMENT` を直下の `.venv`（絶対パス）に向ける。向けないと `app/.venv` が別にできる（`start.bat` は自分で向けている）。
- **UI・コメント言語**: コードコメントは日本語。UI・サーバー文言は ID キー方式で `static/i18n/<言語>.json` に置き、JS は `t()`、サーバーは `tr()` を通す（日本語を直接書かない・文をつなぎ合わせて作らない）。詳細は `docs/i18n.md`。
- **JS の構文チェック**: `node --check file.js` は `import` を含む `.js` だと構文エラーでも通ってしまう。`.mjs` に写してから `node --check` する。
- **本ファイルの維持**: 新規ファイルの作成・移動・削除、または設計方針の変更を行った場合は、作業完了時に必ず `AGENTS.md` と `docs/` 配下の該当ファイル（構成なら `docs/architecture.md`、文言ルールなら `docs/i18n.md`、機能の予定・完了なら `docs/roadmap.md`）を最新状態に更新すること。`CLAUDE.md` は Claude Code に `AGENTS.md` を確実に読ませるための `@AGENTS.md` の1行だけなので、内容は書き足さない。
- **走査禁止**: `.venv/`, `.cache/`, `.tools/` 配下はトークン浪費防止のため検索・ファイル一覧取得の対象外とすること。
- **取り消せない操作への確認徹底（UX 原則）**: アプリ機能の開発・改修時は、データやファイルの完全削除・上書き・一括クリア・設定リセットなど元に戻せない操作を実行する前に、必ず確認ダイアログ（`static/js/core/dom.js` の `askConfirm`）を挟むこと。
