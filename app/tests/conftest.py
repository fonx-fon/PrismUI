import pytest

from prompt import promptexpand as pe


@pytest.fixture(autouse=True)
def _no_sheet_file():
    # キャラシートは使っていない状態から始める（利用者の userdata/lora_sheets.json に左右されないように）。
    # シートを使うテストは pe.use_sheet_file でファイルを教える
    pe.use_sheet_file(None)
    yield
    pe.use_sheet_file(None)
