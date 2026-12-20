import json
import random
import re

import pytest

from prompt import promptexpand as pe


@pytest.fixture
def store(tmp_path):
    wc = tmp_path / "wildcards"
    (wc / "chara").mkdir(parents=True)
    (wc / "hair.txt").write_text("# comment\nblack hair\n\nred hair // memo\n", encoding="utf-8")
    (wc / "chara" / "a.txt").write_text("alice\n", encoding="utf-8")
    (wc / "chara" / "b.txt").write_text("bob\n", encoding="utf-8")
    (wc / "set.yaml").write_text("color:\n  warm: [red, orange]\n  cold: [blue]\n", encoding="utf-8")
    d = tmp_path / "dict.json"
    d.write_text(json.dumps({"entries": [
        {"name": "q", "content": "masterpiece, best quality"},
        {"name": "nest", "content": "$q, __hair__"},
    ]}), encoding="utf-8")
    return pe.Store(d, wc)


def test_strip_comments_line_and_block():
    assert pe.strip_comments("a, // x\nb") == "a,\nb"
    assert pe.strip_comments("a /* x\ny */ b") == "a  b"


def test_strip_comments_drops_whole_comment_lines():
    assert pe.strip_comments("a\n  // only comment\nb") == "a\nb"


def test_strip_comments_unclosed_block_runs_to_end():
    assert pe.strip_comments("a /* never closed\nb") == "a "


def test_wildcards_txt_and_yaml(store):
    wc = store.wildcards()
    assert wc["hair"]["lines"] == ["black hair", "red hair"]
    assert wc["chara/a"]["lines"] == ["alice"]
    assert wc["color/warm"]["lines"] == ["red", "orange"]
    assert wc["color/warm"]["editable"] is False


def test_expand_dict_and_nested(store):
    text, warns = pe.expand("$nest, solo", store, random.Random(0))
    assert text.startswith("masterpiece, best quality, ")
    assert text.split(", ")[2] in ("black hair", "red hair")
    assert warns == []


def test_expand_folder_glob(store):
    seen = {pe.expand("__chara/*__", store, random.Random(i))[0] for i in range(30)}
    assert seen == {"alice", "bob"}


def test_expand_unknown_keeps_text_and_warns(store):
    text, warns = pe.expand("$nope, __missing__", store, random.Random(0))
    assert text == "$nope, __missing__"
    assert len(warns) == 2


def test_variants_count_and_separator(store):
    text, _ = pe.expand("{2$$ and $$a|b|c}", store, random.Random(1))
    parts = text.split(" and ")
    assert len(parts) == 2 and len(set(parts)) == 2 and set(parts) <= {"a", "b", "c"}


class _Edge(random.Random):
    """uniform が範囲の端を返す乱数"""
    def __init__(self, at):
        super().__init__(0)
        self.at = at

    def uniform(self, a, b):
        return a if self.at == "low" else b


@pytest.mark.parametrize("at", ["low", "high"])
def test_variants_weight_zero_never_chosen(store, at):
    assert pe.expand("{0::x|1::y|0::z}", store, _Edge(at))[0] == "y"


def test_expand_cleans_commas(store):
    assert pe.expand("a, {|}, , b,", store, random.Random(0))[0] == "a, b"


def test_self_reference_stops_with_warning(tmp_path):
    d = tmp_path / "dict.json"
    d.write_text(json.dumps([{"name": "loop", "content": "x $loop"}]), encoding="utf-8")
    _text, warns = pe.expand("$loop", pe.Store(d, None), random.Random(0))
    assert len(warns) == 1


def test_refs_of_ignores_comments():
    assert pe.refs_of("$a, __b__ // $c __d__") == (["a"], ["b"])


def test_has_dynamic():
    assert not pe.has_dynamic("1girl, solo")
    assert pe.has_dynamic("{a|b}")


@pytest.mark.parametrize("name", ["../x", "/abs/path", "a/../../x"])
def test_wildcard_path_rejects_outside(store, name):
    with pytest.raises(ValueError):
        store.wildcard_path(name)


def test_wildcard_path_allows_subfolder(store):
    assert store.wildcard_path("chara/a") == store.wildcard_dir / "chara" / "a.txt"


def test_folder_wildcard_is_not_a_comment():
    # __chara/*__ の /* をコメントの始まりと取り違えない
    assert not pe.has_comments("__chara/*__, solo")
    assert pe.strip_comments("__chara/*__, solo /* x */") == "__chara/*__, solo "
    assert pe.refs_of("__chara/*__ // __x__") == ([], ["chara/*"])


@pytest.mark.parametrize("text, kept", [
    ("o__o/*memo*/__hair__", "o__o__hair__"),     # __ の後ろに空白なしでコメントが続いても、コメントは消える
    ("a__//__hair__", "a__"),
    ("__/*comment*/__, solo", "____, solo"),
])
def test_comment_symbols_are_not_part_of_wildcard_names(text, kept):
    assert pe.has_comments(text)
    assert pe.strip_comments(text) == kept


def test_expand_folder_wildcard_with_comments(store):
    for i in range(10):
        text, warns = pe.expand("{__chara/*__|carol}, solo /* memo */ // __chara/*__", store, random.Random(i))
        assert text.split(", ")[0] in ("alice", "bob", "carol")
        assert text.endswith("solo") and warns == []
    assert pe.expand("/* __chara/*__ */ solo", store)[0] == "solo"


def test_unicode_folder_wildcard_is_not_a_comment():
    # 画面側（highlight.js）と同じく、各国の文字のフォルダ名もワイルドカードとして読む
    assert not pe.has_comments("__café/*__, solo")


