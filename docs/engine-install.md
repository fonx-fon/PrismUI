# エンジン導入（ComfyUI / Forge Neo を PrismUI から入れる）設計

> いつ読むか: エンジン導入・起動管理（設計は `feature/engine-install` で作成）を実装・レビューするとき。
> 2026-12-09 に人と Claude Code で方針を決め、Antigravity のレビュー（`.review/2026-12-09_feature-engine-install/`）を反映した。完了・`dev` マージ後は要点を `docs/architecture.md` と `AGENTS.md` に移し、このファイルはアーカイブまたは削除する。

---

## 1. 目的と範囲

- **目的**: 何も入っていない PC で、PrismUI だけで「入れる → 起動する → つながる」まで終わること。初心者が StabilityMatrix などを別に覚えなくてよい状態にする。
- **対象**: Windows ＋ NVIDIA GPU（compute capability 7.5 以上・ドライバ 580 以上。6 章）。AMD / Intel と古い GPU は当面「未対応。手動で入れる方法を案内する」。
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
| 生成画像 | 既定の保存先は今のまま PrismUI フォルダの外（隣の `outputs`）。画像は利用者の作品なので「跡を残さない」の対象にしない。かんたん設定で変えられる（10 章） |
| uv | PC の uv は使わず、常に `.tools/uv` を使う（エンジンも PrismUI 本体も。4 章） |
| モデル置き場 | PrismUI 管理の `models/`。フォルダ分けは StabilityMatrix と同じ |
| PrismUI 終了時 | エンジンも必ず止める（ゾンビを残さない。利用者には「PrismUI という 1 つのアプリ」に見せる） |
| 使わないバックエンド | URL とは別の「使う／使わない」の設定で持つ。URL は消さない（8 章） |
| 全角・空白のパス | 導入を止め、`C:\PrismUI` のような場所へ移す手順を案内する（6 章） |

## 3. フォルダ構成

```
PrismUI/                        ← 配布 zip を展開したフォルダ（開発中は repo/。本体は app/ に入る。docs/self-update.md）
├── .tools/                     ← 既存。Git 管理外・zip に入らない
│   ├── uv/                     ← uv 本体
│   ├── git/                    ← MinGit（新規）＋ PrismUI 専用の gitconfig
│   ├── python/                 ← uv が入れる Python（PrismUI 用 3.12・エンジン用 3.13 が並ぶ）
│   └── cache/                  ← uv のキャッシュ（エンジン 2 つで共有。torch を 1 回だけ落とす）
├── engines/                    ← 新規。Git 管理外・zip に入らない
│   ├── ComfyUI/                ← 本体 ＋ .venv
│   ├── Forge-Neo/              ← 本体 ＋ venv
│   └── cache/                  ← HF_HOME・TORCH_HOME・tmp など（9 章）
└── models/                     ← 新規。Git 管理外・zip に入らない
    ├── StableDiffusion/  Lora/  VAE/  DiffusionModels/  TextEncoders/  ESRGAN/  Ultralytics/  Sams/  ...
```

- README の更新手順は「zip を上書き展開」。zip に入っていないフォルダは消えないので、`engines/`・`models/` は更新で消えない。
- `.gitignore` に `engines/`・`models/` を足す。
- `models/` の分け方は StabilityMatrix と同じにする（正確な一覧は実装時に StabilityMatrix に合わせる）。`core/settings.py` のフォルダ推測・`modellib/organize.py` の振り分けをそのまま使える。
- 導入時に `models/` の下のフォルダを全部先に作る。`setupwiz.suggest_folders()` は実在するフォルダを探すので、空の `models/` だけでは何も見つからない。
- **PrismUI フォルダを動かしたとき**: venv は Python の場所を絶対パスで持つので、エンジンは動かなくなる（11 章で確認）。動かしたことを見つけたら（`engines/` に記録した場所と今の場所が違う）「修復」を案内する。モデルのフォルダは 7 章のとおり場所に付いてくるようにする。
  - 修復は `uv venv <venv> --python 3.13 --allow-existing`（Forge Neo は `--seed` も付ける）。入っている部品は入れ直さずに済む（2026-12-09 に確認。数秒）。`pyvenv.cfg` の `home` を書き換えるだけでは直らない。
  - 修復しても `venv\Scripts` の中の `pip.exe` などの実行ファイルは元の場所を指したままになる。PrismUI とエンジンは `python.exe` と `python -m pip` だけを使うので困らない。

## 4. uv を `.tools/uv` に統一する（P1 の最初の作業・別ブランチ）

エンジン導入とは独立した小さな変更なので、別ブランチで先に出す。

- `start.bat` は PC の uv（PATH・`%USERPROFILE%\.local\bin`）を探さず、常に `.tools\uv` を使う。無ければ `install-uv.ps1` で入れる。
- `start.bat` でも 9 章の uv 用の環境変数（`UV_PYTHON_PREFERENCE=only-managed`・`UV_CONFIG_FILE`・`UV_TOOL_BIN_DIR`・`UV_CREDENTIALS_DIR` など）を設定し、PC の Python や `%APPDATA%\uv\uv.toml` に左右されないようにする。
  - PC 側の uv の設定は、空の設定ファイル（`scripts/uv-isolated.toml`）を `UV_CONFIG_FILE` に渡して読ませない。`UV_NO_CONFIG=1` は `.python-version` まで無視する（3.12 の指定が効かず、最新の Python で環境が作られる）ので使わない（2026-12-09 に uv 0.13.13 で確認）。
  - `UV_CONFIG_FILE` を渡すと、`pyproject.toml` の `[tool.uv]` の一般設定（`index-url`・`required-version` など）も読まれなくなる。`[tool.uv.sources]`・`[[tool.uv.index]]`・`.python-version` は読まれる。一般設定が要るときは `scripts/uv-isolated.toml` に書く。
  - PC の環境変数の `UV_*`（`UV_NO_CONFIG`・`UV_PROJECT_ENVIRONMENT`・`UV_PYTHON`・`UV_INDEX_URL`・`UV_OFFLINE` など）は隔離や初回の準備を壊すので、`start.bat` で消してから設定する。プロキシの下で要りそうなネットの設定（`UV_NATIVE_TLS`・`UV_HTTP_TIMEOUT`・`UV_HTTP_RETRIES`・`UV_CONCURRENT_*` など）だけ残す。`VIRTUAL_ENV`・`PYTHONHOME`・`PYTHONPATH` も消す。
