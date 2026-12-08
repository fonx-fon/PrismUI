# エンジン導入（ComfyUI / Forge Neo を PrismUI から入れる）設計

> いつ読むか: ブランチ `feature/engine-install` とその派生で、エンジン導入・起動管理を実装・レビューするとき。
> 2026-12-09 に人と Claude Code で方針を決めた。完了・`dev` マージ後は要点を `docs/architecture.md` と `AGENTS.md` に移し、このファイルはアーカイブまたは削除する。

---

## 1. 目的と範囲

- **目的**: 何も入っていない PC で、PrismUI だけで「入れる → 起動する → つながる」まで終わること。初心者が StabilityMatrix などを別に覚えなくてよい状態にする。
- **対象**: Windows ＋ NVIDIA GPU。AMD / Intel は当面「未対応。手動で入れる方法を案内する」。
- **既存の使い方は変えない**: StabilityMatrix から読み込む（今のかんたん設定）・URL を指定する、はそのまま残す。かんたん設定の入口を 3 つにする。
  1. StabilityMatrix から読み込む（既存）
  2. すでに動いている URL を指定する
  3. **PrismUI で入れる（本機能）**

## 2. 決まったこと

| 項目 | 決定 |
|---|---|
| 取得方法 | git で取得する。git は MinGit を `.tools/git` に入れて使う（PC 全体は変えない） |
| 版 | 動作を確認した版で固定する（`engines.json`）。PrismUI のリリースで上げる |
| 入れるもの | ComfyUI / Forge Neo を**選べる**（片方だけでもよい。既定は両方にチェック） |
| 起動管理 | P1 から PrismUI が起動・停止を持つ |
| 置き場所 | **PrismUI フォルダを消したら跡が残らない**。エンジン・モデル・道具・キャッシュをすべて PrismUI フォルダの中に置く |
| uv | PC の uv は使わず、常に `.tools/uv` を使う（エンジンも PrismUI 本体も。4 章） |
| モデル置き場 | PrismUI 管理の `models/`。フォルダ分けは StabilityMatrix と同じ |
| PrismUI 終了時 | エンジンも必ず止める（ゾンビを残さない。利用者には「PrismUI という 1 つのアプリ」に見せる） |

## 3. フォルダ構成

```
PrismUI/                        ← 配布 zip を展開したフォルダ（= app/）
├── .tools/                     ← 既存。Git 管理外・zip に入らない
│   ├── uv/                     ← uv 本体
│   ├── git/                    ← MinGit（新規）
│   ├── python/                 ← uv が入れる Python（PrismUI 用 3.12・エンジン用 3.13 が並ぶ）
│   └── cache/                  ← uv のキャッシュ（エンジン 2 つで共有。torch を 1 回だけ落とす）
├── engines/                    ← 新規。Git 管理外・zip に入らない
│   ├── ComfyUI/                ← 本体 ＋ .venv
│   ├── Forge-Neo/              ← 本体 ＋ venv
│   └── cache/                  ← HF_HOME・TORCH_HOME・PIP_CACHE_DIR など
└── models/                     ← 新規。Git 管理外・zip に入らない
    ├── StableDiffusion/  Lora/  VAE/  TextEncoders/  DiffusionModels/  ...
```

- README の更新手順は「zip を上書き展開」。zip に入っていないフォルダは消えないので、`engines/`・`models/` は更新で消えない。
- `.gitignore` に `engines/`・`models/` を足す。
- `models/` の分け方は StabilityMatrix と同じにする。`settings.py` のフォルダ推測・`organize.py` の振り分け・`setupwiz.suggest_folders()` をそのまま使える。

## 4. uv を `.tools/uv` に統一する（P1 の最初の作業・別ブランチ）

エンジン導入とは独立した小さな変更なので、別ブランチで先に出す。

- `start.bat` は PC の uv（PATH・`%USERPROFILE%\.local\bin`）を探さず、常に `.tools\uv` を使う。無ければ `install-uv.ps1` で入れる。
- `install-uv.ps1` の文言は「見つかりませんでした」前提をやめ、「PrismUI 用の uv をフォルダ内に入れます」にする。
- **既存の `.venv` を自動で作り直さない**。PC の uv で作られた `.venv` も、指している Python が残っていればそのまま動く。開発中はコマンドラインで PC の uv を使う（`uv --directory app run ...`）ので、自動で作り直すと `start.bat` と交互に作り直しを繰り返してしまう。
- 過去に PC 側（`%LOCALAPPDATA%\uv`）へ置かれたキャッシュ・Python は PrismUI からは消さない（利用者自身の uv のもの）。README に片付け方を書く。
- サーバー側も、エンジン導入の前に `.tools/uv` が無ければ取ってくる（公式リリースの zip ＋ `.sha256` で照合）。uv の版は下限だけ決める（結果を左右するのは `engines.json` で固定する Python・torch・本体の版）。