@pytest.mark.parametrize("name", ["*/*", "chara*/*", "chara/*"])
def test_star_in_folder_part_is_still_a_wildcard(name):
    text = f"__{name}__, solo /* x */"
    assert pe.strip_comments(text) == f"__{name}__, solo "
    assert pe.refs_of(text) == ([], [name])


# ---------- 辞書の親子（docs/dict-hierarchy.md 2 章の例） ----------
@pytest.fixture
def family(tmp_path):
    d = tmp_path / "dict.json"
    d.write_text(json.dumps({"entries": [
        {"name": "ミク", "content": "<lora:miku:0.8>, miku, aqua hair"},
        {"name": "ミク/服装1", "content": "school uniform"},
        {"name": "ミク/服装2", "content": "white dress"},
        {"name": "ミク/髪飾り", "content": "hair ribbon"},
        {"name": "セット", "content": "$ミク/服装1"},
        {"name": "hoge", "content": "<lora:hoge:0.8>"},
        {"name": "hoge/A", "content": "chara_a"},
        {"name": "hoge/A/私服", "content": "casual"},
        {"name": "hoge/B", "content": "chara_b"},
        {"name": "空", "content": ""},
        {"name": "空/子", "content": "child"},
        {"name": "q", "content": "masterpiece"},
    ]}), encoding="utf-8")
    return pe.Store(d, None)


PARENT = "<lora:miku:0.8>, miku, aqua hair"


@pytest.mark.parametrize("text, want", [
    ("$ミク/服装1, $ミク/髪飾り", f"{PARENT}, school uniform, hair ribbon"),
    ("$ミク/服装1, $ミク", f"{PARENT}, school uniform"),
    ("$ミク, $ミク", PARENT),
    ("$ミク", PARENT),
    ("$セット, $ミク/髪飾り", f"{PARENT}, school uniform, hair ribbon"),
    ("$hoge/A/私服", "<lora:hoge:0.8>, chara_a, casual"),
    ("$hoge/A/私服, $hoge/B", "<lora:hoge:0.8>, chara_a, casual, chara_b"),
    ("$空/子", "child"),
    ("1girl, $空/子, solo", "1girl, child, solo"),
    ("$q, $q", "masterpiece, masterpiece"),  # 親子でない辞書は今のまま
])
def test_dict_family_expands_parent_once(family, text, want):
    text, warns = pe.expand(text, family, random.Random(0))
    assert text == want and warns == []


def test_dict_family_unchosen_branch_does_not_use_parent(family):
    seen = set()
    for i in range(30):
        text, warns = pe.expand("{$ミク/服装1|$ミク/服装2}, $ミク/髪飾り", family, random.Random(i))
        assert warns == []
        assert text in (f"{PARENT}, school uniform, hair ribbon", f"{PARENT}, white dress, hair ribbon")
        seen.add(text)
    assert len(seen) == 2


def test_dict_family_child_content_naming_parent(tmp_path):
    d = tmp_path / "dict.json"
    d.write_text(json.dumps([
        {"name": "p", "content": "P, $p/c"},   # 親の中身に自分の子が書いてあっても止まる（親は 1 回だけ）
        {"name": "p/c", "content": "$p, C"},
    ]), encoding="utf-8")
    text, warns = pe.expand("$p/c", pe.Store(d, None), random.Random(0))
    assert text == "P, C, C" and warns == []


def test_dict_family_empty_parent_in_weight(family):
    assert pe.expand("($空/子:1.2)", family)[0] == "(child:1.2)"


def test_dict_family_missing_child_warns(family):
    text, warns = pe.expand("$ミク/服装9", family)
    assert text == "$ミク/服装9" and len(warns) == 1


@pytest.mark.parametrize("text, names", [
    ("$a/b/c, x", ["a/b/c"]),
    ("$ミク//メモ", ["ミク"]),
    ("$ミク/*メモ*/", ["ミク"]),
    ("$ミク/", ["ミク"]),
])
def test_dict_name_with_slashes(text, names):
    assert [m.group(1) for m in pe.DICT_RE.finditer(text)] == names


def _store(tmp_path, entries):
    d = tmp_path / "dict.json"
    d.write_text(json.dumps([{"name": k, "content": v} for k, v in entries.items()]), encoding="utf-8")
    return pe.Store(d, None)


@pytest.mark.parametrize("entries, text, want", [
    # 親の中身に別の親子があっても、展開し終わった並びで親が最初に出たところに入る
    ({"A": "$B/x", "A/c": "c", "B": "B", "B/x": "x", "B/y": "y"}, "$A/c, $B/y", "B, x, c, y"),
    # 親の中身に自分の子があるとき、親の中身は親を書いたところに入る
    ({"A": "$A/B", "A/B": "B_body", "A/B/x": "x"}, "$A, other, $A/B/x", "B_body, other, x"),
])
def test_dict_family_parent_with_dynamic_content(tmp_path, entries, text, want):
    assert pe.expand(text, _store(tmp_path, entries), random.Random(0)) == (want, [])


@pytest.mark.parametrize("entries, text, want", [
    # 親の中身の末尾の // が、後ろに続く子の中身を巻き込まない
    ({"ミク": "<lora:miku:0.8>, miku\n// old_tag", "ミク/服装1": "<lora:u:0.7>, school uniform"}, "$ミク/服装1",
     "<lora:miku:0.8>, miku, <lora:u:0.7>, school uniform"),
    # 親子でない辞書でも同じ
    ({"q": "best\n// old"}, "$q, cat", "best, cat"),
])
def test_dict_content_trailing_comment(tmp_path, entries, text, want):
    assert pe.expand(text, _store(tmp_path, entries), random.Random(0)) == (want, [])