- `install-uv.ps1` の文言は「見つかりませんでした」前提をやめ、「PrismUI 用の uv をフォルダ内に入れます」にする。今まで PC の uv で起動していた人は、更新後に初めてこの確認が出るので、なぜ出るのかを文言で説明する。
- uv の版・URL・sha256 は `engines.json` に CPU の種類ごと（`x86_64`・`aarch64`・`i686`。今の `install-uv.ps1` と同じ 3 つ）に固定し、`install-uv.ps1` とサーバーの両方がそれを使う（`latest` と `.sha256` を別々に取ると、新しい版が出た瞬間に食い違うため）。`install-uv.ps1` にも sha256 の照合を足す。
- **今の利用者の `.venv` は、初回に uv が 1 回だけ作り直す**。PC の uv で作られた `.venv` は PC 側の Python（`%APPDATA%\uv\python`）を指していて、`UV_PYTHON_PREFERENCE=only-managed` の下では使えないため、uv が `.tools` の Python で作り直す。PrismUI からは作り直しの処理を書かない（uv に任せる）。
  - 開発中にコマンドラインで PC の uv を使っても（`uv --directory app run ...`）、PC の uv は `.tools` の Python の `.venv` をそのまま使うので、`start.bat` と交互に作り直しを繰り返すことはない（2026-12-09 に確認）。
- 過去に PC 側へ置かれたもの（キャッシュ `%LOCALAPPDATA%\uv\cache`・Python `%APPDATA%\uv\python`）は PrismUI からは消さない（利用者自身の uv のもの）。README に、PrismUI では使わなくなること・ほかで uv を使っていなければ消してよいことを書く（`.venv` は初回に作り直されるので、消しても動かなくならない）。
- `.github/scripts/smoke-test.ps1` に「PC に uv がある環境でも `.tools\uv` が使われる」確認を足す。

## 5. 版の固定（`engines.json`）

リポジトリに置き、PrismUI のリリースで「動作を確認した版」に上げる。形の例:

```json
{
  "uv":  { "version": "0.x.y", "files": {
    "x86_64":  { "url": "...uv-x86_64-pc-windows-msvc.zip",  "sha256": "..." },
    "aarch64": { "url": "...uv-aarch64-pc-windows-msvc.zip", "sha256": "..." },
    "i686":    { "url": "...uv-i686-pc-windows-msvc.zip",    "sha256": "..." } } },
  "git": { "version": "2.x.y", "url": "...MinGit-2.x.y-64-bit.zip", "sha256": "..." },
  "torch": {
    "packages": ["torch==2.14.0+cu130", "torchvision==0.29.0+cu130"],
    "index": "https://download.pytorch.org/whl/cu130"
  },
  "comfy": { "repo": "https://github.com/Comfy-Org/ComfyUI", "ref": "v0.x.y", "python": "3.13" },
  "forge": { "repo": "https://github.com/Haoming02/sd-webui-forge-classic", "ref": "<neo ブランチのコミット>", "python": "3.13",
             "pre_requirements": ["packaging==26.3", "gradio==4.40.0", "gradio_rangeslider==0.0.8"] }
}
```

- `forge.pre_requirements` は 6 章の Forge Neo の手順 3-2 で入れるもの。`launch_utils.py` の `prepare_environment()` が `requirements.txt` の前に入れる版を、`ref` を上げるたびに取り直す。

- torch は 2 つのエンジンで**同じ版**を使う。Forge Neo の `launch_utils.py` が固定している `torch==2.14.0+cu130`・`torchvision==0.29.0+cu130` に合わせる（2026-12-09 時点）。torchaudio はどちらも使わないので入れない。キャッシュを共有しているのでダウンロードは 1 回で済み、uv のハードリンクでディスクも二重に使わない。
- ComfyUI の `requirements.txt` は版の固定がゆるい（`torch`・`torchvision` も版なし）。torch の版は制約ファイル（`-c`）で固定し、依存も壊れたら同じ制約ファイルで固定する（`uv pip compile` で作り、`engines.json` と一緒に置く）。
- 入っている版が `engines.json` と違うときは「更新できます」と知らせ、利用者がボタンを押したら更新する（P2）。

## 6. 入れる手順

### 共通の前処理
1. PrismUI の画面をこの PC から開いているか（`routes/system.py` の `_is_local` と同じ判定: `127.0.0.1` / `::1` / `localhost`）。管理者権限は要らない（すべて PrismUI フォルダの中で済むため）。
2. GPU の判定: NVML で GPU 名・compute capability・ドライバの版を見る。`system/vram.py` に `gpu_info()` を足し、NVML の初期化は既存のモニタと共有する（別に `nvmlInit` / `nvmlShutdown` を呼ばない）。
   - 製品名ではなく **compute capability 7.5 以上**（CUDA 13 の下限。GTX 16 シリーズも入る）と**ドライバ 580 以上**（CUDA 13 の要件）で判定する。
   - ドライバが古ければ更新を案内する。NVIDIA でない・7.5 未満なら未対応として手動の案内を出す。
3. 空き容量（1 つあたり 10〜15GB 程度）・パスの長さを確かめる。
4. **パスに全角文字や空白があれば導入を止める**。`C:\Users\<日本語名>\Desktop\PrismUI` のような場所に展開する初心者が多いので、`C:\PrismUI` のような場所へフォルダごと移す手順を案内する。
5. 確認ダイアログ（`askConfirm`）: 入れる場所・おおよその容量と時間・ダウンロード元を出す。
6. `.tools/git`・`.tools/uv` が無ければ入れる（`engines.json` の sha256 で照合）。

### ComfyUI
1. `git clone -c core.longpaths=true` → `engines.json` の `ref` を checkout（設定はリポジトリ単位。PC の `.gitconfig` は書き換えない）。
2. `uv venv --python 3.13` で `engines/ComfyUI/.venv` を作る。
3. torch と `requirements.txt` を **1 回の `uv pip install`** で入れる（torch の取得元を `--extra-index-url` で足し、`--index-strategy unsafe-best-match`、torch の版は制約ファイルで固定）。PyPI の CPU 版に置き換わらないようにするため。（2026-12-09 に v0.47.0 で 1 回で入ることを確認。キャッシュなしで約 1 分）
4. `torch.cuda.is_available()` が真で、torch の版が `engines.json` と同じことを確かめる。
5. `extra_model_paths.yaml` を書き出して `models/` を見させる（7 章）。
6. 試しに起動し、`/system_stats` が返れば完了。

