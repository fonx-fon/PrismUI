# I2I 系入力画像 UX 刷新 設計・引き継ぎドキュメント

> いつ読むか: ブランチ `feature/i2i-stage-input` でステップ 1b・2・3 を実装・レビューするとき。
> 完了・`dev` マージ後にアーカイブまたは `docs/roadmap.md` へ集約する。

---

## 1. 背景と設計原則

PrismUI のスタジオ画面は **「左：履歴 → 中央：キャンバスステージ → 右：作業台」** の 3 ペイン構成であり、ユーザーは自然に **「中央に表示している画像 ＝ 処理対象」** と認識する。
旧実装では裏側に独立した「入力画像スロット」を持ち、右パネルの小さいサムネ枠で管理していたため、見た目の画像と実際の処理対象がずれる違和感・誤操作が生じていた。

これを解消するため、**「隠れた状態を作らない」「状態を持つなら必ず画面に見せる」** を基準に、以下の 5 原則で統一する。

1. **表示 ＝ 対象（完全一致）**: すべての I2I 系モード（`img2img` / `Inpaint` / `Outpaint` / `ADetailer` / `Upscale`）で、中央ステージに表示中の画像をそのまま処理対象にする。タブ切替時の条件分岐（未設定時だけ自動投入など）は持たない。
2. **「やり直し」は明示的な操作に分離**: 結果表示後に同じ元画像から再試行したいニーズは、見えない状態保持ではなく **「↻ 同じ入力でやり直す」** ボタンで解決する。
3. **編集途中の保護は「画像ごとの下書き（LRU）」**: ロック状態や毎回の確認ダイアログは増やさず、マスクと Outpaint 拡張枠を画像ごとに保持し、別画像へ移っても戻れば復元されるようにする。
4. **外部画像も履歴に「読込」アイテムとして並べる**: 「中央に出ているのに左の履歴のどこにもない画像」を作らない。実体は `InputStore`（`.cache/inputs/`）に置き、`output_dir` には保存しない。
5. **主入力は中央ステージ、将来の補助入力は右パネル**: 主入力の操作は中央ステージ上部に集約し、右パネルはモード固有パラメータと生成ボタン直上の対象チップに簡素化する。将来 ControlNet / IP-Adapter / スタイル参照などの補助入力を足すときは右パネルにスロットを置く。

---

## 2. 確定した技術ルール（既存コードとのすり合わせ済み）

- **遅延登録と即時登録の使い分け**
  - **履歴・ギャラリー画像**: クリック・タブ切替・ギャラリー・XY の右クリック「〜で開く」時点では `/api/inputs/from-gallery` を呼ばない（`.cache/inputs/` は 120 件・3 日上限のため）。生成実行・自動マスク実行の直前に `ensureActiveInputId()` で登録し、同一画像はフロントの `galleryInputCache` を再利用する。
  - **外部画像（ファイル選択 / D&D / 貼付）**: 元画像の `rel`/`temp` がないため、読み込んだその場で `/api/inputs` へ登録する。
- **キャッシュ切れ（404）への自動リトライ**
  - `routes/generate.py` は `image_id` / `mask_id` が空なら `400`、ID 指定ありでファイル欠損なら `404` を返す（`routes/inputs_ad.py` と統一済み）。
  - フロントは 404 応答時にキャッシュを破棄して 1 回だけ再登録リトライする。
- **キュー投入時点での入力確定**
  - `generate()` の先頭（`collect()` 直後、`await poll()` や XYZ 確認ダイアログの前）で `targetSnap` を確定させる。
  - Inpaint で `ensureUploadedMask()` を呼ぶ直前に `getActiveTarget()?.key === targetSnap.key` を確認し、待ち中に別画像へ切り替わっていたら送信中止する。
  - `ensureUploadedMask()` 送信完了時も、送信前と同じ `targetKey` のときだけ `i2iState` へ書き戻す。
- **マスクの自動持ち越しはしない**
  - 同じサイズの結果へマスクを自動で引き継ぐと「見えない古いマスクで実行」の事故が起きるため、結果画像は空マスクで開き **「前のマスクを再利用」** ボタン（1b）で明示的に復元する。
- **ショートカットの衝突回避（`static/js/views/keys.js` 参照）**
  - 既存の **元画像比較 = `B` 長押し**、**Inpaint パン移動 = `Space` ドラッグ**、**Inpaint ブラシ = `B`** を維持する。
  - 新設ショートカット（`←/→` 履歴移動、`R` やり直し）は、テキスト入力中・ダイアログ表示中・XYZ 表表示中・**Inpaint マスク編集中** を除外する。
- **グリッド表示・XYZ 表表示中の扱い**
  - バッチグリッド（`bGridOn`）や XYZ ライブ表（`#xyStage` 表示中）は単一画像が選ばれていないため「対象なし」扱いとし、生成をブロックする。