def test_private_use_marker_in_input_is_ignored(tmp_path):
    assert pe.expand("a \ue00099\ue001 b, \ue0000\ue001c", _store(tmp_path, {}), random.Random(0)) == ("a b, c", [])


# ---------- $親/* （すぐ下の子のどれか 1 つ） ----------
MIKU_KIDS = ["school uniform", "white dress", "hair ribbon"]


@pytest.mark.parametrize("text, tail", [
    ("$ミク/*", ""),
    ("$ミク/*, $q", ", masterpiece"),
    ("$ミク/*  , $q", ", masterpiece"),
    ("$ミク/*\t\n$q", "\nmasterpiece"),
    ("$ミク/* //コメント", ""),
    ("$ミク/*//コメント", ""),
    ("$ミク/* /* メモ */", ""),
    ("$ミク/* /* メモ */, $q", ", masterpiece"),
])
def test_dict_pick_child_forms(family, text, tail):
    for seed in range(10):
        out, warns = pe.expand(text, family, random.Random(seed))
        # カンマ・改行の前に残る空白は、ふつうの辞書と同じ扱い（ここでは比べない）
        out = re.sub(r"[ \t]+([,\n])", r"\1", out)
        assert warns == [] and out in {f"{PARENT}, {k}{tail}" for k in MIKU_KIDS}, out


def test_dict_pick_child_covers_all_and_varies(family):
    seen = {pe.expand("$ミク/*", family, random.Random(s))[0] for s in range(60)}
    assert seen == {f"{PARENT}, {k}" for k in MIKU_KIDS}


@pytest.mark.parametrize("text", [
    "{$ミク/* | $ミク/*}",
    "{$ミク/*|$ミク/*}",
    "($ミク/*:1.2)",
    "($ミク/*)",
    "[$ミク/*]",
])
def test_dict_pick_child_inside_syntax(family, text):
    out, warns = pe.expand(text, family, random.Random(1))
    assert warns == [] and "/*" not in out and "$" not in out
    assert PARENT in out and any(k in out for k in MIKU_KIDS)


def test_dict_pick_child_weight_keeps_parent_once(family):
    out, _ = pe.expand("($ミク/*:1.2), $ミク/髪飾り", family, random.Random(0))
    assert out.count("miku,") == 1 and out.startswith(f"({PARENT}, ") and out.endswith(":1.2), hair ribbon")


def test_dict_pick_child_no_grandchildren(family):
    seen = {pe.expand("$hoge/*", family, random.Random(s))[0] for s in range(40)}
    assert seen == {"<lora:hoge:0.8>, chara_a", "<lora:hoge:0.8>, chara_b"}


def test_dict_pick_child_middle_level(family):
    assert pe.expand("$hoge/A/*", family, random.Random(0)) == ("<lora:hoge:0.8>, chara_a, casual", [])


@pytest.mark.parametrize("text, want", [
    ("$ミク/* メモ */", PARENT),
    ("$ミク/*メモ*/", PARENT),
    ("$ミク/* メモ */, $q", f"{PARENT}, masterpiece"),
    ("$ミク/*x\n*/, $q", f"{PARENT}, masterpiece"),
])
def test_dict_pick_child_stays_comment(family, text, want):
    assert pe.expand(text, family, random.Random(0)) == (want, [])


def test_dict_pick_child_then_comment_on_next_line(family):
    # 1 行目の $ミク/* の /* から、次の行の */ までを 1 つのコメントにしない
    text = "$ミク/*\n/* メモ */ q"
    assert pe.strip_comments(text) == "$ミク/*\nq"
    out, warns = pe.expand("$ミク/*\n/* メモ */ $q", family, random.Random(0))
    assert warns == [] and out.endswith("\nmasterpiece") and out.split("\n")[0][len(PARENT) + 2:] in MIKU_KIDS


def test_dict_pick_child_in_dict_content(family, tmp_path):
    st = _store(tmp_path, {"p": "P", "p/a": "A", "p/b": "B", "s": "$p/* // memo"})
    assert pe.expand("$s", st, random.Random(0))[0] in ("P, A", "P, B")


@pytest.mark.parametrize("text", ["$q/*", "$なし/*, x"])
def test_dict_pick_child_without_children_warns(family, text):
    out, warns = pe.expand(text, family, random.Random(0))
    assert out.startswith(text.split(",")[0]) and len(warns) == 1


def test_dict_pick_refs_and_has_comments():
    assert pe.has_comments("$a/*, b") is False
    assert pe.has_comments("$a/* b */") is True
    assert pe.refs_of("$a/b/*, $c") == (["a/b", "c"], [])


def test_pick_refs_of():
    assert pe.pick_refs_of("$a/*, $b/c/*, $d, $e/* メモ */ // $f/*") == ["a", "b/c"]


def test_prompts_api_lists_pick_in_wildcards(tmp_path, monkeypatch):
    import asyncio
    from routes import prompts as rs
    wc = tmp_path / "wildcards"
    wc.mkdir()
    (wc / "who.txt").write_text("$hoge/*, solo\n$q\n$x/* メモ */\n", encoding="utf-8")
    st = pe.Store(tmp_path / "dict.json", wc)
    monkeypatch.setattr(rs, "pstore", lambda: st)
    monkeypatch.setattr(rs, "wildcard_root", lambda: wc)
    w = asyncio.run(rs.prompts())["wildcards"][0]
    assert w["uses_pick"] == ["hoge"] and w["uses_dict"] == ["hoge", "q", "x"]


