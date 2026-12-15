"""全パターン生成（パターンを X 軸にした X/Y/Z の計画）"""
import json

import pytest

from gen import xyplot as xy
from prompt import promptexpand as pe


@pytest.fixture
def store(tmp_path):
    wc = tmp_path / "wildcards"
    wc.mkdir()
    (wc / "hair.txt").write_text("black hair\nred hair\n", encoding="utf-8")
    d = tmp_path / "dict.json"
    d.write_text(json.dumps({"entries": []}), encoding="utf-8")
    return pe.Store(d, wc)


def test_expand_patterns_pos_times_neg(store):
    pats, warns, over = xy.expand_patterns("1girl, __hair__", "{bad|worst}", 1, store)
    assert warns == [] and over is False
    assert len(pats) == 4
    assert pats[0] == {"positive": "1girl, black hair", "negative": "bad", "label": "black hair / bad"}


def test_expand_patterns_limit_counts_per_pattern(store):
    # 1 パターン 60 枚なら 2 パターンで上限（100 枚）を超える
    _, _, over = xy.expand_patterns("__hair__", "", 60, store)
    assert over is True
    _, _, over = xy.expand_patterns("__hair__", "", 50, store)
    assert over is False


def test_build_pattern_plan_and_apply_cell():
    pats = [{"positive": "a", "negative": "n", "label": "A"}, {"positive": "b", "negative": "n", "label": ""}]
    plan = xy.build_pattern_plan(pats, [10, 11, 12])
    assert plan["dims"] == (2, 3, 1) and plan["total"] == 6
    assert plan["axes"]["x"]["labels"] == ["A", "#2"]
    assert plan["axes"]["y"]["type"] == "seed"
    cell = plan["cells"][3]   # y=1, x=1
    assert (cell["x_idx"], cell["y_idx"]) == (1, 1)
    sp, sv, *_ = xy.apply_cell({"positive": "__t__", "negative": "", "seed": 10}, {"template": "__t__"}, {}, {}, "comfy", cell)
    assert (sp["positive"], sp["negative"], sp["seed"]) == ("b", "n", 11)
    assert sv["template"] == "__t__" and sv["positive"] == "b"
    # バッチ回数 1 なら Y 軸はない
    assert xy.build_pattern_plan(pats, [10])["axes"]["y"]["type"] == "none"
    with pytest.raises(ValueError):
        xy.build_pattern_plan(pats * 51, [1])