- **ステージ上部バーの整理**
  - 既存の `#inpBar` / `#opBar` / `#baBar` と重なりすぎないよう、I2I 系共通の薄いソースバー `#i2iStageBar` を 1 本にまとめる（`txt2img` では非表示）。

---

## 3. フェーズ構成と進捗

- **作業ブランチ**: `feature/i2i-stage-input`（`dev` から作成）
- **マージ方針**: 1a 単体では Inpaint 実行後に結果へ切り替わるとマスクが消えて再試行しづらい一時的な退行があるため、**1a は `dev` にマージせず、同一ブランチ上で 1b まで実装してから `dev` へマージする**。

### ステップ 1a：実装済み（コードレビュー指摘対応完了）

**実装内容**
- 表示中の画像＝処理対象の統一（`syncTargetFromStage()`, `getActiveTargetStatus()`, `ensureActiveInputId()`）
- 履歴・ギャラリー画像の遅延登録＋フロントキャッシュ＋404 自動リトライ（`routes/generate.py` の 400/404 分離含む）
- 外部画像の即時登録＋中央ステージ表示＋「閉じる」ボタン
- キュー投入時点でのスナップショット確定、`ensureUploadedMask()` の対象一致ガード、未送信編集（`hasUnsentStageEdit()`）のバックグラウンド結果上書き防止
- ステージ上部ソースバー（`#i2iStageBar`）、空ステージのクリックファイル選択化（`#stageEmpty` / `#inpEmptyNote` / `#opEmptyNote`）
- 右パネル `#i2iCard` の簡素化（サムネ枠・旧ボタン削除、`ADetailer` 単体モードでは `#i2iCard` 非表示）＋生成ボタン直上の対象チップ（`#i2iTargetChip`）
- バッチグリッド・XYZ 表表示中の「対象なし」扱い
- `ja.json` / `en.json` 文言追加

**変更済みファイル（12 ファイル）**
- Backend: `routes/generate.py`
- Frontend JS: `static/js/studio/i2i-canvas.js`, `static/js/studio/stage.js`, `static/js/studio/outpaint.js`, `static/js/studio/queue.js`, `static/js/studio/xyplot.js`, `static/js/studio/png-info.js`, `static/js/core/menus.js`
- HTML / CSS / i18n: `static/index.html`, `static/css/i2i-ad.css`, `static/i18n/ja.json`, `static/i18n/en.json`

**1a 時点の一時制約（1b で解消）**
- 外部画像を表示したあとに別履歴をクリックすると、その外部画像には戻れない。
- Inpaint 実行後に結果が表示されるとマスクが初期化され、元画像に戻っても復元されない。

---

### ステップ 1b：実装済み

**実装内容**
1. **外部画像の履歴「読込」アイテム化（`Ctrl+V`・ハッシュ重複判定）**
   - ファイル選択・D&D・`Ctrl+V` で読み込んだ画像を `appState.history` の先頭へ「読込」アイテム（`imported: true`, `importHash`, `importNo`）として追加（フィルムストリップに点線枠＋📥バッジ表示。実体は `.cache/inputs/` のみ、`output_dir` には書かない）。
   - SHA-256（非 Secure Context 時は 64bit フォールバック）で重複判定し、同一画像は新規追加せず既存アイテムを選択・先頭移動（キャッシュ切れ時は自動再アップロード）。
   - 外部画像の `targetKey` をハッシュ基準（`imp:<hash>`）に統一し、再読込や履歴復帰時も下書きが引き継がれるようにした。
   - `Ctrl+V` 対応（I2I 系モード中かつ PNG Info 非表示時。テキスト入力欄にフォーカスがありクリップボードにテキストがある場合は横取りしない）。
   - 外部画像の右クリックメニュー（I2I/Outpaint/ADetailer/Upscale 送り・PNG Info プロンプト/設定読込・履歴から外す）および「閉じる」ボタンの履歴除外対応。
   - 生成ジョブ ID 経由で結果履歴アイテムへ派生元（`origin`）を紐づけ、`#i2iStageBar` に派生元チップ（`← 読込 #N` / `← ファイル名`）を表示してワンクリックで元画像へ戻せるようにした。
2. **画像ごとの下書き保持（マスク＆Outpaint 枠の LRU）**
   - `targetKey` 単位の LRU Map（最大 20 件）に Inpaint マスク（オフスクリーン `Canvas`・直近 5 手の Undo スタック・`maskId`/`maskDirty`/`editDirty`）と Outpaint 拡張枠（`pads`/`editDirty`）を保持。
   - `syncTargetFromStage()` の対象切替時に自動退避・自動復元。一時保存→通常保存の昇格時（`migrateTargetKey`）も下書きとキャッシュを引き継ぐ。
   - 下書きのある画像は左フィルムストリップのサムネ右下にバッジ（`塗` / `枠`）を表示。
   - マスク全消去（`clearMaskCanvas`）に確認ダイアログ（`askConfirm`）を挿入。