# ---------- $親/* のすぐ後ろのコメント（R1-1） ----------
@pytest.mark.parametrize("text, tail", [
    ("$ミク/* /* メモ */ 1girl", " 1girl"),
    ("$ミク/* /* メモ */ $q", " masterpiece"),
    ("$ミク/* /* メモ */ 1girl\nsmile", " 1girl\nsmile"),
    ("$ミク/* /* m */ /* n */ 1girl", " 1girl"),
    ("$ミク/*/* メモ */1girl", "1girl"),
])
def test_dict_pick_child_then_comment_then_word(family, text, tail):
    for seed in range(5):
        out, warns = pe.expand(text, family, random.Random(seed))
        assert warns == [] and out in {f"{PARENT}, {k}{tail}" for k in MIKU_KIDS}, out


def test_dict_pick_missing_then_comment_then_word(family):
    assert pe.expand("$なし/* /* メモ */ 1girl, x", family, random.Random(0)) == (
        "$なし/* 1girl, x", [pe.tr("server.expand.notDictionary", name="なし/*")])


def test_strip_comments_marks_pick_only_when_needed():
    assert pe.strip_comments("$a/* /* m */ x") == "$a/* " + pe.PICK_SEP + " x"
    assert pe.strip_comments("$a/* /* m */, x") == "$a/* , x"
    assert pe.strip_comments("b /* m */ x") == "b  x"
    assert pe.pick_refs_of("$a/* /* m */ x") == ["a"]


def test_dict_pick_needs_boundary_before_dollar(family):
    # 各国の文字のすぐ後ろの $ は辞書と読まない（画面の highlight.js も同じ）
    assert pe.expand("あ$ミク/*, 1girl", family, random.Random(0)) == ("あ$ミク", [])


def test_pick_sep_in_input_is_ignored(family):
    assert pe.expand("a" + pe.PICK_SEP + "b", family, random.Random(0)) == ("ab", [])


# ---------- 入れたものが $親/* で終わるとき（R2-1） ----------
@pytest.mark.parametrize("text", ["$alias 1girl", "$pp 1girl", "__w__ 1girl", "{$ミク/*|$ミク/*} 1girl"])
def test_dict_pick_at_end_of_inserted_text(tmp_path, text):
    wc = tmp_path / "wc"
    wc.mkdir()
    (wc / "w.txt").write_text("$ミク/*\n", encoding="utf-8")
    d = tmp_path / "d.json"
    d.write_text(json.dumps([{"name": "ミク", "content": "P"}, {"name": "ミク/a", "content": "A"},
                             {"name": "alias", "content": "$ミク/* // memo"}, {"name": "pp", "content": "$ミク/*"},
                             {"name": "pp/c", "content": "C"}]), encoding="utf-8")
    assert pe.expand(text, pe.Store(d, wc), random.Random(0)) == ("P, A 1girl", [])


def test_dict_pick_missing_from_brace_then_word(family):
    assert pe.expand("{$なし/*} 1girl", family, random.Random(0)) == (
        "$なし/* 1girl", [pe.tr("server.expand.notDictionary", name="なし/*")])


def test_wildcard_preview_form_keeps_dict_pick(family):
    # プロンプト管理のワイルドカードの展開プレビューは、$親/* の後ろのコメントを /**/ にして送る（R2-3）
    out, warns = pe.expand("{$ミク/* /**/ 1girl|$ミク/* /**/ 1girl}", family, random.Random(0))
    assert warns == [] and out in {f"{PARENT}, {k} 1girl" for k in MIKU_KIDS}


def test_get_wildcard_lines_drop_pick_sep(tmp_path, monkeypatch):
    import asyncio
    from routes import prompts as rs
    wc = tmp_path / "wildcards"
    wc.mkdir()
    (wc / "who.txt").write_text("$hoge/* /* メモ */ 1girl\n", encoding="utf-8")
    st = pe.Store(tmp_path / "dict.json", wc)
    monkeypatch.setattr(rs, "pstore", lambda: st)
    assert st.wildcards()["who"]["lines"] == ["$hoge/* " + pe.PICK_SEP + " 1girl"]
    assert asyncio.run(rs.get_wildcard("who"))["lines"] == ["$hoge/*  1girl"]


# ---------- キャラシート（%名前 / %名前/衣装(パーツ) / %名前/*） ----------
def _sheet_store(tmp_path, sheets):
    st = pe.Store(tmp_path / "dict.json", tmp_path / "wc", tmp_path / "sheets.json")
    st.save_sheets(sheets)
    pe.use_sheet_file(st.sheet_path)   # シートを使っている状態にする
    return st


EMA_SHEET = {
    "name": "エマ",
    "lora_stem": "aizawa_ema_v2",
    "lora": "<lora:aizawa_ema_v2:0.8>",
    "memo": "",
    "chars": [
        {
            "name": "エマ",
            "content": "",
            "outfits": [
                {
                    "name": "忍者",
                    "content": "EmaNinja, streaked hair, sleeveless ninja kimono dress",
                    "choices": [
                        {
                            "name": "髪型",
                            "options": [
                                {"name": "ロング", "content": "long hair"},
                                {"name": "ボブ", "content": "bob cut"},
                            ],
                        }
                    ],
                    "toggles": [
                        {"name": "羽織", "content": "haori", "default": True},
                        {"name": "マスク", "content": "floral print ninja mask", "default": False},
                        {"name": "靴下", "content": "pantyhose", "default": True},
                        {"name": "刀", "content": "katana, katana behind back", "default": False},
                    ],
                },
                {
                    "name": "制服",
                    "content": "EmaSchool, school uniform",
                    "choices": [],
                    "toggles": [],
                },
            ],
        }
    ],
}


