"""LLM の共通のモデル・考える設定と、詳細設定（llm_advanced）のオン・オフで使うプリセットの決まり方"""
import json

import pytest

from core.settings import PROFILE_DEFS
from prompt import llm


@pytest.fixture
def setup(tmp_path):
    """llm.json を一時フォルダに置いて llm を準備する。返す関数で詳細設定を切り替える"""
    adv = {"on": False}
    llm.setup(http=None, ollama_url=lambda: "", userdata=tmp_path, profile_def=lambda p: PROFILE_DEFS["sdxl"],
              advanced=lambda: adv["on"])

    def write(d: dict):
        (tmp_path / "llm.json").write_text(json.dumps(d), encoding="utf-8")

    def set_adv(on: bool):
        adv["on"] = on

    return write, set_adv


def _old_cfg():
    """前の版の llm.json（共通の model がなく、機能ごとにモデルを選んでいた）"""
    def pre(model, temp=0.5, think=False):
        return {"active": "default", "presets": [{"id": "default", "name": "x", "model": model, "temperature": temp,
                                                   "think": think, "system": "custom"}]}
    return {"funcs": {"convert": pre("gemma4:12b"), "ja": pre("gemma4:12b"),
                      "organize": pre("qwen3:8b", 0.9, True), "sheet": pre("")},
            "categories": ["A", "B"]}


def test_old_cfg_takes_over_convert_model(setup):
    write, _ = setup
    write(_old_cfg())
    c = llm.load_cfg()
    assert c["model"] == "gemma4:12b"
    assert c["think"] is False


def test_old_cfg_falls_back_to_next_func_model(setup):
    write, _ = setup
    d = _old_cfg()
    d["funcs"]["convert"]["presets"][0]["model"] = ""
    d["funcs"]["ja"]["presets"][0]["model"] = ""
    write(d)
    assert llm.load_cfg()["model"] == "qwen3:8b"


def test_saved_empty_common_model_is_kept(setup):
    """共通のモデルを「先頭のモデル」（""）にしたら、プリセットのモデルで上書きしない"""
    write, _ = setup
    write({**_old_cfg(), "model": "", "think": True})
    c = llm.load_cfg()
    assert c["model"] == ""
    assert c["think"] is True


def test_simple_mode_uses_defaults_and_common(setup):
    write, set_adv = setup
    write({**_old_cfg(), "model": "m1", "think": True})
    set_adv(False)
    c = llm.load_cfg()
    for f in ("convert", "ja", "organize"):
        p = llm._preset_for(c, f)
        assert p["model"] == "m1"
        assert p["think"] is True
        assert p["system"] == llm.DEFAULT_SYSTEM[f]
        assert p["temperature"] == llm._default_preset(f)["temperature"]
    # キャラシートは考える設定を既定（オフ）のまま
    s = llm._preset_for(c, "sheet")
    assert s["model"] == "m1"
    assert s["think"] is False
    assert s["system"] == llm.DEFAULT_SYSTEM["sheet"]


def test_simple_mode_ignores_unsaved_preset(setup):
    """詳細設定がオフなら、画面から送られたプリセット（LLM タブの「試す」）も使わない"""
    write, set_adv = setup
    write({**_old_cfg(), "model": "m1"})
    set_adv(False)
    p = llm._preset_for(llm.load_cfg(), "convert", preset={"model": "x", "system": "custom", "temperature": 1.5})
    assert p["model"] == "m1"
    assert p["system"] == llm.DEFAULT_SYSTEM["convert"]


def test_advanced_mode_uses_presets(setup):
    write, set_adv = setup
    write({**_old_cfg(), "model": "m1", "think": False})
    set_adv(True)
    c = llm.load_cfg()
    org = llm._preset_for(c, "organize")
    assert org["model"] == "qwen3:8b"
    assert org["temperature"] == 0.9
    assert org["think"] is True
    assert org["system"] == "custom"
    # キャラシートのプリセットでモデルを選んでいなければ「整理する」のモデル
    assert llm._preset_for(c, "sheet")["model"] == "qwen3:8b"


def test_advanced_mode_empty_preset_model_uses_common(setup):
    write, set_adv = setup
    d = {**_old_cfg(), "model": "m1"}
    d["funcs"]["convert"]["presets"][0]["model"] = ""
    d["funcs"]["organize"]["presets"][0]["model"] = ""
    write(d)
    set_adv(True)
    c = llm.load_cfg()
    assert llm._preset_for(c, "convert")["model"] == "m1"
    assert llm._preset_for(c, "sheet")["model"] == "m1"


def test_update_config_keeps_common(setup):
    write, _ = setup
    write(_old_cfg())
    llm.update_common("qwen3:14b", True)
    c = llm.load_cfg()
    assert (c["model"], c["think"]) == ("qwen3:14b", True)
    llm.update_config({k: {"active": v["active"], "presets": v["presets"]} for k, v in c["funcs"].items()}, c["categories"])
    c = llm.load_cfg()
    assert (c["model"], c["think"]) == ("qwen3:14b", True)
    # プリセットは消えていない
    assert c["funcs"]["organize"]["presets"][0]["model"] == "qwen3:8b"


def test_ja_sentence_only_profile(monkeypatch):
    """文だけで書くプロファイル（Krea 2）では、段落に分かれた返事もタグとして整えない"""
    import asyncio

    seen = {}

    async def fake(model, system, text, **kw):
        seen["system"] = system
        return {"text": "A girl stands by the sea, smiling.\n\nThe sky is\norange.", "ms": 1, "tokens": 1}

    monkeypatch.setattr(llm, "chat", fake)
    monkeypatch.setitem(llm._ctx, "profile_def", lambda p: PROFILE_DEFS["krea2"])
    r = asyncio.run(llm.run(func="ja", text="海辺の女の子", profile="krea2", preset={"model": "m"}))
    assert (r["output"], r["style"]) == ("A girl stands by the sea, smiling. The sky is orange.", "nat")
    assert llm.FORMAT_RULE["nat"] in seen["system"]
    assert "Danbooru" not in seen["system"] and "1girl" not in seen["system"]


def test_ja_tag_rules_stay_for_tag_profiles():
    """タグの書き方を {{format}} に移しても、タグを使う形式の指示は前と同じ文になる"""
    old = llm._OLD_SYSTEM["ja"][0]
    first = "Output only comma-separated Danbooru tags."
    assert "Start with the subject count tag" in old and old != llm.DEFAULT_SYSTEM["ja"]
    assert llm.DEFAULT_SYSTEM["ja"].replace("{{format}}", llm.FORMAT_RULE["tags"]) == old.replace("{{format}}", first)
