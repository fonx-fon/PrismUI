import json
import random

import pytest

import promptexpand as pe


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


def test_variants_weight_zero_never_chosen(store):
    for i in range(50):
        assert pe.expand("{0::x|1::y}", store, random.Random(i))[0] == "y"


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


def test_wildcard_path_rejects_traversal(store):
    with pytest.raises(ValueError):
        store.wildcard_path("../x")


def test_folder_wildcard_is_not_a_comment():
    # __chara/*__ の /* をコメントの始まりと取り違えない
    assert not pe.has_comments("__chara/*__, solo")
    assert pe.strip_comments("__chara/*__, solo /* x */") == "__chara/*__, solo "
    assert pe.refs_of("__chara/*__ // __x__") == ([], ["chara/*"])