def test_sheet_base_outfit_and_options(tmp_path):
    st = _sheet_store(tmp_path, [EMA_SHEET])
    # 親のみ（共通特徴が空なので LoRA タグだけ）
    assert pe.expand("%エマ", st) == ("<lora:aizawa_ema_v2:0.8>", [])
    # 衣装既定フルセット（先頭の択一 + default=True のトグル）
    assert pe.expand("%エマ/忍者", st) == (
        "<lora:aizawa_ema_v2:0.8>, EmaNinja, streaked hair, sleeveless ninja kimono dress, long hair, haori, pantyhose",
        [],
    )
    # 差分指定（択一切替・+追加・-除外・+省略）
    assert pe.expand("%エマ/忍者(ボブ, +マスク, -靴下, 刀)", st) == (
        "<lora:aizawa_ema_v2:0.8>, EmaNinja, streaked hair, sleeveless ninja kimono dress, bob cut, haori, floral print ninja mask, katana, katana behind back",
        [],
    )
    # グループ指定とランダム
    out, warns = pe.expand("%エマ/忍者(髪型:ボブ, -羽織)", st)
    assert warns == [] and "bob cut" in out and "haori" not in out
    seen_hair = {pe.expand("%エマ/忍者(髪型:*)", st, random.Random(i))[0] for i in range(20)}
    assert any("long hair" in x for x in seen_hair) and any("bob cut" in x for x in seen_hair)
    seen_mask = {pe.expand("%エマ/忍者(?マスク)", st, random.Random(i))[0] for i in range(20)}
    assert any("floral print ninja mask" in x for x in seen_mask) and any("floral print ninja mask" not in x for x in seen_mask)


def test_sheet_pick_and_comment_safety(tmp_path):
    st = _sheet_store(tmp_path, [EMA_SHEET])
    got = {pe.expand("%エマ/*", st, random.Random(i))[0] for i in range(20)}
    assert any("EmaNinja" in x for x in got) and any("EmaSchool" in x for x in got)
    # /* メモ */ はコメント（%エマ + コメント）
    out, warns = pe.expand("%エマ/* メモ */ 1girl", st)
    assert warns == [] and out == "<lora:aizawa_ema_v2:0.8> 1girl"
    # %エマ/* の後ろにブロックコメントがあっても %エマ/* として読む
    out, warns = pe.expand("%エマ/* /* メモ */ 1girl", st, random.Random(0))
    assert warns == [] and out.startswith("<lora:aizawa_ema_v2:0.8>, ") and out.endswith(" 1girl")


def test_sheet_multi_char_and_lora_dedup(tmp_path):
    multi = {
        "name": "作品",
        "lora_stem": "duo",
        "lora": "<lora:duo:0.9>",
        "memo": "",
        "chars": [
            {"name": "A", "content": "char_a, red eyes", "outfits": [{"name": "制服", "content": "blazer", "choices": [], "toggles": []}]},
            {"name": "B", "content": "char_b, blue eyes", "outfits": [{"name": "私服", "content": "hoodie", "choices": [], "toggles": []}]},
        ],
    }
    st = _sheet_store(tmp_path, [multi])
    # 2 キャラ並んでも LoRA は 1 回だけ
    out, warns = pe.expand("%作品/A/制服, %作品/B/私服", st)
    assert warns == [] and out == "<lora:duo:0.9>, char_a, red eyes, blazer, char_b, blue eyes, hoodie"
    # 重み付けの括弧と衝突しない
    out, warns = pe.expand("(%作品/A/制服:1.1)", st)
    assert warns == [] and out == "(<lora:duo:0.9>, char_a, red eyes, blazer:1.1)"


def test_sheet_warnings_and_email_ignored(tmp_path):
    st = _sheet_store(tmp_path, [EMA_SHEET])
    # メールアドレス中の % はシートとして読まない
    assert pe.expand("foo%エマ", st) == ("foo%エマ", [])
    # 未定義シート・未定義オプション
    out, warns = pe.expand("%なし/服", st)
    assert out == "%なし/服" and warns == [pe.tr("server.expand.notSheet", name="なし/服")]
    out, warns = pe.expand("%エマ/忍者(謎パーツ)", st)
    assert "EmaNinja" in out and warns == [pe.tr("server.expand.unknownSheetOption", name="エマ/忍者", opt="謎パーツ")]


def test_at_is_plain_text_without_sheets(store):
    # キャラシートを使っていない（シートが 1 つもない）ときの % はただの文字。警告も出さない
    text, warns = pe.expand("1girl, %artist, %nope/x(a)", store, random.Random(0))
    assert text == "1girl, %artist, %nope/x(a)"
    assert warns == []
    # %名前/* の /* は今までどおりコメントの始まり
    assert pe.strip_comments("%artist/*, old */ 1girl") == "%artist 1girl"
    assert pe.expand("%pick/*, old */, 1girl", store, random.Random(0)) == ("%pick, 1girl", [])
    assert not pe.has_dynamic("1girl, %artist")


def test_at_is_syntax_when_sheets_exist(tmp_path):
    # シートが 1 つでもあれば % は記法（%名前/* の /* はコメントではない）
    _sheet_store(tmp_path, [EMA_SHEET])
    assert pe.has_dynamic("1girl, %artist")
    assert pe.strip_comments("%artist/*, old */ 1girl") == "%artist/*, old */ 1girl"
    # シートを全部消したら、ただの文字に戻る
    _sheet_store(tmp_path, [])
    assert not pe.has_dynamic("1girl, %artist")