### Forge Neo
1. `git clone -c core.longpaths=true --branch neo` → `engines.json` の `ref` を checkout。
2. 公式の推奨どおり `uv venv venv --python 3.13 --seed`。
3. **依存は PrismUI が uv で先に入れる**。`launch_utils.prepare_environment()` が入れるものを、同じ順に**別々の `uv pip install`** で入れる（11 章で確認）。
   1. torch（5 章。`--extra-index-url` と `--index-strategy unsafe-best-match`）
   2. `engines.json` の `forge.pre_requirements`（`packaging`・`gradio`・`gradio_rangeslider`。5 章）
   3. `-r requirements.txt`。末尾に版なしの `torch` があるので、ComfyUI と同じく `--extra-index-url`・`--index-strategy unsafe-best-match` と制約ファイル（`-c`）で torch・torchvision を 1 の版に固定する（PyPI の CPU 版や、cu130 に出た新しい版に置き換わらないように。版がずれるとハードリンクの共有も外れる）
   - 1 回にまとめると解けない。`gradio==4.40.0` は `pillow<11`、`requirements.txt` は `pillow==13.0.0` を求めていて、上流も pip を別々に呼んで食い違ったまま動かしている。版を上げるときは、この順と版を `launch_utils.py` から取り直す。
   - 起動引数の `--uv` を付けると、Forge Neo は `subprocess.run` を差し替えて `python -m pip` を PATH の `uv pip` に置き換える（`modules_forge/uv_hook.py`。`webui.bat` の仕組みではなく `launch.py` の引数）。PATH の先頭に `.tools/uv` があるので、`.tools/cache` を共有する。
   - ただし内蔵拡張の `install.py`（ControlNet の前処理用の `mediapipe`・`insightface`・`onnxruntime` など）は別のプロセスで動くので `--uv` が効かず、初回の起動で pip で入る（約 50 秒。pip のキャッシュは `PIP_CACHE_DIR` で `engines/cache/pip` に入る）。2 回目からの環境準備は約 5 秒。
   - `--skip-prepare-environment` は付けない。付けても縮むのは約 5 秒で、あとから入れた拡張の `install.py` が動かなくなる。
   - ComfyUI の手順 4 と同じく、入れたあとに `torch.cuda.is_available()` が真で torch の版が `engines.json` と同じことを確かめる。初回の起動（内蔵拡張の `install.py` が動いたあと）にももう一度確かめる。
4. **`webui-user.bat` は使わない**。`venv\Scripts\python.exe launch.py <引数>` を引数の並び（シェルなし）で直接起動する（9 章）。
   - 上流の `webui.bat` は終了時・失敗時に `pause` するので、子プロセスとして使うと止まったままになるか、終了コードが分からなくなる。
   - `webui-user.bat` の書き換えもしないので、利用者の引数が cmd の記号（`&` `|` `^` `%` `"`）で壊れることも、設定が二重になることもない。
5. 試しに起動し、API（`/sdapi/v1/options`）が返れば完了。モデルの一覧は API が待ち受ける前にできているので、返った時点で `/sdapi/v1/sd-models` も使える（モデルが 0 個なら `[]`。11 章で確認）。

### 共通の後処理
- `userdata/config.json` に、管理しているエンジンの情報と接続先を書く（8 章）。
- 入れたエンジンは**起動したまま**今の「接続の確認」（`/api/setup/check`）に進む（止めてから確認すると必ず失敗になるため）。
- 入れなかった方は「使わない」にする（8 章）。

## 7. モデルの共有

- **ComfyUI**: `extra_model_paths.yaml` で `models/` の各フォルダを割り当てる。`checkpoints`（StableDiffusion）・`loras`・`vae`・`text_encoders`・`diffusion_models`・`upscale_models`（ESRGAN）など。
- **Forge Neo**: 起動引数でフォルダごとに渡す。チェックポイントは `models/StableDiffusion`（SDXL）と `models/DiffusionModels`（Anima）の両方を `--ckpt-dirs` で渡す（`action="append"` なので繰り返して指定する）。`modules/cmd_args.py`（neo）に `--ckpt-dirs`・`--lora-dirs`・`--vae-dirs`・`--text-encoder-dirs`・`--esrgan-models-path` がある（2026-12-09 に確認。11 章で実際に読まれることも確かめた）。README にある `--model-ref`（`modules/paths_internal.py`）はモデルの親フォルダを変えるだけで、その下のフォルダ名（`Stable-diffusion` など）は StabilityMatrix の形（`StableDiffusion` など）と合わないので使わない。
- `extra_model_paths.yaml` と Forge の引数は、**起動のたびに今の場所から作り直す**。PrismUI フォルダを動かしてもモデルのフォルダが付いてくる。
- 見せるフォルダは、`models/` の下と、**プロファイルに設定したフォルダの両方**（P1-3 で決定）。StabilityMatrix のモデルを使っている人が PrismUI でエンジンを入れても、同じモデルが見える。SDXL のチェックポイントは ComfyUI の `checkpoints`、Anima は `diffusion_models` に割り当てる（Forge Neo は両方 `--ckpt-dirs`）。
- 新規に入れた人のプロファイル（`sdxl` / `anima`）のフォルダは `models/` の下に自動で設定する。設定には、既定の `models/` の下なら PrismUI フォルダからの相対パスで書き、読むときに PrismUI フォルダ基準で解決する（`wildcards_cfg_value` と同じ考え方。`core/settings.py` のフォルダ解決に足す）。
- PrismUI の ADetailer（`gen/detector.py`）が使う `Ultralytics`・`Sams` も `models/` の下に作る。

## 8. 設定（`config.json`）

AGENTS.md の決まりどおり `config.example.json` と `core/settings.py` の `_normalize_cfg()` の両方に足す。形の例:

```json
"backends_enabled": { "comfy": true, "forge": true },
"engines": {
  "comfy": { "managed": false, "port": 8188, "ref": "", "args": [] },
  "forge": { "managed": false, "port": 7860, "ref": "", "args": [] }
}
```

- **`backends_enabled`**: バックエンドを使うかどうか。false のものはバックエンドの切り替え（`#backendSw`）・ステータスバー（`#sbComfy` / `#sbForge`）・`/api/status` の接続試行に出さない。URL（`CFG["comfy"]` / `CFG["forge"]`）はそのまま残す。既定は両方 true（今使っている人の見え方は変わらない）。今使っている人が片方を切って、あとで戻したときに URL が消えていない、を守るため URL とは別に持つ。
  - 両方を false にはできない。`backend`（今選んでいるバックエンド）が false になったら、もう片方へ切り替える。
