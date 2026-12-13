from gen import spectrum


def spec(**kw):
    return spectrum.normalize({"enabled": True, **kw})


def test_normalize_off_or_invalid_is_none():
    assert spectrum.normalize(None) is None
    assert spectrum.normalize({"enabled": False, "w": 0.5}) is None
    assert spectrum.normalize("on") is None


def test_normalize_fills_defaults():
    assert spec() == spectrum.DEFAULTS


def test_normalize_clamps_and_casts():
    s = spec(w=5, m="2", warmup_steps=-3, stop=1.5, window_size="x")
    assert s["w"] == 1.0
    assert s["m"] == 2 and isinstance(s["m"], int)
    assert s["warmup_steps"] == 0
    assert s["stop"] == 1.0
    assert s["window_size"] == spectrum.DEFAULTS["window_size"]  # 数にできない値は既定値


def test_applies_needs_steps_beyond_warmup():
    s = spec(warmup_steps=6)
    assert not spectrum.applies(s, 8)
    assert spectrum.applies(s, 9)
    assert not spectrum.applies(None, 30)
    assert not spectrum.applies(s, "abc")


def test_comfy_inputs_converts_stop_to_step():
    s = spec(stop=0.85, warmup_steps=5)
    out = spectrum.comfy_inputs(s, 28)
    assert out["stop_caching_step"] == round(28 * 0.85)
    assert out["steps"] == 28
    assert "model" not in out


def test_comfy_inputs_respects_node_min_steps():
    s = spec(warmup_steps=0)
    assert spectrum.forge_args(s, 9) is not None
    assert spectrum.comfy_inputs(s, 9) is None  # ノードの steps の下限は 10
    assert spectrum.comfy_inputs(s, 10) is not None


def test_comfy_stop_step_is_at_least_one():
    out = spectrum.comfy_inputs(spec(stop=0.0, warmup_steps=0), 20)
    assert out["stop_caching_step"] == 1


def test_forge_args_order():
    s = spec()
    args = spectrum.forge_args(s, 30)
    assert args == [True, s["w"], s["m"], s["lam"], s["window_size"], s["flex_window"], s["warmup_steps"], s["stop"]]


def test_infotext_round_trip():
    s = spec(w=0.4, m=4, warmup_steps=7, stop=0.8)
    pairs = dict(spectrum.infotext_pairs(s))
    assert pairs["spec_m"] == 4 and pairs["spec_w"] == 0.4
    # 画像から読んだ値は文字列で届く
    back = spectrum.from_infotext({k: str(v) for k, v in pairs.items()})
    assert back == {"enabled": True, **s}


def test_from_infotext_without_keys():
    assert spectrum.from_infotext({"Steps": "28"}) is None


def test_infotext_writes_whole_floats_as_int():
    assert dict(spectrum.infotext_pairs(spec(w=1.0)))["spec_w"] == 1