def test_sheet_weight_override_and_structured_lora(tmp_path):
    # 旧形式（lora 文字列のみ）でも :0.8 / :0.8:0.6 で重みを上書きできる
    st = _sheet_store(tmp_path, [EMA_SHEET])
    assert pe.expand("%エマ:0.7", st) == ("<lora:aizawa_ema_v2:0.7>", [])
    assert pe.expand("%エマ:0.75/制服", st) == ("<lora:aizawa_ema_v2:0.75>, EmaSchool, school uniform", [])
    assert pe.expand("%エマ:0.8:0.6/忍者(ボブ, +マスク, -靴下)", st) == (
        "<lora:aizawa_ema_v2:0.8:0.6>, EmaNinja, streaked hair, sleeveless ninja kimono dress, bob cut, haori, floral print ninja mask",
        [],
    )
    # %エマ:0.65/* でも重みが引き継がれる
    out, warns = pe.expand("%エマ:0.65/*", st, random.Random(0))
    assert warns == [] and out.startswith("<lora:aizawa_ema_v2:0.65>, ")
    # 新形式（weight / clip_weight / common 特別枠）＋複数キャラで LoRA 重複防止＋最初の重み優先
    multi = {
        "name": "作品",
        "lora_stem": "duo",
        "weight": 0.9,
        "clip_weight": 0.7,
        "common": "duo_style",
        "chars": [
            {"name": "A", "content": "char_a", "outfits": [{"name": "制服", "content": "blazer", "choices": [], "toggles": []}]},
            {"name": "B", "content": "char_b", "outfits": [{"name": "私服", "content": "hoodie", "choices": [], "toggles": []}]},
        ],
    }
    st2 = _sheet_store(tmp_path, [multi])
    assert pe.expand("%作品/A/制服", st2) == ("<lora:duo:0.9:0.7>, duo_style, char_a, blazer", [])
    # 重みだけ 1 つ指定しても既定の clip_weight (0.7) を引き継ぐ
    assert pe.expand("%作品:0.6/A/制服, %作品/B/私服", st2) == (
        "<lora:duo:0.6:0.7>, duo_style, char_a, blazer, char_b, hoodie",
        [],
    )
    # 2 つ目を明示すれば TE 重みも上書きできる。重みと TE が一致したら 1 値にまとめる
    assert pe.expand("%作品:0.6:0.5/A/制服", st2) == ("<lora:duo:0.6:0.5>, duo_style, char_a, blazer", [])
    assert pe.expand("%作品:0.7/A/制服", st2) == ("<lora:duo:0.7>, duo_style, char_a, blazer", [])
    # 外側の重み括弧と衝突しない
    assert pe.expand("(%作品:0.8/A/制服:1.1)", st2) == ("(<lora:duo:0.8:0.7>, duo_style, char_a, blazer:1.1)", [])


def test_sheet_legacy_compat_multi_lora_and_no_lora(tmp_path):
    # 旧形式で lora 欄に 2 つ以上の <lora:...> がある場合、2 つ目以降は共通タグとして残る
    multi_lora = {
        "name": "合成",
        "lora_stem": "chara",
        "lora": "<lora:chara:0.8>, <lora:style:0.5>, trigger",
        "chars": [{"name": "合成", "content": "", "outfits": [{"name": "既定", "content": "dress", "choices": [], "toggles": []}]}],
    }
    # 旧形式で lora 欄に <lora:...> がない場合、lora_stem があっても <lora:...> を勝手に足さない
    no_lora = {
        "name": "タグのみ",
        "lora_stem": "unused_stem",
        "lora": "only_trigger",
        "chars": [{"name": "タグのみ", "content": "", "outfits": [{"name": "既定", "content": "coat", "choices": [], "toggles": []}]}],
    }
    empty_lora = {
        "name": "親空",
        "lora_stem": "unused_stem2",
        "lora": "",
        "chars": [{"name": "親空", "content": "", "outfits": [{"name": "既定", "content": "<lora:per_outfit:0.8>, jacket", "choices": [], "toggles": []}]}],
    }
    st = _sheet_store(tmp_path, [multi_lora, no_lora, empty_lora])
    assert pe.expand("%合成/既定", st) == ("<lora:chara:0.8>, <lora:style:0.5>, trigger, dress", [])
    assert pe.expand("%合成:0.6/既定", st) == ("<lora:chara:0.6>, <lora:style:0.5>, trigger, dress", [])
    assert pe.expand("%タグのみ/既定", st) == ("only_trigger, coat", [])
    assert pe.expand("%親空/既定", st) == ("<lora:per_outfit:0.8>, jacket", [])


def test_sheet_map_default_profile_isolation(tmp_path):
    # Store(profile=None) でも sheet_map() は sdxl に限定し、anima を混ぜない
    st_all = _sheet_store(tmp_path, [
        {"name": "共通", "profile": "sdxl", "lora_stem": "s_lora", "weight": 1.0, "chars": []},
        {"name": "共通", "profile": "anima", "lora_stem": "a_lora", "weight": 0.5, "chars": []},
        {"name": "アニマ専用", "profile": "anima", "lora_stem": "a_only", "weight": 0.8, "chars": []},
    ])
    smap = st_all.sheet_map()
    assert set(smap.keys()) == {"共通"}
    assert smap["共通"]["lora_stem"] == "s_lora"