- **`managed`**: PrismUI が入れて起動を管理しているか。false の間は今までどおり（外部で起動したものに URL でつなぐ）。
- **ポートと URL**: `managed` の間は `engines.<id>.port` を正とし、`CFG[<id>]` を `http://127.0.0.1:<port>` に合わせる。設定画面では URL もポートも書き換えさせず、外部連携の URL 欄と同じ位置に今の接続先を読み取り専用で出す（動いている間は実際に起動したポート。`snapshot()` の `url`）。ポートは起動時に空いている番号を PrismUI が選んで保存するので、画面で変える場面がほぼないため（2026-12-10 に人と決めた。変えたいときは `config.json` か `PUT /api/engines/{id}` の `port`。次の起動から効く）。ポートが変わったら `hub.reconnect("comfy")` を呼ぶ（ComfyUI の WebSocket が古いポートにつなぎ続けないように）。
- ポートが使われていたら（例: ComfyUI Desktop が 8188 を使っている）空いている番号を選んで保存する。
- 場所は `engines/<名前>` に固定し、設定には書かない（PrismUI フォルダの外に置かせない）。
- **`args`**: 利用者が足したい起動引数（`--sage` など）。文字列の並びで持ち、シェルを通さずにそのまま渡す。PrismUI が必ず付ける引数（`--api`・`--port`・`--preview-method auto`・モデルのフォルダなど）は別に持ち、利用者が消したり上書きしたりできないようにする。

## 9. 起動の管理

### 起動のしかた
- エンジンは PrismUI のサーバーの子プロセスとして、シェル（cmd）を通さずに起動する。
  - ComfyUI: `.venv\Scripts\python.exe main.py --port <番号> --preview-method auto ...`
  - Forge Neo: `venv\Scripts\python.exe launch.py --nowebui --api --uv --server-name 127.0.0.1 --port <番号> ...`（6 章）
    - `--server-name 127.0.0.1` は必ず付ける。`--nowebui` では API を uvicorn で直接立てていて、`--server-name` も `--listen` も無いと `host=None` になり `0.0.0.0`（LAN 全体）で待ち受ける（11 章で確認）。認証のない API が LAN に出てしまう。ComfyUI は既定で `127.0.0.1`。
    - `--nowebui` で Gradio の画面を作らない。`--api` だけだと画面も作り、Forge の設定 `auto_launch_browser` の既定（`Local`）で起動のたびにブラウザが開く。
    - `--nowebui` だけだと `/sdapi/v1/loras`・`/sdapi/v1/refresh-loras` が出ない（`sd_forge_lora` は `--api` のときだけ登録する）。PrismUI はこれを使うので両方付ける。
  - venv の `python.exe` は uv が作った中継役で、本物の Python（`.tools/python` の中）を子プロセスとして起動する。エンジンの本体はいつも孫プロセスになる（11 章で確認）。`taskkill /T` では孫を止めそこねたことがあった。
  - 標準入力は必ず `subprocess.DEVNULL` にする。Forge Neo は異常時に `input("Press Enter to Continue...")` で待つところがあり（`modules_forge/uv_hook.py`・`launch_utils.py` の `verify_version()`）、標準入力をつないだままだと裏で止まったままになる。標準出力・標準エラーはログに受ける。
