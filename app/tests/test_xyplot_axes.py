"""X/Y/Z Plot の Clip skip 軸・ワイルドカード軸"""
import json

import pytest

from gen import xyplot as xy
from prompt import promptexpand as pe


@pytest.fixture
def store(tmp_path):
    wc = tmp_path / "wildcards"
    wc.mkdir()
    (wc / "hair.txt").write_text("black hair\nred hair, long hair\n", encoding="utf-8")
    (wc / "eyes.txt").write_text("blue eyes\ngreen eyes\nred eyes\nbrown eyes\n", encoding="utf-8")
    d = tmp_path / "dict.json"
    d.write_text(json.dumps({"entries": [{"name": "girl", "content": "1girl, __hair__"}]}), encoding="utf-8")
    return pe.Store(d, wc)


# ---------- Clip skip ----------
def test_clip_skip_axis_values_and_apply():
    plan = xy.build_plan({"x": {"type": "clip_skip", "values": "1-3 (+1)"}})
    assert plan["axes"]["x"]["values"] == ["1", "2", "3"]
    assert plan["axes"]["x"]["title"] == "Clip skip"
    sp, sv, *_ = xy.apply_cell({"clip_skip": 1}, {"clip_skip": 1}, {}, {}, "comfy", plan["cells"][1])
    assert sp["clip_skip"] == 2 and sv["clip_skip"] == 2


@pytest.mark.parametrize("vals", ["0, 1", "1, 13"])
def test_clip_skip_axis_out_of_range(vals):
    with pytest.raises(ValueError):
        xy.build_plan({"x": {"type": "clip_skip", "values": vals}})


# ---------- ワイルドカード（計画） ----------
def test_wildcard_axis_splits_by_newline_only():
    plan = xy.build_plan({"x": {"type": "wildcard", "target": "hair", "values": "black hair\nred hair, long hair\n\n"}})
    ax = plan["axes"]["x"]
    assert ax["values"] == ["black hair", "red hair, long hair"]
    assert ax["labels"] == ax["values"]
    assert ax["title"] == "__hair__"
    assert xy.has_wildcard_axis(plan)
    assert xy.cell_pins(plan["cells"][1]) == {"hair": "red hair, long hair"}


def test_wildcard_axis_apply_cell_leaves_prompt():
    # 行を決めるのはプロンプトの展開のとき。apply_cell ではプロンプトを書き換えない
    plan = xy.build_plan({"x": {"type": "wildcard", "target": "hair", "values": "a\nb"}})
    sp, *_ = xy.apply_cell({"positive": "__hair__"}, {}, {}, {}, "comfy", plan["cells"][1])
    assert sp["positive"] == "__hair__"


def test_wildcard_axis_needs_name():
    with pytest.raises(ValueError):
        xy.build_plan({"x": {"type": "wildcard", "target": "", "values": "a\nb"}})


def test_same_wildcard_on_two_axes_rejected():
    with pytest.raises(ValueError):
        xy.build_plan({
            "x": {"type": "wildcard", "target": "hair", "values": "a\nb"},
            "y": {"type": "wildcard", "target": "hair", "values": "c\nd"},
        })


def test_two_wildcard_axes_make_a_table():
    plan = xy.build_plan({
        "x": {"type": "wildcard", "target": "hair", "values": "a\nb"},
        "y": {"type": "wildcard", "target": "eyes", "values": "c\nd\ne"},
    })
    assert plan["dims"] == (2, 3, 1)
    pins = {(c["x_idx"], c["y_idx"]): xy.cell_pins(c) for c in plan["cells"]}
    assert pins[(1, 2)] == {"hair": "b", "eyes": "e"}


# ---------- ワイルドカード（展開） ----------
def test_pins_fix_the_line(store):
    rng = pe.WildcardPins({"hair": "silver hair"})
    out, warns = pe.expand("__hair__, smile", store, rng)
    assert out == "silver hair, smile" and warns == []
    assert rng.hits == {"hair"}


def test_pins_reach_inside_dictionary(store):
    rng = pe.WildcardPins({"hair": "silver hair"})
    out, _ = pe.expand("$girl", store, rng)
    assert out == "1girl, silver hair"
    assert rng.hits == {"hair"}


def test_pins_not_hit_when_absent(store):
    rng = pe.WildcardPins({"hair": "silver hair"})
    pe.expand("__eyes__", store, rng)
    assert rng.hits == set()


def test_same_seed_keeps_other_choices(store):
    # 軸のワイルドカード以外（__eyes__・{a|b}）は、同じ種ならどのセルでも同じ選び方になる
    text = "__hair__, __eyes__, {smile|frown|angry}"
    rests = set()
    for line in ("black hair", "red hair, long hair"):
        out, _ = pe.expand(text, store, pe.WildcardPins({"hair": line}, 1234))
        assert out.startswith(line + ", ")
        rests.add(out[len(line) + 2:])
    assert len(rests) == 1


def test_pins_do_not_turn_on_pattern_mode(store):
    # WildcardPins は「全パターン生成の係」ではない（{…} の展開の順を変えない）
    assert not hasattr(pe.WildcardPins({}), "pick")


def test_pinned_line_comment_does_not_eat_rest(store):
    # 画面で書き換えた行の // コメントが、後ろの語を巻き込まない
    out, _ = pe.expand("__hair__, smile", store, pe.WildcardPins({"hair": "red hair // memo"}))
    assert out == "red hair, smile"


# ---------- プロンプトに出てこないワイルドカード ----------
def _plan(**axes):
    return xy.build_plan(axes)


def test_unused_wildcards_plain(store):
    plan = _plan(x={"type": "wildcard", "target": "hair", "values": "a\nb"})
    assert xy.unused_wildcards(plan, {"positive": "1girl, __hair__"}, [], store, 1) == []
    assert xy.unused_wildcards(plan, {"positive": "1girl"}, [], store, 1) == ["hair"]


def test_unused_wildcards_sees_other_axes(store):
    # Prompt 追記の軸が __hair__ を足す
    plan = _plan(x={"type": "prompt_add", "values": "__hair__"}, y={"type": "wildcard", "target": "hair", "values": "a\nb"})
    assert xy.unused_wildcards(plan, {"positive": "1girl"}, [], store, 1) == []


def test_unused_wildcards_sees_later_rows(store):
    # 1 つ目の軸の 2 行目にだけ __eyes__ がある
    plan = _plan(x={"type": "wildcard", "target": "hair", "values": "short hair\nlong hair, __eyes__"},
                 y={"type": "wildcard", "target": "eyes", "values": "c\nd"})
    assert xy.unused_wildcards(plan, {"positive": "__hair__"}, [], store, 1) == []


def test_unused_wildcards_checks_adetailer_prompts(store):
    plan = _plan(x={"type": "wildcard", "target": "hair", "values": "a\nb"})
    assert xy.unused_wildcards(plan, {"positive": "1girl"}, ["face, __hair__"], store, 1) == []
