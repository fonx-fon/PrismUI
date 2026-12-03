# data/ の出典

## tags_ac.json.gz

タグ補完の同梱版（英字のみ）。次のデータセットから作成しています。

- [qdlabs/danbooru-tags](https://huggingface.co/datasets/qdlabs/danbooru-tags)（Apache License 2.0。全文は `LICENSE-Apache-2.0.txt`）
  - 使用したファイル: `tags.parquet`（2025-09-02 版）
  - 変更点: 廃止タグと投稿数50未満のタグを除き、カテゴリ 0/3/4/5 のタグ名・投稿数・カテゴリだけを JSON に変換

作り直すとき: `python tagdb.py bundle <tags.parquet> <データの日付>`

## 設定の「タグ一覧を更新」で取得するもの（同梱していません）

各自の PC が Hugging Face から直接ダウンロードし、`.cache/tagsrc/` に保存します。

- [qdlabs/danbooru-tags](https://huggingface.co/datasets/qdlabs/danbooru-tags) の `tags.parquet`
- [newtextdoc1111/danbooru-tag-csv](https://huggingface.co/datasets/newtextdoc1111/danbooru-tag-csv) の `danbooru_tags.csv`（日本語などの別名）
