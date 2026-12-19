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
    # @シート名/* の /* はコメントの始まりにしない（本文の @ は書き換えない）
    assert pe.strip_comments("@s0/*, 1girl // memo").rstrip() == "@s0/*, 1girl"
    assert savename._prompt_words("@s0, @artist, 1girl") == "@artist 1girl"
    # シートがないときは何も変えない
    _use_sheets(tmp_path, 0)
    assert pe.legacy_sheet("@s0") == "@s0"


def _two_profiles(tmp_path):
    # sdxl にだけシート「エマ」（衣装 2 つ）、anima にだけシート「alisa」
    p = tmp_path / "sheets.json"
    p.write_text(json.dumps({"sheets": [
        {"name": "エマ", "profile": "sdxl", "lora_stem": "", "chars": [
            {"name": "エマ", "content": "", "outfits": [{"name": "忍者", "content": "ninja"}, {"name": "制服", "content": "uniform"}]}]},
        {"name": "alisa", "profile": "anima", "lora_stem": "", "chars": [
            {"name": "alisa", "content": "", "outfits": [{"name": "既定", "content": "silver hair"}]}]},
    ]}, ensure_ascii=False), encoding="utf-8")
    pe.use_sheet_file(p)
    return p


def test_legacy_reads_only_current_profile_sheets(tmp_path):
    p = _two_profiles(tmp_path)
    st_anima = pe.Store(tmp_path / "dict.json", None, p, profile="anima")
    st_sdxl = pe.Store(tmp_path / "dict.json", None, p, profile="sdxl")
    # anima では sdxl にしかない名前の @エマ は絵師タグなどのまま（% に化けない・注意も出ない）
    assert pe.expand("@エマ, 1girl", st_anima) == ("@エマ, 1girl", [])
    assert pe.expand("@alisa/既定, 1girl", st_anima) == ("silver hair, 1girl", [])
    assert pe.expand("@エマ/忍者, 1girl", st_sdxl) == ("ninja, 1girl", [])


def test_strip_comments_keeps_at(tmp_path):
    _two_profiles(tmp_path)
    # 本文の @ は書き換えない（@シート名/* の /* はコメントにしない）
    assert pe.strip_comments("@エマ/*, 1girl // memo").rstrip() == "@エマ/*, 1girl"
    assert pe.strip_comments("@artist /* memo */ 1girl").split() == ["@artist", "1girl"]


def test_legacy_pick_from_wildcards_and_dict(tmp_path):
    p = _two_profiles(tmp_path)
    wc = tmp_path / "wc"
    wc.mkdir()
    (wc / "set.yaml").write_text("pick:\n  - '@エマ/*'\n", encoding="utf-8")
    (wc / "line.txt").write_text("@エマ/*\n", encoding="utf-8")
    d = tmp_path / "dict.json"
    d.write_text(json.dumps([{"name": "e", "content": "@エマ/*"}], ensure_ascii=False), encoding="utf-8")
    st = pe.Store(d, wc, p, profile="sdxl")
    for src in ("__pick__ 1girl", "__line__ 1girl", "$e 1girl"):
        out, w = pe.expand(src, st)
        assert out in ("ninja 1girl", "uniform 1girl"), (src, out)
        assert w == []


def test_llm_keeps_legacy_sheet_text(tmp_path):
    _two_profiles(tmp_path)
    t, toks = llm.mask("@エマ/忍者, @artist, 1girl")
    assert toks == ["@エマ/忍者"] and "@artist" in t
    assert llm.unmask(t, toks)[0] == "@エマ/忍者, @artist, 1girl"
    assert llm.unmask("[[0]] 1girl", ["@エマ/*"])[0] == "@エマ/*,  1girl"
    assert [i["text"] for i in llm.split_items("@エマ/*, x */, 1girl")] == ["@エマ/*", "x */", "1girl"]


def test_legacy_pick_then_comment_keeps_following_word(tmp_path):
    # @シート名/* のすぐ後ろのコメントを取り除いても、続く語が /* のコメントに飲まれない
    p = _two_profiles(tmp_path)
    assert pe.PICK_SEP in pe.strip_comments("@エマ/* /* memo */ 1girl")
    wc = tmp_path / "wc"
    wc.mkdir()
    (wc / "line.txt").write_text("@エマ/* /* memo */ 1girl\n", encoding="utf-8")
    st = pe.Store(tmp_path / "dict.json", wc, p, profile="sdxl")
    out, w = pe.expand("__line__", st)
    assert out.split()[-1] == "1girl" and out.split()[0] in ("ninja", "uniform") and w == []
    assert savename._prompt_words("@エマ/* /* memo */ 1girl") == "1girl"
