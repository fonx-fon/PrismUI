# LoRA シートを使っていない（シートが 1 つもない）ときは、% をただの文字として今までどおりに扱う。
# シートの記号は % で、@ はシートを使っていても Anima の絵師タグなどのただの文字。
# 前の書き方の @シート名 は、シート名と一致するときだけ %シート名 として読む
import json

from gen import savename
from prompt import llm
from prompt import promptexpand as pe


def _use_sheets(tmp_path, n):
    p = tmp_path / "sheets.json"
    p.write_text(json.dumps({"sheets": [{"name": f"s{i}", "lora": "", "chars": []} for i in range(n)]}), encoding="utf-8")
    pe.use_sheet_file(p)


def test_savename_keeps_pct_words_without_sheets(tmp_path):
    assert savename._prompt_words("%artist, 1girl, smile") == "%artist 1girl smile"
    _use_sheets(tmp_path, 1)
    assert savename._prompt_words("%artist, 1girl, smile") == "1girl smile"


def test_llm_mask_and_split_without_sheets(tmp_path):
    t, toks = llm.mask("%foo(red dress), 1girl")
    assert t == "%foo(red dress), 1girl" and toks == []
    assert llm.unmask("%foo/* bar", [])[0] == "%foo/* bar"
    assert [i["text"] for i in llm.split_items("%artist/*, old */, 1girl")] == ["%artist/*, old */", "1girl"]
    _use_sheets(tmp_path, 1)
    t, toks = llm.mask("%foo(red dress), 1girl")
    assert toks == ["%foo(red dress)"]
    assert [i["text"] for i in llm.split_items("%artist/*, old */, 1girl")] == ["%artist/*", "old */", "1girl"]


def test_empty_sheet_file_is_off(tmp_path):
    _use_sheets(tmp_path, 0)
    assert not pe.sheets_on()
    assert not pe.has_dynamic("%artist")


def test_at_is_plain_text_with_sheets(tmp_path):
    # Anima の絵師タグ（@絵師名）は、シートを使っていてもただの文字
    _use_sheets(tmp_path, 1)
    assert savename._prompt_words("@artist, 1girl") == "@artist 1girl"
    assert not pe.has_dynamic("@artist, 1girl")
    st = pe.Store(tmp_path / "dict.json", None, tmp_path / "sheets.json")
    assert pe.expand("@artist (style), 1girl", st) == ("@artist (style), 1girl", [])
    t, toks = llm.mask("@artist, 1girl")
    assert toks == [] and t == "@artist, 1girl"
    assert [i["text"] for i in llm.split_items("@artist/* old */, 1girl")] == ["@artist/* old */", "1girl"]


def test_pct_inside_word_is_not_sheet(tmp_path):
    _use_sheets(tmp_path, 1)
    assert not pe.has_dynamic("100%_orange_juice")
    assert pe.strip_comments("100%s0") == "100%s0"


def test_legacy_at_sheet_name_reads_as_pct(tmp_path):
    _use_sheets(tmp_path, 2)
    assert pe.legacy_sheet("@s0/*, @s1:0.8, @artist, x@s0") == "%s0/*, %s1:0.8, @artist, x@s0"
    assert pe.has_dynamic("@s1")
    # @シート名/* の /* はコメントの始まりにしない（位置もずれない）
    assert pe.strip_comments("@s0/*, 1girl // memo").rstrip() == "%s0/*, 1girl"
    assert savename._prompt_words("@s0, @artist, 1girl") == "@artist 1girl"
    # シートがないときは何も変えない
    _use_sheets(tmp_path, 0)
    assert pe.legacy_sheet("@s0") == "@s0"