def test_sheet_toggle_off_content(tmp_path):
    sh = {
        "name": "エマ",
        "lora_stem": "ema",
        "weight": 1.0,
        "chars": [{
            "name": "エマ",
            "content": "",
            "outfits": [{
                "name": "運動服",
                "content": "EmaTracksuit",
                "choices": [],
                "toggles": [
                    {"name": "靴", "content": "sneakers", "off_content": "no shoes", "default": True},
                    {"name": "帽子", "content": "cap", "off_content": "", "default": False},
                ],
            }],
        }],
    }
    st = _sheet_store(tmp_path, [sh])
    # 既定 ON: sneakers
    assert pe.expand("%エマ/運動服", st) == ("<lora:ema:1>, EmaTracksuit, sneakers", [])
    # -靴 で OFF 時のタグ（no shoes）が入る
    assert pe.expand("%エマ/運動服(-靴)", st) == ("<lora:ema:1>, EmaTracksuit, no shoes", [])
    # ?靴 でランダムに sneakers / no shoes のどちらかになる
    got = {pe.expand("%エマ/運動服(?靴)", st, random.Random(i))[0] for i in range(20)}
    assert got == {"<lora:ema:1>, EmaTracksuit, sneakers", "<lora:ema:1>, EmaTracksuit, no shoes"}


def test_sheet_parent_and_group_parts(tmp_path):
    # 1人シート（solo）: 親（chars[0]）に共通アクセ ON/OFF と切替を持つ
    solo = {
        "name": "エマ",
        "lora_stem": "ema",
        "weight": 0.8,
        "chars": [{
            "name": "エマ",
            "content": "ema, yellow eyes",
            "choices": [{"name": "髪型", "options": [
                {"name": "ロング", "content": "long hair"},
                {"name": "ポニテ", "content": "ponytail"},
            ]}],
            "toggles": [
                {"name": "髪飾り", "content": "hairpin", "off_content": "no hair ornament", "default": True},
                {"name": "眼鏡", "content": "glasses", "default": False},
            ],
            "outfits": [{
                "name": "忍者",
                "content": "EmaNinja",
                "choices": [],
                "toggles": [{"name": "マスク", "content": "ninja mask", "default": False}],
            }],
        }],
    }
    st = _sheet_store(tmp_path, [solo])
    # 親単体: 既定の切替・ON/OFF が展開される
    assert pe.expand("%エマ", st) == ("<lora:ema:0.8>, ema, yellow eyes, long hair, hairpin", [])
    # 親単体で ON/OFF・切替を上書き
    assert pe.expand("%エマ(-髪飾り, +眼鏡, ポニテ)", st) == (
        "<lora:ema:0.8>, ema, yellow eyes, ponytail, no hair ornament, glasses",
        [],
    )
    # パターン指定時も親のパーツが既定展開され、同じ括弧内で親・パターン両方を操作できる
    assert pe.expand("%エマ/忍者", st) == ("<lora:ema:0.8>, ema, yellow eyes, long hair, hairpin, EmaNinja", [])
    assert pe.expand("%エマ/忍者(-髪飾り, +マスク, ポニテ)", st) == (
        "<lora:ema:0.8>, ema, yellow eyes, ponytail, no hair ornament, EmaNinja, ninja mask",
        [],
    )
    # 選択構文 {a|b} で選ばれなかった枝の親指定は選ばれた枝に影響しない
    seen = {pe.expand("{%エマ/忍者(-髪飾り)|%エマ/忍者}", st, random.Random(i))[0] for i in range(20)}
    assert seen == {
        "<lora:ema:0.8>, ema, yellow eyes, long hair, no hair ornament, EmaNinja",
        "<lora:ema:0.8>, ema, yellow eyes, long hair, hairpin, EmaNinja",
    }
    # 親の切替ランダムは全パターン展開（expand_all）でも列挙される（複数参照で重複 * 指定しても 1 回だけ選ぶ）
    pats, warns, over = pe.expand_all("%エマ(髪型:*), %エマ/忍者(髪型:*)", st, 10, seed=0)
    assert warns == [] and over is False
    assert [(p["text"], p["label"]) for p in pats] == [
        ("<lora:ema:0.8>, ema, yellow eyes, long hair, hairpin, EmaNinja", "ロング"),
        ("<lora:ema:0.8>, ema, yellow eyes, ponytail, hairpin, EmaNinja", "ポニテ"),
    ]


def test_sheet_parent_parts_empty_content_and_multi_group(tmp_path):
    # content が空でも toggles のみある親が展開される + 複数グループでのシート親・グループ・パターンの 3 段
    multi = {
        "name": "作品",
        "lora_stem": "duo",
        "weight": 0.9,
        "common": "",
        "toggles": [{"name": "ロゴ", "content": "series_badge", "default": True}],
        "chars": [
            {
                "name": "A",
                "content": "",
                "toggles": [{"name": "イヤリング", "content": "earrings", "default": True}],
                "outfits": [{"name": "制服", "content": "blazer", "choices": [], "toggles": [
                    {"name": "靴", "content": "loafers", "default": True},
                ]}],
            },
            {
                "name": "B",
                "content": "char_b",
                "toggles": [],
                "outfits": [{"name": "私服", "content": "hoodie", "choices": [], "toggles": []}],
            },
        ],
    }
    st = _sheet_store(tmp_path, [multi])
    assert pe.expand("%作品", st) == ("<lora:duo:0.9>, series_badge", [])
    assert pe.expand("%作品(-ロゴ)", st) == ("<lora:duo:0.9>", [])
    assert pe.expand("%作品/A", st) == ("<lora:duo:0.9>, series_badge, earrings", [])
    assert pe.expand("%作品/A/制服(-イヤリング, -ロゴ, -靴)", st) == ("<lora:duo:0.9>, blazer", [])
    # 2 キャラ併記: 後ろのトークンでシート親の共通パーツを外しても反映され、シート親は 1 回だけ展開される
    assert pe.expand("%作品/A/制服, %作品/B/私服(-ロゴ)", st) == (
        "<lora:duo:0.9>, earrings, blazer, loafers, char_b, hoodie",
        [],
    )
    # 存在しないオプションは親単体でも警告が出る
    out, warns = pe.expand("%作品(-存在しない)", st)
    assert out == "<lora:duo:0.9>, series_badge"
    assert warns == [pe.tr("server.expand.unknownSheetOption", name="作品", opt="-存在しない")]