- **エンジンごとに別のジョブオブジェクト**にひも付ける（`ctypes` で `CreateJobObject` ＋ `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）。片方だけ止めるときに、もう片方を道連れにしない。
  - ハンドルは継承させない（`CreateJobObject` のセキュリティ属性を NULL にする。Python の `subprocess` は Windows では既定で handle を継承させない）。もう片方のエンジンがハンドルを持ってしまうと、PrismUI が落ちてもジョブが閉じず、`KILL_ON_JOB_CLOSE` が働かない。
  - **割り当て前に孫プロセスが生まれないようにする**: `CREATE_SUSPENDED` で起動 → `AssignProcessToJobObject` → 再開。`subprocess.Popen` はスレッドのハンドルを閉じてしまうので、再開は `NtResumeProcess` で行う（またはプロセスを `CreateProcess` で直接作り `PROC_THREAD_ATTRIBUTE_JOB_LIST` を使う）。
- PrismUI が普通に終わったときも、`start.bat` の窓を × で閉じたときも、落ちたときも、エンジン（孫プロセスまで）が必ず止まる。止めた後はポートが空いたことを確かめる。
- 状態（停止中／起動中／準備完了／異常終了）を `/ws` で画面に流す。ログは `logs/` に残し（13 章）、画面は `/api/engines/<名前>/log` で末尾を読む。
- P1 は画面のボタンで起動・停止する（導入直後は起動したまま。6 章）。PrismUI と一緒に起動するのは P2（14 章）。
- VRAM 自動管理（`auto_vram`）では、エンジンを止めない。今までどおり、使わない方にモデルを VRAM から下ろさせるだけにする。下ろしたあとに残るのは CUDA の分の数百 MB ほどで、止めても空きはほとんど増えない。一方で起動し直すと、使えるようになるまで ComfyUI で十数秒、Forge Neo で 20 秒ほど待つことになり、切り替えのたびの待ちのほうが重い（P1-3 の実機確認から。2026-12-09 に人と決めた）。

### 子プロセスに渡す環境変数（PrismUI フォルダの外に書かせない・PC の設定に左右されない）
11 章で、これで PrismUI フォルダの外に書かないことを確かめた（起動とモデル一覧まで。画像の生成はまだ）。

| 対象 | 変数 |
|---|---|
| 道具の場所 | `PATH` の先頭に エンジンの `venv\Scripts`・`.tools/uv`・`.tools/git/cmd`。`GIT`・`GIT_PYTHON_GIT_EXECUTABLE` も `.tools/git` を指す。`VIRTUAL_ENV`（エンジンの venv。Forge Neo の `--uv` が呼ぶ `uv pip` は、venv の名前が `.venv` でないので、これが無いと入れる先を見つけられない） |
| uv | `UV_CACHE_DIR`・`UV_PYTHON_INSTALL_DIR`・`UV_PYTHON_BIN_DIR`・`UV_TOOL_DIR`・`UV_TOOL_BIN_DIR`・`UV_PYTHON_PREFERENCE=only-managed`・`UV_CONFIG_FILE`（4 章の空の設定ファイル。`UV_NO_CONFIG` は使わない）・`UV_CREDENTIALS_DIR`（`.tools/credentials`。無いと、`--extra-index-url` などの取得元を使ったときに `%APPDATA%\uv\credentials\credentials.toml.lock` を作る。11 章で確認）。PC の `UV_*` は 4 章と同じく、ネットの設定を除いて消す |
| Python | `PYTHONNOUSERSITE=1`（`%APPDATA%\Python` の部品を読まない）・`PYTHONUNBUFFERED=1`（ログをすぐファイルに出す）・`PYTHONIOENCODING=utf-8`（出力をファイルに向けたとき、表せない文字で落ちない） |
| pip | `PIP_CACHE_DIR`・`PIP_CONFIG_FILE`（`os.devnull`。PC の `pip.ini` を読ませない）。PC の `PIP_*`（`PIP_USER`・`PIP_TARGET`・`PIP_PREFIX`・`PIP_INDEX_URL`・`PIP_EXTRA_INDEX_URL`・`PIP_NO_INDEX` など）はネットの設定（`PIP_PROXY`・`PIP_CERT`・`PIP_TIMEOUT` など）を除いて消す。内蔵拡張の `install.py` は `python -m pip` を使い、`PIP_CONFIG_FILE` では環境変数の `PIP_*` を防げない（`PIP_USER=1` だと `%APPDATA%\Python` に書く） |
| git | `GIT_CONFIG_NOSYSTEM=1`・`GIT_CONFIG_GLOBAL`（`.tools/git` の専用ファイル）・`GIT_TERMINAL_PROMPT=0`（裏で認証を待って止まらない）。PC の `.gitconfig`（proxy・`insteadOf`・`autocrlf` など）に左右されない |
| モデル・学習系のキャッシュ | `HF_HOME`・`TORCH_HOME`・`TRITON_CACHE_DIR`・`TORCHINDUCTOR_CACHE_DIR`・`CUDA_CACHE_PATH`・`MPLCONFIGDIR`・`YOLO_CONFIG_DIR`・`XDG_CACHE_HOME` |
| 一時ファイル | `TEMP`・`TMP`・`GRADIO_TEMP_DIR` を `engines/cache/tmp/<名前>`（エンジンごとに別）に。エンジンを起動する前に自分のフォルダの中身だけ消す（動いているもう片方の一時ファイルを消さない） |
| PC 側の設定を消す | `HUGGINGFACE_HUB_CACHE`・`HF_HUB_CACHE`・`TRANSFORMERS_CACHE`・`HF_DATASETS_CACHE`・`HUGGINGFACE_ASSETS_CACHE`（`HF_HOME` より優先されるため。Forge Neo は `modules_forge/initialization.py` で、設定されていないものだけを自分のフォルダに向ける）。`COMMANDLINE_ARGS`（Forge Neo の `modules/paths_internal.py` が無条件で引数に足す）。`TORCH_COMMAND`・`TORCH_INDEX_URL`・`INDEX_URL`・`REQS_FILE`・`PACKAGING_PACKAGE`・`GRADIO_PACKAGE`・`XFORMERS_PACKAGE`（Forge Neo の `launch_utils.py` が入れるものを変える） |

## 10. 画面・API・ファイル（仮）

- **入口**: かんたん設定（`views/setup.js`）の最初の画面に「PrismUI で入れる」を足す。入れる画面で画像の保存先も選び（既定は今と同じ PrismUI フォルダの外）、入れ終わったら今の「接続の確認」に進む。接続の確認の画面にも、管理しているエンジンの起動ボタンを出す。
- **管理画面**: 設定モーダルの各バックエンド欄（「ComfyUI」「Forge Neo」）に状態・起動／停止・ログ・接続先（読み取り専用）・足す起動引数・使う／使わない・自動起動・アンインストールを統合し、「VRAM・自動起動」にも共通の自動起動を置く（当初は独立タブ「エンジンの管理」として実装し、設定画面の整理で統合した）。更新・修復は P2。
- **入れなかった方**: 設定の URL で何かが待ち受けていれば（StabilityMatrix などで使っている）「使う」のまま、いなければ「使わない」にする。
- **API**: `routes/engines.py` に `/api/engines/*`（状態・入れる・起動・停止・ログ・アンインストール）。
  - 入れる・起動する・消す操作は、この PC からの接続（`_is_local`）だけ許す。
  - 別のサイトのページから POST されてプロセスを起動されないよう、`Origin` / `Sec-Fetch-Site` を確かめる。
- **処理本体**: `system/engines.py`（`engines.json` の読み込み・入れる作業・プロセス管理・ジョブオブジェクト）。入れる作業はバックグラウンドで進め、進み具合を `.cache/engines/install.json` に書く。ページを開き直しても続きが見える。PrismUI の起動時に「実行中」のまま残っていたら「中断」に戻す（次に入れるときは 13 章のとおり作り直す）。
  - 導入中に動かす git・uv も、導入用のジョブオブジェクトに入れる。PrismUI が落ちたら一緒に止まる。
  - 取得は `git clone --filter=blob:none --no-checkout`（ファイルの中身は取り出すときだけ落とす。履歴は残るので P2 の更新は `fetch` で済む）→ `checkout --detach <ref>`。
- **消す操作**: エンジンのアンインストール（`engines/<名前>` を消す）と、途中まで入ったフォルダの削除は `askConfirm` を挟む。`models/` はエンジンのアンインストールでは消さない。「PrismUI フォルダを消すとモデルも消える」ことはアンインストールの確認と README に書く。
- **文言**: すべて `static/i18n/<言語>.json`（`t()` / `tr()`）。
- **ダウンロード元**: 公式だけ（GitHub・download.pytorch.org・PyPI）。

## 11. 実機で確かめること（P1 の最初）

上流のコードで確かめ済み（2026-12-09・neo ブランチ。版を上げるたびに見直す）:
- [x] Forge Neo は起動時に git で別のリポジトリを取りに行かない（`launch_utils.py` の `git_clone` などは `NotImplementedError`。拡張の更新は `--update-all-extensions` のときだけ）
- [x] Forge Neo にフォルダごとの起動引数がある（`--ckpt-dirs`・`--lora-dirs`・`--vae-dirs`・`--text-encoder-dirs`・`--esrgan-models-path`）

実機で確かめたこと（2026-12-09。RTX 4070 Ti SUPER・ドライバ 616.64・Windows 11。uv 0.13.13・Python 3.13.18・torch 2.14.0+cu130・ComfyUI v0.47.0・Forge Neo `3e6168c`。PrismUI の代わりに `D:\prism-enginetest` に 3 章と同じ形のフォルダを作り、9 章の環境変数を付けて試した）:
- [x] Forge Neo を `venv\Scripts\python.exe launch.py` で直接起動できるか
  - できた。依存を 6 章の順で uv で入れた状態で、初回は 80 秒（うち環境準備 50 秒。内蔵拡張の `install.py` が pip で入れる分）、2 回目からは 26〜30 秒。
  - `--skip-prepare-environment` は要らない（6 章）。引数は `--nowebui --api --uv --server-name 127.0.0.1` にする（9 章）。`--server-name` が無いと `0.0.0.0` で待ち受けていた（ログの `Uvicorn running on http://0.0.0.0:7861`）。付けると `127.0.0.1` だけになった。
  - 依存は 1 回の `uv pip install` では解けない（6 章）。
- [x] Forge Neo の起動引数で渡したフォルダから、SDXL・Anima が両方見えるか。ComfyUI の `extra_model_paths.yaml` も同じ
  - Forge Neo: `--ckpt-dirs` を `StableDiffusion` と `DiffusionModels` で 2 回指定して、両方のチェックポイント（30 個）が `/sdapi/v1/sd-models` に出た。LoRA 65 個、VAE・テキストエンコーダー 15 個も出た。
  - ComfyUI: `checkpoints`・`diffusion_models`・`text_encoders`・`vae`・`loras`・`upscale_models` を StabilityMatrix の形のフォルダに割り当てて、全部見えた。
- [x] モデルが 0 個の状態で両方を起動したとき、勝手にダウンロードしないか・起動エラーにならないか
  - どちらもダウンロードせず、起動した。Forge Neo はログに「モデルがない」（CRITICAL）と出し、`/sdapi/v1/sd-models` は `[]` を返す。
  - 初めは「名前の空の項目 1 つを返す」「起動直後の数秒は一覧が空」と書いたが、試験スクリプトの誤り（PowerShell の変数名が大文字・小文字を区別せず、`[string]` の引数 `$M` に結果を入れていた）だった。curl で生の応答を見て、モデルが 0 個なら `[]`、ある場合は待ち受けを始めた直後から全部（30 個）返ることを確かめ直した。
- [x] ComfyUI の依存を入れたあとも `torch.cuda.is_available()` が真のままで、torch をハードリンクで共有できているか
  - 両方で真。torch の DLL は `.tools/cache` と 2 つの venv の 3 か所が同じ実体（`fsutil hardlink list` で確認）。2 つのエンジンで増えたディスクは約 6GB、Forge Neo の依存はキャッシュが効いて 21 秒で入った。
- [x] 9 章の環境変数で、PrismUI フォルダの外への書き込みがゼロになるか
  - 試験の間に `%LOCALAPPDATA%`・`%APPDATA%`・`%USERPROFILE%\.cache`・`%USERPROFILE%\.config`・`%USERPROFILE%\.triton`・`%TEMP%` で更新されたファイルを調べて、エンジン由来のものは無かった。
  - ただし `APPDATA` を試験用のフォルダに向けていたので、本物の `%APPDATA%` に書くものはそちらに出ていた。そこに uv の `uv\credentials\credentials.toml.lock` があった。`--extra-index-url` を使った `uv pip install` で作られ、`UV_CREDENTIALS_DIR` を付けると中に向くことを確かめた（9 章・4 章に追加）。PrismUI 自身の `uv run` は `uv.lock` があるので取得元を見に行かず、作らなかった。
  - 更新時刻と名前で絞って調べたので、取りこぼしはありうる。画像の生成（モデルの読み込み・推論）はしていないので、推論で初めて書くキャッシュ（トークナイザ・CUDA や Triton のコンパイル結果など）はまだ見ていない（下の「P1-3 のあとに確かめること」）。
  - `%TEMP%` に 0 バイトの `<GUID>.tmp` が 2 つあったが、エンジンが動いていない時刻のもので、試験を動かしていた PowerShell のものと見ている。エンジンの子プロセスの `TEMP` は `engines/cache/tmp/<名前>` に向けてある。
- [x] PC の `.gitconfig`・`%APPDATA%\uv\uv.toml`・Python に左右されずに入れて起動できるか
  - `GIT_CONFIG_NOSYSTEM`・`GIT_CONFIG_GLOBAL` で、PC の `.gitconfig` の項目は git から 1 つも見えなかった。
  - `uv.toml` は、本物の `%APPDATA%` には置かず、`APPDATA` を試験用のフォルダに向けて、そこに壊れた設定（届かない `index-url`・`python-preference = "only-system"`）を置いた。読まれず、導入も起動もできた。
  - PC には Python 3.14・3.11 があったが使われず、`.tools/python` に 3.13 が入った。PC に 3.13 がある場合は試していない（`only-managed` で同じく使われないはず）。
- [x] PrismUI が後片付けなしで落ちたとき（`start.bat` の窓を × で閉じたとき）、両方のエンジンが孫プロセスまで消えるか。片方だけ止めたときに、もう片方が止まらないか
  - 9 章の作りの試作（エンジンごとのジョブ・`KILL_ON_JOB_CLOSE`）で、サーバー役のプロセスを強制終了すると、両方のエンジンが孫（本物の Python）まで消え、ポートも空いた。
  - 片方のジョブだけ閉じると、そのエンジンだけが孫まで消え、もう片方は動いたままだった。普通に終わったときも全部消えた。
  - 窓を × で閉じる操作そのものはしていない（後片付けなしで落ちる場合として、強制終了で代えた）。
- [x] `CREATE_SUSPENDED` → ジョブに割り当て → `NtResumeProcess` の流れが `subprocess.Popen` で動くか
  - 動いた（`NtResumeProcess` は 0 を返し、両方のエンジンが起動した）。`Popen._handle` でプロセスのハンドルが取れる。
- [x] PrismUI フォルダを別の場所へ動かしたとき、エンジンの venv が動かなくなるか
  - 両方とも動かなくなった（`pyvenv.cfg` の `home` が元の場所を指す）。修復は 3 章のとおり `uv venv --allow-existing` で済んだ。`extra_model_paths.yaml` も元の場所を指したままなので、7 章のとおり起動のたびに作り直す。

ほかに分かったこと:
- この PC では StabilityMatrix の ComfyUI（8188）と Forge Neo（7860）が動いていて、既定のポートはどちらも使われていた。8 章の「空いている番号を選ぶ」が実際に要る。

P1-3（実装）のあとに確かめること:
- [x] PrismUI から画像を 1 枚ずつ生成する（ComfyUI・Forge Neo の両方。Forge Neo は `--nowebui --api` で `txt2img` と LoRA が使えること）。そのあいだも PrismUI フォルダの外に書かないこと
  - 2026-12-09、作業ツリーを `D:\prism-p13test` に写し、かんたん設定の「PrismUI で入れる」で両方を入れて確かめた（torch は 11 章のキャッシュを使い回し、ComfyUI 約 45 秒・Forge Neo 約 2 分）。SDXL のチェックポイントで両方とも 768×768 を生成でき、PNG に `parameters` が入った。Forge Neo の `/sdapi/v1/loras` も 200 を返した（LoRA を使った生成まではしていない）。
  - 生成のあいだに `%LOCALAPPDATA%`・`%APPDATA%`・`%USERPROFILE%\.cache`・`.config`・`.triton`・`%TEMP%` で更新されたファイルを調べ、エンジン由来のものは無かった（別のアプリのものだけ）。
  - あわせて確かめたこと: 片方だけの停止（孫まで消え、もう片方は動いたまま）、ポートが使われているときに次の番号で起動して設定も書き換わる、PrismUI の強制終了と普通の終了でどちらのエンジンも孫まで消える、導入中（依存を入れている途中）に PrismUI を強制終了 → 起動し直すと「導入が途中」と出て、入れ直すと venv を作り直して完了する、「使わない」にしたバックエンドが切り替えとステータスバーから消える、エンジンのログ・導入のログ・PrismUI のログが `logs/` に残る。
- [ ] 本物の `start.bat`（`cmd.exe` → `uv.exe` → PrismUI の `python.exe`）の窓を × で閉じて、両方のエンジンが孫まで消えること（強制終了では確かめた。窓を閉じる操作そのものは人が確かめる）

## 12. 段階

- **P1**
  1. uv を `.tools/uv` に統一（4 章・別ブランチ）
  2. 11 章の確認
  3. GPU 判定・ComfyUI / Forge Neo を選んで入れる・モデル共有・起動と停止（ジョブオブジェクト）・使う／使わないの設定・かんたん設定への組み込み・アンインストール
- **P2**: PrismUI と一緒に起動（14 章）、更新（`engines.json` の版へ上げる）、フォルダを動かしたときの修復
- **P3**: AMD / Intel・古い GPU、ComfyUI-Manager などの追加機能

## 13. P1-3 の始めに決めたこと（2026-12-09）

- **止め方**: 「停止」ボタンでも、いつもジョブを閉じて（`KILL_ON_JOB_CLOSE`）すぐに止める。`CTRL_BREAK_EVENT` で穏やかに止める作りは入れない。
  - 生成中に止めても、失うのは作りかけの画像だけ（画像は PrismUI が保存する）。ComfyUI の SQLite は途中で落ちてもジャーナルで戻る。
  - 穏やかに止めるには、送る側と同じコンソールにエンジンを置く必要があり、下の「窓を出さない」と両立しにくい。GPU で計算中は反応しないこともあり、結局ジョブを閉じることになる。
- **窓（コンソール）**: エンジンは `CREATE_NO_WINDOW` で窓を出さない。タスクバーに出るのは `start.bat` の窓 1 つだけにする（どの窓が何か迷わせない）。`start.bat` の窓での Ctrl+C もエンジンには届かない（窓を閉じれば PrismUI ごと落ち、ジョブが閉じて止まる）。
- **ログ**: 窓に出ない分、エラーを後から追えるようにファイルに残す。PrismUI 自身のログも同じ場所に残す（今は窓に出るだけで、閉じると消える）。
  - 置き場所は `logs/`（Git 管理外・zip に入らない）。`prismui-<日時>.log`・`comfy-<日時>.log`・`forge-<日時>.log` のように起動ごとに新しいファイルにし、種類ごとに直近の数回分だけ残す（エラーの出た回のログが次の起動で消えないように）。導入の作業のログも `install-<日時>.log` に残す。
  - エンジン管理の画面で、ログの末尾を出し、ログのフォルダを開けるようにする。
- **導入中に止められたとき**: 導入中・初回起動中は画面に「途中で止めると次回は最初からやり直しになります」と出すだけにし、止めるのを防ぐ作り（ボタンを押せなくする・確認ダイアログ）は入れない。
  - 初回起動で API が返ったら、最後に「導入完了」の印を `engines/<名前>/` に書く。印のないエンジンは導入が途中で止まったものとみなし、次に入れるときに venv を消して作り直す（壊れた venv の上から入れ直すと、途中まで書かれた部品を「入っている」と見て飛ばすことがあるため）。部品はキャッシュにあるので、作り直しは数十秒〜数分で済む。git の取得も途中で止まっていたら消して取り直す。取得済みのフォルダを使うときは、強制終了で残った `.git` のロック（`index.lock` など）を消し、決めた版を取り出したあと `git clean -ffdx`（venv は除く）で書きかけのもの（Forge Neo の `repositories/` など）も消す。そのため、入り終わっている（印のある）エンジンは入れ直しの対象にしない（あとから足したノードなどを消さないため）。初回起動まで行かずに失敗したら、管理する前の設定（URL・ポート）に戻す。両方を選んで片方だけ入り終わったときは、入り終わった方だけ使えるようにする。
- **最初のモデル**: 用意しない。モデルは利用者が入れる（モデル管理・Civitai のダウンロードがある）。

## 14. PrismUI と一緒に起動する（P2。2026-12-09 に人と決めた動き）

両方をいつも立ち上げるのは、待ちは一番短いが、その日に使わない方まで動いていることになる。生成するときに初めて起動するのは、最初の 1 枚が起動の分（ComfyUI で十数秒、Forge Neo で 20 秒ほど）遅くなる。その間を取って、必要になった時点で動き出すようにする。なお、初回の生成が遅い理由の大半はモデルの読み込みで、これはどの起動の仕方でも同じだけかかる。起動の仕方で変わるのは、起動の分の待ちだけ。

「今選んでいるバックエンド」は `userdata/config.json` の `backend`（8 章の `backends_enabled` で使う方のうち、選ばれている方）を指す。

### いつ起動するか

- **PrismUI の起動時**: 今選んでいるバックエンドが PrismUI で管理しているエンジンなら、それだけを起動する。もう片方は起動しない。
- **バックエンドを切り替えたとき**: 切り替えた先が管理しているエンジンで、止まっている（停止中・異常終了）なら、その場で起動を始める。プロンプトを書いたり設定を変えたりしている間に、裏で起動が進む。バックエンドが変わる経路はすべて同じに扱う（画面の切り替え `PUT /api/backend`、設定の保存 `PUT /api/config`、「使わない」にしたときの自動の切り替え `PUT /api/engines/{名前}`、かんたん設定 `POST /api/setup/apply`）。
- **止まっているエンジンで生成したとき**: 利用者が止めたものでも、異常終了したものでも、生成を押したことを使う意思とみなして起動し、起動が終わってから流す。X/Y/Z Plot の「バックエンド」軸で止まっている方を使うときも同じで、使う方をすべて起動する（「バックエンド」軸は、8 章の `backends_enabled` で両方を使うときだけ選べる。下の「起動しない場合」）。
- **起動しない場合**:
  - 管理していないエンジン（StabilityMatrix など、URL でつないでいるもの）は、今までどおり起動も停止もしない。
  - 8 章で「使わない」にしたバックエンドは、管理しているエンジンでも起動しない。そのため X/Y/Z Plot の「バックエンド」軸は、使うバックエンドが 1 つだけのときは選べなくし、サーバーも「使わない」方を含む軸の生成を断る（`PUT /api/backend` が「使わない」方への切り替えを断るのと同じ）。この確かめは P2 より先に `fix/xyz-backend-disabled` で入れた（画面は選べない軸を残しても使わずに飛ばし、サーバーは通常の生成で「使わない」方を指定されたときも断る）。
  - 導入中・導入が途中で止まったもの（13 章の「導入完了」の印がない）・入っていないものは起動しない。生成ならエラーにする。
  - 別の PC からの操作（切り替え・生成）では起動しない。10 章の「起動はこの PC からの接続だけ」「`Origin` / `Sec-Fetch-Site` を確かめる」と同じ条件を通ったときだけ起動する。別の PC からは、起動済みのエンジンだけを使える（止まっているときも、この PC で起動している途中のときも、今までどおり「接続できません」のエラー。画面の点は「起動中…」になる）。

### 止めないこと

- **前の方は止めない**: 一度使ったものは、その日のうちに戻すことが多い。止めておくと戻すたびに起動を待つことになる。VRAM は今までどおり VRAM 自動管理がモデルを下ろして空ける（9 章）。止めたいときは利用者が止める。
- 起動している途中で別の方へ切り替え直したときも、起動中の方は止めずに起動を続ける（エンジンごとにポート・ジョブオブジェクト・状態が別なので、両方同時に起動できる）。

### 起動が終わる前の生成

- 生成はそのまま共通キューに積み、`status: "waiting"` と `wait_msg` で「起動中」と出し、使えるようになってから流す。そのために次を変える。
  - 画面（`static/js/studio/queue.js`）は、接続できないと送信前に止めているが、管理しているエンジンが止まっている・起動中のときは止めずに送る。
  - `/api/generate`（`routes/generate.py`）は、キューに積む前にバックエンドへモデル・LoRA・モジュール・超解像モデルの一覧や Outpaint 用 LoRA を問い合わせている。起動が終わっていないときは、これを起動が終わってから流す時点（`gen/jobs.py`）に回す。そのため、モデルが見つからないなどのエラーは、送った時点ではなくキューで流す時点のエラーになる。
  - `auto_vram` がオフのときの通常の txt2img は共通キューを通らずにその場で `submit` しているが、エンジンの起動が終わっていないときは、オフでも共通キューを通す。
- **待つ長さ**: プロセスが生きていて起動中のあいだは待ち続ける（時間の上限は付けない。Forge Neo は初回に内蔵拡張の依存を入れるので長くかかる）。異常終了・停止になった時点で失敗とする。
- **起動に失敗したとき**: そのエンジンで待っていた生成は、先頭だけでなく全部エラーにする（自動で起動し直さない）。エラーは今までの `on_job_done(..., "error", ...)` と `hub_done` で知らせる。もう一度生成を押せば、そのときにまた起動を試す。
- **待っている生成を取り消したとき**: キューの × や全クリアで消すのは生成だけ。エンジンの起動は止めない。

### 画面の表示と読み直し

- 起動中は、左下のステータスバー（`#sbComfy` / `#sbForge`）を「未接続」の赤ではなく「起動中」と分かる見せ方にする。
- 起動中は API が返らないので、サンプラー・スケジューラ（`/api/options`）、アップスケーラー（`/api/upscalers`）、モデルの照合（`/api/checkpoints`）、Outpaint の方式（`/api/outpaint/method`）が取れていない。エンジンが準備完了になった `/ws` の `engines` の知らせを受けたら、今選んでいるバックエンドのこれらを読み直す（今は `/api/status` しか読み直さない）。

## 15. 14 章の設定と止める導線（2026-12-10 に人と決めた）

- 「PrismUI と一緒に起動する」は、`userdata/config.json` の `engines_autostart`（既定はオン）。当初は「設定 → エンジンの管理」に置き、設定画面の整理で「設定 → VRAM・自動起動」および各管理エンジンの設定欄（「ComfyUI」「Forge Neo」）へ統合した。オフにすると、PrismUI の起動時とバックエンドを切り替えたときには起動しない。生成したときに止まっていれば起動するのは、オフでも同じ（生成を押したことを使う意思とみなす。14 章）。
- 止める導線は、「設定 → ComfyUI / Forge Neo」の停止ボタンに加え、設定画面の整理でステータスバーから開くシステムポップアップにも「起動／停止」ボタンを並べた（この PC からの接続かつ管理エンジンのみ表示）。

## 16. 入口を閉じて出す（実験的機能のフラグ。2026-12-11 に人と決めた）

- 更新（P2）の考え方が固まるまで、PrismUI からエンジンを入れる機能はまだリリースしない。dev には入れたまま、`config.json` の `engine_install`（既定はオフ。設定画面には出さない）で入口を閉じる。開発する人は自分の `config.json` でオンにする。
- オフのとき:
  - かんたん設定の「PrismUI で入れる」（`#suInstallOpen` の `.su-alt`）を出さない。ほかの画面から「入れる」の段（`openSetup('i')`）へ来ても、最初の段へ戻す。
  - 設定の ComfyUI / Forge Neo 欄の「PrismUI で入れる」「入れ直す」ボタンを出さず、案内は外部連携の 1 文（`engines.externalHint`）だけにする。
  - PrismUI で入れたエンジンが 1 つもなければ、「エンジンの自動起動」の欄を隠し、タブ名と説明から PrismUI 管理の話を外す（`data-eng-alt` の文言に差し替える）。
  - `POST /api/engines/install` は 403（`server.engines.installDisabled`）で断る。画面を通さずに呼ばれても入れない。
  - 導入が途中のエンジン（`partial`）は「入れ直す」を案内せず、アンインストールで消せることだけを出す（`engines.partialNoteNoInstall`）。
  - 利用者向けの `README.md`・`README.en.md` からも「PrismUI で入れる」とその置き場所（`engines/`・`models/`）の説明を外し、タブ名は「VRAM」にしている。入口を開けて出すときは、README にも戻す。
- オフでも、すでに入れたエンジンの起動・停止・一緒に起動・アンインストールは今までどおり使える（オンの間に入れた人を困らせないため）。
- 更新（P2）は、PrismUI が保証する版（`engines.json` の版）へ上げるものだけにする。利用者が自分でエンジンの版を上げた場合は保証しない。保証外の版を選ぶ欄は作らない（保証している機能に見えるため）。保証の内と外をどう見分けるかは未決。

## 17. 未決（次回以降）

- P2 の残り（更新・フォルダを動かしたときの修復）と P3 は 12 章。
