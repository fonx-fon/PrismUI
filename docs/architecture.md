# ディレクトリ構成とモジュール責務

> いつ読むか: ファイルの置き場所や責務を知りたいとき、ファイルを追加・移動・削除するとき。
> 設計原則と開発ルールは `AGENTS.md` を参照。

```text
PrismUI/                    # リポジトリの直下 = 配布 zip の直下（docs/self-update.md）
├── AGENTS.md               # AI エージェント向けのプロジェクト全体像・開発方針（Claude Code / Antigravity 共通）
├── CLAUDE.md               # Claude Code に AGENTS.md を確実に読ませるための1行（@AGENTS.md）
├── docs/                   # AGENTS.md から参照する詳細ドキュメント（構成・i18n・ロードマップ・ブランチ・レビューの決まり・開発環境の準備等）
├── README.md               # ユーザー向け機能説明（英語版は README.en.md）
├── LICENSE
├── .gitattributes          # 改行コード（LF / .bat は CRLF）・配布 zip に入れないもの（export-ignore。tests・.github・開発用の文書）
├── start.bat               # Windows 起動スクリプト（.tools\uv の uv で app\server.py を起動。環境は直下の .venv。PC の uv・Python・uv の設定は使わない）
├── .github/                # リリース用 Actions（release.yml・配布 zip を作る build-zip.py・起動と移行の確認 smoke-test.ps1）と README 用画像
│
└── app/                    # 本体（アプリ内アップデートで丸ごと入れ替える。system/selfupdate.py・scripts/apply.ps1）
    ├── .python-version         # uv が使う Python のバージョン
    ├── pyproject.toml          # uv 依存管理（torch/torchvision は pytorch-cpu 指定）
    ├── uv.lock                 # 依存ロックファイル
    ├── engines.json            # 入れる道具・エンジンの版の固定（uv・MinGit・Python・torch・ComfyUI・Forge Neo の版と URL・sha256。設計は docs/engine-install.md）
    ├── config.example.json     # 設定テンプレート（Git 管理対象）
    │
    │   # 直下に残すもの: 片付け（obsolete.py）より先に動く paths・applog・obsolete と、起動の入口 server、各パッケージをまとめる services（docs/self-update.md）
    ├── server.py               # FastAPI エントリポイント（lifespan・ルーター登録・静的ファイル配信のみ）
    ├── paths.py                # フォルダの場所 APP_DIR（本体 = app/）・ROOT（PrismUI フォルダ = 利用者のデータ）。ほかの本体モジュールを import しない
    ├── applog.py               # ログをファイルに残す（logs/。PrismUI 自身・エンジン・導入。種類ごとに直近 5 回分）
    ├── obsolete.py             # 版から消えたファイルの片付け（obsolete-files.txt と中身が一致するものを .cache/obsolete へ移す。server.py の先頭で、ほかの本体モジュールより先に動く）
    ├── services.py             # 共有シングルトン（http・hub・各バックエンド・input_store・gallery・model_registry・downloader）と横断処理（起動時掃除・ボツ箱期限削除・ckpt 対応表）
    ├── routes/                 # API ルート（機能ごとの APIRouter。依存方向: core/settings → modellib/modelscan → services → routes → server）
    │   ├── system.py           # 状態・バックエンド/プロファイル切替（使わないバックエンドは除く）・/api/view・中断・VRAM 解放・/ws
    │   ├── models.py           # チェックポイント/LoRA/VAE/TE 一覧・モデル詳細・プレビューサムネ
    │   ├── downloads.py        # Civitai（サンプル・ギャラリー・モデル情報）とダウンロードキュー
    │   ├── models_manage.py    # モデル管理タブ（台帳・同期・編集・削除・情報補完・Civitai 更新チェック＆置き換え）
    │   ├── inputs_ad.py        # 入力画像/マスクと After Detailer（検出モデル・マスク下書き・実行前の検出プレビュー）
    │   ├── generate.py         # 生成リクエスト・キュー操作
    │   ├── prompts.py          # 辞書・ワイルドカード・プリセット・展開プレビュー
    │   ├── images.py           # ギャラリー（保存/一時/ボツ箱）と画像・サムネ配信
    │   ├── tags.py             # Danbooru タグ補完（語彙・更新・日本語別名）
    │   ├── llm.py              # LLM 機能（Ollama）の設定・履歴・実行の API。Ollama への依頼や設定の保存は prompt/llm.py
    │   ├── config.py           # 設定画面の読み書き
    │   ├── setup.py            # かんたん設定（ウィザード）と接続の確認
    │   ├── engines.py          # PrismUI で入れるエンジンの導入・起動・停止・ログ・アンインストール（この PC の画面からだけ）
    │   ├── param_presets.py    # パラメータプリセット（モデル・サンプラー・ステップ・CFG・サイズ等。プロファイルごと）
    │   └── ui_state.py         # 画面の状態（入力中プロンプト・生成設定・テーマ等）の保存 → userdata/ui_state.json
    │
    ├── core/                   # 土台（表示言語・共通処理・設定）
    │   ├── i18n.py             # サーバーの文言の翻訳 tr()（static/i18n/<言語>.json を使う。言語は ui_state.json の lang）
    │   ├── util.py             # 共通処理（safe_join/safe_image パス検証・atomic_write_json 安全保存・reveal_in_explorer・serve_thumb）
    │   └── settings.py         # 設定（config.json 読込/正規化/保存）・PROFILE_DEFS・パス定数・プロファイル/フォルダ解決・プリセット保存・ADetailer / SAM のフォルダ推測（土台。routes・services には依存しない）
    │
    ├── gen/                    # 画像生成
    │   ├── jobs.py             # 共通生成キュー（Hub）・画像保存（A1111 parameters 埋め込み）・WS 配信・VRAM 自動管理制御
    │   ├── pipeline.py         # 2段階生成パイプライン（1段目: txt2img/img2img/inpaint/outpaint → 2段目: After Detailer）および X/Y/Z Plot 実行
    │   ├── xyplot.py           # X/Y/Z Plot（軸パース・実行順最適化・パラメータ適用・ラベル付きグリッド画像合成）・全パターン生成の計画
    │   ├── workflow.py         # ComfyUI ワークフロー雛形への値注入・LoRA 鎖状挿入・VAE 差し替え・Clip skip（CLIPSetLastLayer）の挿入
    │   ├── cropstitch.py       # マスク前処理・パディング付きクロップ＆リサイズ・境界フェザリング合成（Inpaint / AD 共通）
    │   ├── outpaint.py         # Outpaint の下ごしらえ（広げる幅の正規化・余白の埋め方・描き直す範囲のマスク）
    │   ├── detector.py         # CPU YOLO / SAM 物体検出エンジン（ADetailer モデル自動探索・キャッシュ）
    │   ├── inputs.py           # I2I / Inpaint / AD 用の入力画像・マスク一時ストア（.cache/inputs/<id>.png）
    │   ├── spectrum.py         # Spectrum（ステップの一部を予測で省く高速化）の設定を両バックエンド向けに変換
    │   ├── savename.py         # 保存する画像のフォルダ名・ファイル名を設定の書き方（[seed] 等の語）から作る
    │   └── gallery.py          # 出力画像（output_dir）・一時画像（temp_dir）・ボツ箱（_trash）の索引と PNG Info 読取
    │
    ├── prompt/                 # プロンプト
    │   ├── promptexpand.py     # プロンプト展開（辞書 $name・親子 $親/子・LoRA シート %name・ワイルドカード __name__・{a|b}・コメント除去）・総当たり（expand_all）
    │   ├── sheetmigrate.py     # LoRA シートの記号を @ から % に変えたときの保存済みデータの書き換え（起動時に 1 回だけ・userdata/migrations.json に印）
    │   ├── llm.py              # LLM 機能（Ollama：タグ→自然文・説明文から作る・プロンプト整理。設定と履歴の保存・Ollama への依頼。API は routes/llm.py）
    │   └── tagdb.py            # Danbooru タグ補完の語彙（同梱版 / Hugging Face から更新・日本語別名）
    │
    ├── modellib/               # モデル（利用者の models/ フォルダとは別）
    │   ├── modelscan.py        # プロファイルのモデルフォルダ走査（scan_items・model_path・必要容量見積もり）
    │   ├── modelinfo.py        # サイドカー（.cm-info.json 等）および safetensors ヘッダの学習タグ情報読取
    │   ├── lorasheet.py        # LoRA キャラシートの下書き（LLM に渡す材料の文・答えを材料と照らす・LLM なしの代わりの道。docs/lora-sheet.md）
    │   ├── modelmgr.py         # モデル管理台帳（ModelRegistry・差分同期・初回ヘッダ判定・参照チェック・削除・Civitai/CivArchive情報補完）
    │   ├── modelupdate.py      # Civitai 更新チェック（model_id 単位キャッシュ・ベースモデル別バージョン比較）と置き換え後処理（メモ引き継ぎ・参照書き換え・旧版削除）
    │   ├── civdl.py            # Civitai ダウンロードキュー（Range 4分割並列・SHA256検証・.cm-info.json/preview 保存）
    │   ├── civitai.py          # Civitai API 呼び出し共通（APIキー付与・エラーの日本語化。CivitaiError）
    │   └── organize.py         # Civitai ベースモデル・タグからの保存先フォルダ推測（RULES・並びはプロファイルごとの dl_template）と、設定画面の見本・台帳からの並び自動推測・内訳集計
    │
    ├── system/                 # PC とアプリの管理
    │   ├── vram.py             # ローカル GPU の物理 VRAM ＆ プロセス別専用 VRAM 計測（NVML / DXGI+PDH）・GPU 名と compute capability・ドライバの版
    │   ├── engines.py          # ComfyUI / Forge Neo を PrismUI フォルダの中に入れ、起動・停止を管理（ジョブオブジェクト・子プロセスの環境変数・導入の進み具合・PrismUI と一緒に起動・この PC からの操作かの確かめ）
    │   ├── selfupdate.py       # アプリ内アップデート（ロック・ダウンロード・照合・.cache/update/new への展開。終了コード 42 で start.bat に入れ替えを頼む）
    │   ├── updatecheck.py      # 新しい版の確認（GitHub のリリースの一覧と比較。1日1回まで。配布 zip の URL・SHA256・リリースノートも覚える）
    │   ├── setupwiz.py         # かんたん設定：StabilityMatrix のデータフォルダからモデルフォルダ・接続先を推測
    │   └── folderpick.py       # OS 標準のフォルダ選択画面（サーバーから別プロセスで起動）
    │
    ├── backends/               # 画像生成バックエンド抽象化層
    │   ├── __init__.py
    │   ├── base.py             # 抽象基底クラス Backend・BackendError・StepInterrupted
    │   ├── comfy.py            # ComfyUI アダプタ（/prompt 投入、/ws 監視、/queue・/history 補完）
    │   ├── forge.py            # Forge Neo アダプタ（/sdapi/v1 順次実行、/progress ポーリング）
    │   └── mapping.py          # サンプラー・スケジューラー・モデル名・LoRA 記法の双方向正規化
    │
    ├── workflows/              # ComfyUI 用 API 形式ワークフロー雛形（ノードタイトル駆動）。利用者の分は直下の workflows/ に置き、同じ名前なら利用者の方を使う（core/settings.py の WORKFLOW_DIRS）
    │   ├── txt2img.json        # SDXL 用
    │   ├── anima.json          # Anima 用
    │   └── krea2.json          # Krea 2 用
    │
    ├── data/                   # 同梱データ（tags_ac.json.gz: タグ補完の同梱版。出典は NOTICE.md）
    ├── scripts/
    │   ├── install-uv.ps1      # .tools\uv が無いとき start.bat から呼び、確認してから engines.json の版を入れる（sha256 を照合）
    │   ├── apply.ps1           # アプリ内アップデートで app/ と直下の配布ファイルを入れ替える（新しい版のものを .cache/update に写して start.bat が動かす）
    │   └── uv-isolated.toml    # start.bat が UV_CONFIG_FILE に渡す空の設定（PC 側の uv の設定を読ませない）
    ├── tests/                  # pytest（mapping・workflow・promptexpand・llm_render・outpaint・savename・spectrum・clip_skip・lorasheet・xyplot_patterns・xyplot_axes 等）
    │
    └── static/                 # フロントエンド（ビルド不要）
        ├── index.html          # 単一ページ HTML（スタジオ / プロンプト管理 / ギャラリー / モデル管理 / ダイアログ群）
        ├── i18n/               # 言語辞書（階層ネスト JSON・ID キー方式。ja.json / en.json）
        ├── css/
        │   ├── base.css            # テーマ変数（dark/light）・リセット・共通部品
        │   ├── topbar.css          # 上部バー・タブ・バックエンド/プロファイル切替・モデル選択
        │   ├── studio.css          # スタジオ 3ペイン構成（左:履歴 / 中央:ステージ / 右:作業台）
        │   ├── params-models.css   # 生成パラメータ・モデル/LoRA カード
        │   ├── i2i-ad.css          # I2I / Inpaint キャンバス・マスクツール・After Detailer UI
        │   ├── xyplot.css          # X/Y/Z Plot 設定パネル・ライブマトリクス表
        │   ├── prompts.css         # プロンプト管理（辞書・ワイルドカード・プリセット）
        │   ├── gallery-dl.css      # ギャラリー・ダウンロードサブビュー
        │   ├── models-mgr.css      # モデル管理タブ（3ペイン一覧・詳細インスペクタ・一括補完・削除）
        │   ├── llm.css             # LLM（スタジオの ✦ LLM ボタン・メニュー・結果欄）
        │   └── dialogs.css         # モーダル（モデル詳細・PNG Info・設定・拡大ライトボックス・確認）
        └── js/
            ├── main.js             # エントリポイント（各モジュールの init 呼び出しと初回データ読込）
            ├── core/
            │   ├── i18n.js         # 表示言語（ja/en）・t()・index.html の固定文言の自動翻訳（最初に読み込む）
            │   ├── state.js        # 共有定数（DEF, FIELDS, A1111変換表）と appState
            │   ├── dom.js          # DOM ヘルパー（$, el, store, toast, postJSON, confirm, 開いている画面を URL の # に書く setViewHash 等）
            │   ├── layout-ui.js    # テーマ・パネル開閉・タブ切替・レイアウト制御
            │   ├── mdlite.js       # 小さな Markdown の表示（リリースノート用。innerHTML を使わずに組み立てる）
            │   ├── richhtml.js     # Civitai 説明文などの外部 HTML を安全に描画するホワイトリスト DOM レンダラ
            │   ├── menus.js        # コンテキストメニュー・ポップオーバー・共通ピッカー
            │   └── folders.js      # エクスプローラーでフォルダを開く（サーバーが決めたフォルダだけ）
            ├── prompt/
            │   ├── highlight.js    # プロンプト構文ハイライト・コメント切替・重み調整（Ctrl+↑↓）
            │   ├── assist.js       # 補完ポップアップ（$辞書 / __ワイルドカード__ / LoRA）・展開プレビュー
            │   ├── presets.js      # プロンプトプリセット管理（presets.json）
            │   ├── prompts-core.js # プロンプト管理のデータ（辞書・ワイルドカード・LoRA シート）の読込・共通状態
            │   ├── syntax-help.js  # プロンプト記法の早見表（ポジティブ見出しの「?」から開く小窓）
            │   ├── tagindex.js     # Danbooru タグ補完（一覧の読み込み・検索・確定時の書き方・日本語補完の設定）
            │   └── llm-assist.js   # LLM 補助（スタジオの ✦ LLM メニュー・右クリック・結果欄）
            ├── studio/
            │   ├── form.js         # 生成フォーム状態・ローカル保存・キャンバスモード UI
            │   ├── models.js       # チェックポイント・LoRA・VAE・TE 一覧・プロファイル別設定記憶
            │   ├── stage.js        # 中央ステージ表示・履歴フィルムストリップ・拡大ライトボックス・比較
            │   ├── queue.js        # WebSocket 接続・生成キュー操作・進捗/プレビュー反映・ステータスバー
            │   ├── i2i-canvas.js   # I2I / Inpaint 入力管理・マスク描画キャンバス・マスクスタイル
            │   ├── gallery-picker.js # スタジオ内ギャラリーピッカー（保存済み／一時保存から検索して対象選択）
            │   ├── outpaint.js     # Outpaint の枠（辺のドラッグ・数値入力・クイックボタンで広げる幅を決める）
            │   ├── hires.js        # Hires.fix（折りたたみパネル）＆ 単体アップスケール（Upscale モード）管理
            │   ├── adetailer.js    # After Detailer ユニット設定
            │   ├── ad-preview.js   # After Detailer の検出プレビュー（中央の画像に検出枠・マスク・描き直す範囲を重ねる）
            │   ├── xyplot.js       # X/Y/Z Plot 設定UI・枚数見積もり・中央ステージライブマトリクス表
            │   ├── detail.js       # モデル詳細モーダル（概要・リッチHTML説明文・トリガー帯・Civitaiサンプル・LoRAシート・学習情報）
            │   ├── lorasheet.js    # LoRA シートの編集画面（モデル詳細の「LoRA シート」タブと views/sheets.js が使う。パーツ編集・%名前シートの保存・LLM の下書きが使えるときはサンプル選択）
            │   ├── png-info.js     # D&D / 貼付による PNG Info 解析（A1111 / ComfyUI / NovelAI 対応）
            │   ├── param-presets.js # パラメータプリセット（プロファイルごと。保存した項目だけを適用時に切り替える）
            │   ├── spectrum.js     # Spectrum 高速化の設定 UI（プロファイルごと。範囲は gen/spectrum.py と揃える）
            │   └── compare-zoom.js # 元画像と生成後の比較で同じ場所をズーム（img2img / ADetailer / Upscale）
            └── views/
                ├── prompts.js      # プロンプト管理ビュー（辞書・ワイルドカード編集・参照ジャンプ・循環チェック）。画面の切り替え setMode と読み込み直し後の復元もここ
                ├── gallery.js      # ギャラリービュー（検索/絞り込み・キーボード操作・ボツ箱・一時画像昇格）
                ├── models-mgr.js   # モデル管理ビュー（一覧・フィルタ・容量集計・削除・Civitai/CivArchive情報補完・DLサブビュー統合）
                ├── model-update.js # Civitai モデル更新チェックボックス＆置き換え確認ダイアログ（モデル詳細・モデル管理共通）
                ├── downloads.js    # Civitai ダウンロードサブビュー（URL解析・保存先推測・進捗管理）
                ├── settings.js     # 設定モーダル（基本・画像の保存・モデル/フォルダ・タグ補完・各バックエンド・VRAM/自動起動）
                ├── profile-cards.js # 設定のプロファイルごとの欄（フォルダ・タグの書き方・ワークフロー）をサーバーの定義 profile_defs から組み立てる。フォルダの項目名は setup.js も使う
                ├── gallery-compare.js # ギャラリーで選んだ画像を並べて比較（同期ズーム・設定やタグの違いを表示）
                ├── llm.js          # LLM タブ（機能ごとのプリセット編集・試し実行・履歴。config.json の llm_advanced がオンのときだけ出す）
                ├── sheets.js       # LoRA シート管理タブ（保存済み一覧・検索・プロファイル切替・LoRA から新規作成）
                ├── setup.js        # かんたん設定（ウィザード）画面（場所 → 見つかった内容 → 接続の確認。「PrismUI で入れる」へも進める）
                ├── engines.js      # エンジンの導入（選ぶ・確かめる・進み具合）と設定モーダル内のエンジン管理（起動・停止・接続先の表示・引数・ログ・アンインストール）
                ├── keys.js         # ショートカット一覧（? キー）とマスク編集画面の操作ヒント
                └── update.js       # 新しい版・更新したことの知らせ（ステータスバー）・アプリ内アップデート・リリースノートの表示
```

