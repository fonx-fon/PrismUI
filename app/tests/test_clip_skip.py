from gen.gallery import parse_params
from gen.jobs import info_text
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
