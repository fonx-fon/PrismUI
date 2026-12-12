from backends import mapping as mp


def test_sampler_round_trip():
    assert mp.to_a1111_sampler("euler_ancestral") == "Euler a"
    assert mp.to_canonical_sampler("Euler a") == "euler_ancestral"
    assert mp.to_canonical_sampler("DPM++ 2M SDE") == "dpmpp_2m_sde"
    assert mp.to_canonical_sampler("MyCustom") == "MyCustom"
    assert mp.to_a1111_sampler(None) is None


def test_sampler_picks_available_spelling():
    assert mp.to_a1111_sampler("dpmpp_2m", ["DPM++ 2M", "Euler"]) == "DPM++ 2M"
    assert mp.to_a1111_sampler("er_sde", ["ER SDE"]) == "ER SDE"


def test_scheduler_with_dict_list():
    avail = [{"name": "karras", "label": "Karras"}, {"name": "uniform", "label": "Uniform"}]
    assert mp.to_a1111_scheduler("karras", avail) == "Karras"
    assert mp.to_a1111_scheduler("normal", avail) == "Uniform"
    assert mp.to_canonical_scheduler("SGM Uniform") == "sgm_uniform"


def test_match_backend_model():
    names = ["SDXL\\a.safetensors", "Pony/b.safetensors", "x/c.safetensors", "y/c.safetensors"]
    assert mp.match_backend_model("SDXL/a.safetensors", names) == "SDXL\\a.safetensors"
    assert mp.match_backend_model("other/b.safetensors", names) == "Pony/b.safetensors"
    assert mp.match_backend_model("c.safetensors", names) is None  # 2つあって決められない


def test_match_forge_model():
    models = [
        {"title": "Illustrious\\wai_v160.safetensors [abc12345]", "model_name": "Illustrious\\wai_v160",
         "filename": "C:\\forge\\models\\Stable-diffusion\\Illustrious\\wai_v160.safetensors"},
        {"title": "anything.safetensors [ffffff00]", "model_name": "anything", "filename": "D:\\m\\anything.safetensors"},
    ]
    assert mp.match_forge_model("Illustrious/wai_v160.safetensors", models) == models[0]["title"]
    assert mp.match_forge_model("sub/anything.safetensors", models) == models[1]["title"]
    assert mp.match_forge_model("missing.safetensors", models) is None


def test_rewrite_forge_loras_order_and_missing():
    loras = [{"name": "styleA", "alias": "styleA", "path": "x/styleA.safetensors"}]
    out, missing = mp.rewrite_forge_loras("1girl, <lora:styleA:0.8>, <lora:ghost:1>, solo", loras)
    assert out == "1girl, <lora:styleA:0.8>, solo"
    assert missing == ["ghost"]
    out, _ = mp.rewrite_forge_loras("<lora:styleA:0.8:0.5>", loras)
    assert out == "<lora:styleA:unet=0.8:te=0.5>"


def test_rewrite_forge_loras_without_list_keeps_names():
    out, missing = mp.rewrite_forge_loras("<lora:any>", None)
    assert out == "<lora:any:1>" and missing == []


def test_match_backend_model_exact_beats_tail():
    assert mp.match_backend_model("c.safetensors", ["x/c.safetensors", "c.safetensors"]) == "c.safetensors"


def test_match_backend_model_subfolder_tail():
    assert mp.match_backend_model("sub/c.safetensors", ["a/sub/c.safetensors", "b/other/c.safetensors"]) == "a/sub/c.safetensors"
    assert mp.match_backend_model("sub/c.safetensors", ["a/sub/c.safetensors", "b/sub/c.safetensors"]) is None


def _fm(title, path):
    return {"title": f"{title} [123456]", "model_name": title.rsplit(".", 1)[0], "filename": "C:\\m\\" + path}


def test_match_forge_model_same_name_in_two_folders():
    models = [_fm(r"x\c.safetensors", r"x\c.safetensors"), _fm(r"y\c.safetensors", r"y\c.safetensors")]
    assert mp.match_forge_model("c.safetensors", models) is None
    assert mp.match_forge_model("y/c.safetensors", models) == models[1]["title"]


def test_match_forge_model_exact_beats_tail():
    models = [_fm(r"x\c.safetensors", r"x\c.safetensors"), _fm("c.safetensors", "c.safetensors")]
    assert mp.match_forge_model("c.safetensors", models) == models[1]["title"]


def test_rewrite_forge_loras_same_weights_and_dedup_missing():
    out, missing = mp.rewrite_forge_loras("<lora:a:0.8:0.8>, <lora:ghost>, <lora:ghost:0.5>", [{"name": "a"}])
    assert out == "<lora:a:0.8>"
    assert missing == ["ghost"]