### プロファイル（モデルの系統）を足すとき

画面・フォルダ・保存先・系統の判定は `core/settings.py` の `PROFILE_DEFS` から組み立てる。`pid == "anima"` のようにモデル名で分岐せず、性質の項目（`model_kind`・`needs_components`・`prompt_style` など）を足して見る。

必ず要るもの:

1. `PROFILE_DEFS` に 1 件足す（項目の意味は定義のコメント。すべてのプロファイルが同じ項目を持つ）
2. `workflows/<comfy_workflow>.json` を足す（ノードは `_meta.title` で探す。`AGENTS.md` 4 章）

系統によって要るもの:

- Forge Neo に参考画像の切り替えがある系統: `backends/forge.py` の `REFERENCE_OPTION`（バックエンド固有なので定義には入れない）。ここに書くと、ふつうの img2img では毎回オフを送る。描き足しの参考画像方式に使えるものだけ `REFERENCE_PRESETS` にも書く
- Forge Neo で shift が要る系統: 定義の `forge_shift`（送らないと API の初期値 3.5 になる）
- 新しいプロンプトの書き方: `prompt/llm.py` の `FORMAT_RULE`
- Civitai の追加画面のベースモデルの絞り込み: `static/index.html` の `cvBase`（プロファイルにない系統も並ぶ、選んだ一覧なので手で足す）
- safetensors のヘッダの判定（`modellib/modelmgr.py` の `infer_base_from_safetensors`）は、Flux・QwenImage などの構造を先に見る。似た構造の系統なら順番も確かめる
- モデル本体の新しい種類（`MODEL_KINDS`）: `system/engines.py` の `MODEL_SUBDIRS`（作るフォルダ）と `forge_model_args`（Forge Neo に渡す引数）も足す
- `config.example.json` の `profiles` にも同じ初期値で 1 件足す（なくても、読み込むときに `_normalize_cfg` が定義の初期値で補う）