# ---------- 全パターン生成（expand_all） ----------
def test_expand_all_product_and_labels(store):
    pats, warns, over = pe.expand_all("__hair__, {smile|frown}, __chara/*__", store, 100, seed=0)
    assert warns == [] and over is False
    texts = [p["text"] for p in pats]
    assert len(texts) == 8 and len(set(texts)) == 8
    assert "black hair, smile, alice" in texts and "red hair, frown, bob" in texts
    # ラベルは展開した順（ワイルドカードが先、{a|b} が後）
    assert pats[0]["label"] == "black hair / alice / smile"


def test_expand_all_nested_wildcard_inside_choice(store):
    # 選んだ候補の中から出てくるワイルドカードも総当たりにする
    pats, _, _ = pe.expand_all("{__hair__|bald}", store, 100, seed=0)
    assert sorted(p["text"] for p in pats) == ["bald", "black hair", "red hair"]


def test_expand_all_dedup_weight_zero_and_limit(store):
    pats, _, _ = pe.expand_all("{a|a|0::b}", store, 100, seed=0)
    assert [p["text"] for p in pats] == ["a"]
    pats, _, over = pe.expand_all("__hair__, {1|2|3}", store, 4, seed=0)
    assert len(pats) == 4 and over is True


def test_expand_all_without_choices_is_one(store):
    pats, _, over = pe.expand_all("$q, solo", store, 10, seed=0)
    assert pats == [{"text": "masterpiece, best quality, solo", "label": ""}] and over is False


def test_expand_all_dict_pick(tmp_path):
    d = tmp_path / "dict.json"
    d.write_text(json.dumps({"entries": [
        {"name": "p", "content": "P"},
        {"name": "p/a", "content": "A"},
        {"name": "p/b", "content": "B"},
    ]}), encoding="utf-8")
    pats, _, _ = pe.expand_all("$p/*, 1girl", pe.Store(d, None), 10, seed=0)
    assert [p["text"] for p in pats] == ["P, A, 1girl", "P, B, 1girl"]
    assert [p["label"] for p in pats] == ["p/a", "p/b"]


def test_expand_all_labels_skip_empty_and_inner_choices(store):
    # 空の候補はラベルにしない（" / red" にならない）
    pats, _, _ = pe.expand_all("{|glasses}, {red|blue} hair", store, 100, seed=0)
    assert [p["label"] for p in pats] == ["red", "blue", "glasses / red", "glasses / blue"]
    # {…} は外側から選ぶので、選ばれた側の中身だけがラベルになる
    pats, _, _ = pe.expand_all("{__hair__|bald}", store, 100, seed=0)
    assert {p["text"]: p["label"] for p in pats} == {"black hair": "black hair", "red hair": "red hair", "bald": "bald"}
    pats, _, _ = pe.expand_all("{x|{y|z}}", store, 100, seed=0)
    assert [(p["text"], p["label"]) for p in pats] == [("x", "x"), ("y", "y"), ("z", "z")]


def test_expand_all_wildcards_inside_choice_are_not_multiplied(tmp_path):
    # {__a__|__b__|__c__} は 15 × 3 = 45 通り（中の 3 つを掛け合わせない）
    wc = tmp_path / "wildcards"
    wc.mkdir()
    for n in "abc":
        (wc / f"{n}.txt").write_text("\n".join(f"{n}{i}" for i in range(15)), encoding="utf-8")
    d = tmp_path / "dict.json"
    d.write_text(json.dumps({"entries": []}), encoding="utf-8")
    pats, _, over = pe.expand_all("{__a__|__b__|__c__}", pe.Store(d, wc), 100, seed=0)
    assert len(pats) == 45 and over is False


def test_expand_all_dict_inside_choice(family, tmp_path):
    # {…} の中の親を持つ辞書は、{…} を選んでから展開する（ラベルに親の印を入れない）
    pats, warns, _ = pe.expand_all("{$ミク/服装1|$ミク/服装2}", family, 100, seed=0)
    assert [(p["text"], p["label"]) for p in pats] == [
        (f"{PARENT}, school uniform", "$ミク/服装1"),
        (f"{PARENT}, white dress", "$ミク/服装2"),
    ]
    assert warns == []
    # 重み 0 で選ばれない側の、ない辞書は警告しない
    pats, warns, _ = pe.expand_all("{0::$missing|ok}", family, 100, seed=0)
    assert [p["text"] for p in pats] == ["ok"] and warns == []
    # 中身に | がある辞書（{$色}）は今までどおりその | で候補を分ける
    d = tmp_path / "colors.json"
    d.write_text(json.dumps({"entries": [{"name": "色", "content": "red|blue"}]}), encoding="utf-8")
    pats, _, _ = pe.expand_all("{$色} hair", pe.Store(d, None), 100, seed=0)
    assert [(p["text"], p["label"]) for p in pats] == [("red hair", "red"), ("blue hair", "blue")]
