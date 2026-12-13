import asyncio

import pytest
from fastapi import HTTPException

from gen.gallery import parse_params
from gen.jobs import info_text
from routes import param_presets
from routes.generate import normalize_clip_skip


def test_normalize_by_profile():
    assert normalize_clip_skip(2, "sdxl") == 2
    assert normalize_clip_skip("3", "sdxl") == 3
    assert normalize_clip_skip(0, "sdxl") == 1
    assert normalize_clip_skip(99, "sdxl") == 12
    assert normalize_clip_skip(None, "sdxl") is None
    assert normalize_clip_skip("x", "sdxl") is None
    # Anima は Text Encoder が CLIP ではないので捨てる
    assert normalize_clip_skip(2, "anima") is None


def test_written_only_when_above_one_and_read_back():
    base = {"positive": "1girl", "negative": "", "steps": 20, "cfg": 6, "seed": 1, "width": 832, "height": 832,
            "sampler_name": "euler", "scheduler": "normal", "checkpoint": "a.safetensors"}
    assert "Clip skip" not in info_text({**base, "clip_skip": 1})
    assert "Clip skip" not in info_text({**base, "clip_skip": None})
    text = info_text({**base, "clip_skip": 2})
    assert "Clip skip: 2" in text
    assert parse_params(text)["clip_skip"] == 2
    assert "clip_skip" not in parse_params(info_text(base))


def test_out_of_range_in_png_is_ignored():
    # 範囲外・数でない値は書かれていないもの（= 1）とみなす
    for v in ("abc", "-2", "0", "13", "99"):
        assert "clip_skip" not in parse_params("1girl\nSteps: 20, Clip skip: " + v)
    assert parse_params("1girl\nSteps: 20, Clip skip: 12")["clip_skip"] == 12


def test_preset_rejects_out_of_range():
    assert param_presets.clean_values({"clipSkip": 12}) == {"clipSkip": 12}
    for v in (0, 13, 99):
        with pytest.raises(HTTPException):
            param_presets.clean_values({"clipSkip": v})


def test_preset_drops_clip_skip_for_anima(monkeypatch):
    saved = []
    monkeypatch.setattr(param_presets, "load_items", lambda: [])
    monkeypatch.setattr(param_presets, "save_items", lambda items: saved.extend(items))
    for prof in ("anima", "sdxl"):
        req = param_presets.ParamPresetReq(name="p", profile=prof, values={"steps": 20, "clipSkip": 2})
        asyncio.run(param_presets.put_param_preset(req))
    assert saved[0]["values"] == {"steps": 20}
    assert saved[1]["values"] == {"steps": 20, "clipSkip": 2}