系統を書いていない古いデータ（シートなど）は `DEFAULT_PROFILE`（`sdxl`）として扱う。`tests/test_profile_defs.py` が、架空の系統を足して各所に反映されるかを確かめる。

### Git 管理外のローカルファイル（`.gitignore` 対象）

どれも PrismUI フォルダの直下（`app/` の外。コードでは `paths.ROOT`）に置く。`app/` は更新で入れ替えるので、利用者のものは入れない。

- `.venv/`: uv の環境（`start.bat` が `UV_PROJECT_ENVIRONMENT` で直下を指す）
- `userdata/`: ユーザー個人データ・設定一式（無ければ起動時に自動作成・バックアップ対象）
  - `config.json`: 環境依存パス・URL・APIキー・プロファイル選択
  - `models_registry.json`: モデル管理台帳（ベースモデル確定値・手動分類・メモ・計算済みSHA256・付随ファイル情報）
  - `presets.json`, `prompt_dict.json`, `lora_sheets.json`, `gallery_marks.json`: プロンプト資産・LoRA シート・ギャラリー個人データ
  - `ui_state.json`: 画面の状態（入力中のプロンプト・プロファイル別の生成設定/モデル・ADetailer・テーマ等。`static/js/core/dom.js` の `SYNC_KEYS`）
  - `migrations.json`: 起動時に 1 回だけ行うデータの書き換えの印（`prompt/sheetmigrate.py`）。`backup/`: その書き換えの前のファイル（`backup/sheet-pct-<日時>/`）
- `.cache/`: 再生成可能な一時キャッシュ（`thumbs/`, `thumbs_temp/`, `gallery.json`, `downloads.json`, `inputs/`, ultralytics / SAM キャッシュ, `engines/install.json`: エンジン導入の進み具合, `obsolete/<版>/`: 版から消えたファイルの退避。直近 3 回分）
- `workflows/`: 利用者が足した ComfyUI のワークフロー雛形（同梱の `app/workflows/` と合わせて使う）
- `logs/`: ログ（`prismui-*.log`・`comfy-*.log`・`forge-*.log`・`install-*.log`。起動ごとに新しいファイル、種類ごとに直近 5 回分）
- `.tools/`: PrismUI 専用の道具（uv・MinGit・uv が入れる Python・uv のキャッシュ）
- `engines/`: PrismUI で入れたエンジン（`ComfyUI/`・`Forge-Neo/` に本体と venv、`cache/` に HF_HOME・pip・一時ファイルなど）。`<エンジン>/.prismui-installed.json` が導入完了の印
- `models/`: PrismUI で入れたエンジンと共有するモデル置き場（フォルダ分けは StabilityMatrix と同じ。設定には `models\...` の相対パスで保存し、PrismUI フォルダを動かしても付いてくる）