3. **「↻ 同じ入力でやり直す」「元画像に戻す」「前のマスクを再利用」「プロンプト読込」**
   - **↻ 同じ入力でやり直す**: 結果画像表示時に `#i2iStageBar`（`txt2img` モード時は `#baBar`）へ表示し、元入力（と当時のマスク／Outpaint 枠）に対して現在の設定で再実行。キャッシュ切れ（404）時はギャラリー画像なら `/api/inputs/from-gallery`、外部画像ならメモリ LRU キャッシュから自動再登録して 1 回リトライ（再登録不可時は分かりやすいエラー通知）。
   - **元画像に戻す**: `#baBar`（および `#i2iStageBar` の派生元チップ）から元画像へ戻り、LRU 下書きを復元した状態で再編集可能。
   - **前のマスクを再利用**: `#inpBar` に配置（直前に使用したマスクがある場合のみ表示）。1 クリックで同サイズ復元／異サイズ時は自動リサイズ適用（Undo 対応）。
   - **プロンプト読込チップ**: 外部画像（PNG Info 抽出）や履歴画像にプロンプト情報がある場合のみ `#i2iStageBar` にチップを表示し、押したときだけプロンプト欄へ反映（自動反映はしない）。

**変更ファイル（1b）**
- Backend: `routes/inputs_ad.py`（`HEAD /api/inputs/{input_id}` 追加）
- Frontend JS: `static/js/studio/form.js`, `static/js/studio/i2i-canvas.js`, `static/js/studio/stage.js`, `static/js/studio/outpaint.js`, `static/js/studio/queue.js`, `static/js/studio/png-info.js`, `static/js/core/menus.js`
- HTML / CSS / i18n: `static/index.html`, `static/css/i2i-ad.css`, `static/css/studio.css`, `static/i18n/ja.json`, `static/i18n/en.json`

---

### ステップ 2：実装済み

- **スタジオ内ギャラリーピッカー（モーダル）**: `static/js/studio/gallery-picker.js` と `dialog#gpDlg` を追加。`#i2iStageBar`（および空ステージ）からスタジオを離れず「すべて／保存済み／一時保存」切替・プロンプト/シード検索・日付/モデル絞り込み・ページング読込ができ、ダブルクリック（または決定ボタン）で中央ステージに表示＝対象にセット。
- **出力サイズ差分の見える化**: `img2img` / `Inpaint` カードに `#i2iSizePreview` を追加し、`cropstitch.compute_target_size` と同じ計算で `出力 W×H（入力と同じ / 入力から ×N）` を事前表示（`custom` 時は幅・高さフォーム変更にも即連動）。単体 `Upscale` の `#upPreview` も最終サイズと実効倍率を並べて表示。
- **キュー一覧の対象サムネ**: `jobs.py` の `enqueue_pipeline` / `summary` で `input_thumb`（`/api/othumb/`・`/api/tthumb/`・`/api/inputs/{id}/thumb`）を返し、`queue.js` の `#qList` に 34×34px の小サムネを表示。

> ※ 履歴サムネの D&D（クリックで即切り替わるため不要、将来補助入力スロット追加時に再検討）およびスタジオ本体の `←/→`・`R` ショートカット（誤爆防止のため見送り）はステップ 2 から除外。

---

### ステップ 3：応用機能

- **ADetailer 実行前検出プレビュー**: CPU で YOLO（＋任意で SAM 2.1）を走らせ、検出枠／マスクを中央ステージに重ねて事前確認できるようにする（VRAM 消費ゼロ）。

---

## 4. 検証チェックリスト

各ステップ完了時に必ず確認すること：

1. **JS 構文チェック**: 変更した `.js` を一時ディレクトリへ `.mjs` としてコピーして `node --check`（AGENTS.md ルール）。
2. **Python 静的チェック**: `uv run ruff check --select F .`（および Python 変更時は `uv run python -m pytest`）。
3. **i18n / DOM ID 整合性**: 追加した `t(...)` / `data-i18n*` キーが `static/i18n/ja.json` と `en.json` の両方にあること、`$('<id>')` が `static/index.html` に存在すること。
4. **実画面の動作確認**:
   - 履歴切替・タブ切替で `/api/inputs/from-gallery` が実行時まで呼ばれないこと
   - キュー投入直後に別履歴をクリックしても、投入済みジョブの入力画像・マスクが変わらないこと
   - 外部画像の読込・重複貼付・履歴復帰・下書き復元（1b）
   - ステージ上部バーが `#inpBar` / `#opBar` / `#baBar` と同時に出たときの見た目・縦幅
