# キャラシートを使っていない（シートが 1 つもない）ときは、@ をただの文字として今までどおりに扱う
import json

from gen import savename
from prompt import llm
from prompt import promptexpand as pe


def _use_sheets(tmp_path, n):
    p = tmp_path / "sheets.json"
    p.write_text(json.dumps({"sheets": [{"name": f"s{i}", "lora": "", "chars": []} for i in range(n)]}), encoding="utf-8")
    pe.use_sheet_file(p)


def test_savename_keeps_at_words_without_sheets(tmp_path):
    assert savename._prompt_words("@artist, 1girl, smile") == "@artist 1girl smile"
    _use_sheets(tmp_path, 1)
    assert savename._prompt_words("@artist, 1girl, smile") == "1girl smile"


def test_llm_mask_and_split_without_sheets(tmp_path):
    t, toks = llm.mask("@foo(red dress), 1girl")
    assert t == "@foo(red dress), 1girl" and toks == []
    assert llm.unmask("@foo/* bar", [])[0] == "@foo/* bar"
    assert [i["text"] for i in llm.split_items("@artist/*, old */, 1girl")] == ["@artist/*, old */", "1girl"]
    _use_sheets(tmp_path, 1)
    t, toks = llm.mask("@foo(red dress), 1girl")
    assert toks == ["@foo(red dress)"]
    assert [i["text"] for i in llm.split_items("@artist/*, old */, 1girl")] == ["@artist/*", "old */", "1girl"]


def test_empty_sheet_file_is_off(tmp_path):
    _use_sheets(tmp_path, 0)
    assert not pe.sheets_on()
    assert not pe.has_dynamic("@artist")