## 5. 版の固定（`engines.json`）

リポジトリに置き、PrismUI のリリースで「動作を確認した版」に上げる。形の例:

```json
{
  "uv_min": "0.9.0",
  "git": { "version": "2.x.y", "url": "...MinGit-2.x.y-64-bit.zip", "sha256": "..." },
  "comfy": {
    "repo": "https://github.com/Comfy-Org/ComfyUI",
    "ref": "v0.x.y",
    "python": "3.13",
    "torch": { "packages": ["torch==2.14.0", "torchvision", "torchaudio"], "index": "https://download.pytorch.org/whl/cu130" }
  },
  "forge": {
    "repo": "https://github.com/Haoming02/sd-webui-forge-classic",
    "ref": "<neo ブランチのコミット>",
    "python": "3.13"
  }
}
```

- ComfyUI の torch は Forge Neo が固定している版（README 時点で `torch==2.14.0+cu130`）に合わせる。キャッシュを共有しているので、ダウンロードは 1 回で済み、uv のハードリンクでディスクも二重に使わない。
- ComfyUI の `requirements.txt` は版の固定がゆるく、本体を固定しても依存が新しくなって壊れることがある。最初は torch と本体だけを固定し、壊れたら依存も固定する（`uv pip compile` で作った制約ファイルを `engines.json` と一緒に置く）。
- 入っている版が `engines.json` と違うときは「更新できます」と知らせ、利用者がボタンを押したら更新する（P2）。

## 6. 入れる手順

### 共通の前処理
1. PrismUI の画面を `127.0.0.1` / `localhost` から開いているか（`routes/system.py` の `_is_local` と同じ判定）。管理者権限は要らない（すべて PrismUI フォルダの中で済むため）。
2. GPU の判定: `vram.py` と同じ NVML で GPU 名・compute capability・ドライバの版を見る。NVIDIA でなければ未対応として手動の案内を出す。
3. 空き容量（1 つあたり 10〜15GB 程度）・パスの長さ・パスに全角文字や空白がないかを確かめる。
4. 確認ダイアログ（`askConfirm`）: 入れる場所・おおよその容量と時間・ダウンロード元を出す。
5. `.tools/git`・`.tools/uv` が無ければ入れる（`git config core.longpaths true`）。

### ComfyUI
1. `git clone` → `engines.json` の `ref` を checkout。
2. `uv venv --python 3.13` で `engines/ComfyUI/.venv` を作る。
3. torch（`engines.json` の版と取得元）→ `requirements.txt` の順に `uv pip install`。
4. `extra_model_paths.yaml` を書き出して `models/` を見させる（7 章）。
5. 試しに起動し、`/system_stats` が返れば完了。止める。

### Forge Neo
1. `git clone --branch neo` → `engines.json` の `ref` を checkout。
2. 公式の推奨どおり `uv venv venv --python 3.13 --seed`。
3. `webui-user.bat` の `COMMANDLINE_ARGS` を PrismUI が書く: `--uv --api --port <番号>` ＋ モデルフォルダの指定（7 章）。`--uv-symlink` は使わない（キャッシュを消すと venv が壊れる。ハードリンクなら壊れない）。
4. **初回起動で Forge 自身が依存を入れる**ので、そのまま起動してログを流し、API（`/sdapi/v1/options`）が返れば完了。止める。

### 共通の後処理
- `userdata/config.json` に接続先 URL・管理しているエンジンの情報を書く（8 章）。
- 入れたエンジンをバックエンドの切り替えに出す。入れていない方は、外部の URL も設定されていなければ出さない（判定の細部は実装時に決める）。

## 7. モデルの共有

- **ComfyUI**: `extra_model_paths.yaml` で `models/` の各フォルダを `checkpoints` / `loras` / `vae` / `text_encoders` / `diffusion_models` などに割り当てる。
- **Forge Neo**: README の `--model-ref` は A1111 式のフォルダ名（`Stable-diffusion` など）を前提にしていて合わない。フォルダごとの起動引数（`--ckpt-dir` / `--lora-dir` / `--vae-dir` / テキストエンコーダー用）で渡す。**使えるかは未確認**（11 章）。使えなければ `--forge-ref-comfy-yaml` で ComfyUI と同じ yaml を読ませる案を試す。
- 新規に入れた人のプロファイル（`sdxl` / `anima`）のフォルダは `models/` の下に自動で設定する。

## 8. 設定（`config.json`）

AGENTS.md の決まりどおり `config.example.json` と `settings.py` の `_normalize_cfg()` の両方に足す。形の例:

```json
"engines": {
  "comfy": { "managed": false, "port": 8188, "ref": "", "args": "" },
  "forge": { "managed": false, "port": 7860, "ref": "", "args": "" }
}
```

