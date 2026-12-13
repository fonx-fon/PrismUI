# 今後の開発方針・ロードマップ

> いつ読むか: 次に何を作るか考えるとき、機能を作り終えて項目の状態を更新するとき。

## 予定している機能・検討事項
- [ ] **エンジン導入（ComfyUI / Forge Neo を PrismUI から入れる・起動管理）**: 設計は `docs/engine-install.md`。P1 のうち uv の `.tools/uv` への統一と実機での確認（11 章）は済み。導入・起動管理の実装（P1-3）も済み（かんたん設定の「PrismUI で入れる」と設定の ComfyUI / Forge Neo 各欄）。P2 のうち PrismUI と一緒に起動する（14・15 章）も済み。残りは P2 の更新・フォルダを動かしたときの修復。リリースでは入口を閉じている（`config.json` の `engine_install`。16 章）
- [ ] **本体の `app/` への分離・アプリ内アップデート**: 設計は `docs/self-update.md`。上書き展開で残る古いファイルを起動時に片付け、アプリ内では `app/` を丸ごと入れ替える。分離・片付け・アップデートと、Python のフォルダ整理（`fix/py-packages`。直下の `.py` をパッケージに分ける）を同じ版で出す。P1（本体の `app/` への移動・`paths.py`・`start.bat`）は `feature/split-app-dir`、P2（片付けの一覧・起動時の片付け・利用者の `workflows/`）は `feature/obsolete-cleanup`、P3（アプリ内アップデート）は `feature/self-update`。残りは P1〜P3 をまとめた版のリリース
- [x] **リリースノートを画面に出す**: 設計は `docs/self-update.md` 6.1.1。「更新する」の確認ダイアログと設定の「変更点を見る」（`feature/update-notes`）、更新のあとの最初の起動でステータスバーから今の版のノートを開く（`feature/update-notes-after-update`）
- [x] **設定画面の整理**: 項目が増えた設定画面を役割別（基本: 全般・画像の保存 / 素材・モデル: モデル・フォルダ・タグ補完 / バックエンド: ComfyUI・Forge Neo・LLM・VRAM・自動起動）に再編成し、ComfyUI / Forge Neo ごとに使う/使わない・外部連携/PrismUI管理・起動/停止・ログを統合。ステータスバーのシステムポップアップにも管理エンジンの起動・停止ボタンを配置済み
- [ ] **LoRA キャラシート**: キャラ LoRA のサンプルのプロンプトを「LoRA の共通部分・キャラの特徴・衣装」に分けた下書きを作り（LLM で分け、材料にないタグは入れない）、直して辞書の親子として保存する。設計は `docs/lora-sheet.md`。材料（版・トリガーワード・説明文・サンプル）をまとめて LLM に渡して分け、答えを材料と照らす形で作業中（`feature/lora-sheet-p1`）。手元のモデル（Ollama）での試しが残り
- [ ] **LLM タブ（Ollama 連携）**: タグ→自然文変換して「生成に送る」（Anima 向け）
- [x] **アップスケール / Hires.fix（Phase 1・2）**: ハブ主導の Pixel Upscale（Lanczos / バックエンド超解像モデル）＋ 独立 2nd pass img2img、単体 Upscale モード実装済み（Phase 3: Tiled アップスケールは今後拡張予定）
- [ ] **プロンプト管理（素材）の強化**: 分類ごとの排他入れ替え（「1つだけ」分類）、総当たり組み合わせ生成、LLM によるワイルドカード生成
- [x] **辞書の親子**: `$ミク/服装1` で親（LoRA・トリガー・特徴）と子（服装）を展開し、親は 1 つのプロンプトに 1 回だけ入れる（3 段まで）。補完（`$ミク/` で子だけ）・ツリー（入れ子・空の親の印・＋ 子を足す）・編集画面（名前は自分の段だけ・分類は親と同じ・祖先の中身を上に出す）も親子に合わせた。設計は `docs/dict-hierarchy.md`。LoRA キャラシートはこの上に載せる
- [ ] **リージョナルプロンプト**: Regional Prompter 互換の記法サポート
- [ ] **モデルごとの設定記憶**: チェックポイントごとに使用する VAE を自動記憶
- [x] **Clip skip**: SDXL プロファイルで指定できる（Anima は Text Encoder が CLIP ではないので出さない）。数え方は A1111 と同じ（1 = 最後の層）で、PNG には 1 以外のときだけ `Clip skip: N` と書く。Forge Neo は `CLIP_stop_at_last_layers`（生成のあとも戻らないので毎回送る）、ComfyUI は 2 以上のとき `CLIPSetLastLayer(-N)` を LoRA の後ろに挟む。同じシードで試すと、SDXL は両方とも 1 と 2 が同じ絵になり（もともと最後から 2 番目の層を使う）、ComfyUI に -1 を挟むと真っ黒になった。XYZ Plot の軸・ADetailer のユニットごとの値は未対応
