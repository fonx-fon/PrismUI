"""PrismUI のフォルダの場所（docs/self-update.md 3.1）

- APP_DIR: 本体（PrismUI/app）。同梱のファイル（static・workflows・data・scripts・engines.json など）
- ROOT: PrismUI フォルダ（APP_DIR の 1 つ上）。利用者のもの（userdata・.cache・logs・.tools・engines・models・.venv）

ほかのモジュールから最初に読まれるので、ここではほかの本体モジュールを import しない。
パスはカレントフォルダに頼らず、必ずここから組み立てる。
"""
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
ROOT = APP_DIR.parent