- `managed` は「PrismUI が入れて起動を管理している」。false の間は今までどおり（外部で起動したものに URL でつなぐ）。
- 場所は `engines/<名前>` に固定し、設定には書かない（PrismUI フォルダの外に置かせない）。
- `args` は利用者が足したい起動引数（`--sage` など）。PrismUI が必ず付ける引数（`--api`・`--port`・`--preview-method auto` など）は別に持ち、利用者が消せないようにする。
- ポートが使われていたら（例: ComfyUI Desktop が 8188 を使っている）空いている番号を選んで保存する。

## 9. 起動の管理

- エンジンは PrismUI のサーバーの子プロセスとして起動する。
  - ComfyUI: `.venv` の python で `main.py --port <番号> --preview-method auto ...`
  - Forge Neo: `webui-user.bat`（中で cmd → python と子プロセスが増える）
- **ジョブオブジェクトにひも付ける**（`ctypes` で `CreateJobObject` ＋ `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）。PrismUI が普通に終わったときも、`start.bat` の窓を × で閉じたときも、落ちたときも、エンジン（孫プロセスまで）が必ず止まる。
- 止めた後はポートが空いたことを確かめる。
- 状態（停止中／起動中／準備完了／異常終了）とログの末尾を `/ws` で画面に流す。ログは `.cache/engines/<名前>.log` にも残す（直近の分だけ）。
- 子プロセスには次の環境変数を渡し、PrismUI フォルダの外に書かせない（**全部で足りるかは実機で確かめる**。11 章）:
  - `UV_CACHE_DIR`・`UV_PYTHON_INSTALL_DIR`・`UV_PYTHON_BIN_DIR`・`UV_TOOL_DIR`
  - `PIP_CACHE_DIR`・`HF_HOME`・`TORCH_HOME`・`XDG_CACHE_HOME`
  - `PATH` の先頭に `.tools/git/cmd`
- P1 は画面のボタンで起動・停止するだけ。PrismUI と一緒に起動する、VRAM 自動管理で解放の代わりに止める、は P2。

## 10. 画面・API・ファイル（仮）

- **入口**: かんたん設定（`views/setup.js`）の最初の画面に「PrismUI で入れる」を足す。入れたあとは今の「接続の確認」に進む。
- **管理画面**: 設定モーダルに「エンジン」の欄（状態・起動／停止・ログ・更新・アンインストール）。
- **API**: `routes/engines.py` に `/api/engines/*`（状態・入れる・起動・停止・ログ・アンインストール）。入れる・起動する・消す操作は `127.0.0.1` からだけ許す。
- **処理本体**: `engines.py`（`engines.json` の読み込み・入れる作業・プロセス管理・ジョブオブジェクト）。入れる作業はバックグラウンドで進め、進み具合を `.cache/engines/state.json` に書く。ページを開き直しても続きが見え、途中で失敗したら再開できる。
- **消す操作**: エンジンのアンインストール（`engines/<名前>` を消す）と、途中まで入ったフォルダの削除は `askConfirm` を挟む。`models/` はエンジンのアンインストールでは消さない。「PrismUI フォルダを消すとモデルも消える」ことはアンインストールの確認と README に書く。
- **文言**: すべて `static/i18n/<言語>.json`（`t()` / `tr()`）。
- **ダウンロード元**: 公式だけ（GitHub・download.pytorch.org・PyPI）。

## 11. 実機で確かめること（P1 の最初）

- [ ] Forge Neo でフォルダごとの起動引数（`--ckpt-dir` など）が使えるか。テキストエンコーダーのフォルダを指定する引数があるか
- [ ] Forge Neo が起動時に git で別のリポジトリを取りに行くか（行くなら、その分も版を固定する必要がある）
- [ ] 9 章の環境変数で、PrismUI フォルダの外への書き込みが本当にゼロになるか（`%LOCALAPPDATA%`・`%USERPROFILE%\.cache`・`%TEMP%` の残りを見る）
- [ ] GTX 10 シリーズ以前（CUDA 13 非対応）の扱い。ComfyUI は cu126 で入るが、Forge Neo は古い torch を手で入れる必要がある。P1 では「RTX 20 シリーズ以降のみ対応」とするか決める
- [ ] Forge Neo を `webui-user.bat` 経由で起動したとき、ジョブオブジェクトで孫プロセスまで止まるか

## 12. 段階

- **P1**
  1. uv を `.tools/uv` に統一（4 章・別ブランチ）
  2. 11 章の確認
  3. GPU 判定・ComfyUI / Forge Neo を選んで入れる・モデル共有・起動と停止（ジョブオブジェクト）・かんたん設定への組み込み・アンインストール
- **P2**: PrismUI と一緒に起動、VRAM 自動管理との連携、更新（`engines.json` の版へ上げる）
- **P3**: AMD / Intel、ComfyUI-Manager などの追加機能

## 13. 未決（次回以降）

- **最初のモデル**: 新しく入れた人はモデルが 1 つもなく生成できない。やるかどうかも含めて次回以降に検討する。
