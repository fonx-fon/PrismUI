import json
from pathlib import Path

import pytest

from gen import spectrum
from gen import workflow as wfm

TEMPLATE = json.loads((Path(__file__).parent.parent / "workflows" / "txt2img.json").read_text(encoding="utf-8"))


def build(**p):
    base = {"positive": "1girl", "negative": "bad", "seed": 42, "steps": 28, "cfg": 5,
            "sampler_name": "euler", "scheduler": "simple", "width": 832, "height": 1216, "batch_size": 2}
    return wfm.build_workflow(TEMPLATE, {**base, **p}, ["styles/foo.safetensors", "bar_1234567.safetensors"])


def test_txt2img_fills_values():
    wf, info = build(checkpoint="sdxl/a.safetensors")
    assert wf["6"]["inputs"]["text"] == "1girl"
    assert wf["7"]["inputs"]["text"] == "bad"
    s = wf["3"]["inputs"]
    assert (s["seed"], s["steps"], s["cfg"], s["sampler_name"], s["scheduler"]) == (42, 28, 5, "euler", "simple")
    assert wf["5"]["inputs"] == {"width": 832, "height": 1216, "batch_size": 2}
    assert wf["4"]["inputs"]["ckpt_name"] == "sdxl/a.safetensors"
    assert info["seed"] == 42 and info["spectrum"] is False


def test_template_is_not_modified():
    before = json.dumps(TEMPLATE, sort_keys=True)
    build(positive="<lora:foo:0.5>", spectrum=spectrum.normalize({"enabled": True}))
    assert json.dumps(TEMPLATE, sort_keys=True) == before


def test_random_seed_when_negative():
    _wf, info = build(seed=-1)
    assert 0 <= info["seed"] < 2**32


def test_save_node_becomes_preview():
    wf, info = build()
    assert wf["9"]["class_type"] == "PreviewImage"
    assert info["save_nodes"] == ["9"]


def test_loras_are_chained_and_rewired():
    wf, info = build(positive="<lora:foo:0.7>, 1girl, <lora:bar:1:0.5>, <lora:ghost>")
    assert wf["6"]["inputs"]["text"] == "1girl"
    assert [u["name"] for u in info["loras"]] == ["styles/foo.safetensors", "bar_1234567.safetensors"]
    assert info["missing"] == ["ghost"]
    l0, l1 = wf["hub_lora_0"], wf["hub_lora_1"]
    assert l0["inputs"]["model"] == ["4", 0] and l0["inputs"]["clip"] == ["4", 1]
    assert l1["inputs"]["model"] == ["hub_lora_0", 0] and l1["inputs"]["strength_clip"] == 0.5
    # 元のモデル・CLIP を使っていたノードは、最後の LoRA につなぎ直される
    assert wf["3"]["inputs"]["model"] == ["hub_lora_1", 0]
    assert wf["6"]["inputs"]["clip"] == ["hub_lora_1", 1]
    assert wf["7"]["inputs"]["clip"] == ["hub_lora_1", 1]


def test_spectrum_inserted_after_loras():
    sp = spectrum.normalize({"enabled": True, "stop": 0.85})
    wf, info = build(positive="<lora:foo>, 1girl", spectrum=sp)
    assert info["spectrum"] is True
    node = wf["hub_spectrum"]
    assert node["class_type"] == spectrum.COMFY_NODE
    assert node["inputs"]["model"] == ["hub_lora_0", 0]
    assert node["inputs"]["stop_caching_step"] == round(28 * 0.85)
    assert wf["3"]["inputs"]["model"] == ["hub_spectrum", 0]


def test_spectrum_skipped_for_few_steps():
    wf, info = build(steps=8, spectrum=spectrum.normalize({"enabled": True}))
    assert "hub_spectrum" not in wf and info["spectrum"] is False


def test_vae_override_adds_loader():
    wf, _ = build(vae="sdxl_vae.safetensors")
    assert wf["hub_vae"]["inputs"]["vae_name"] == "sdxl_vae.safetensors"
    assert wf["8"]["inputs"]["vae"] == ["hub_vae", 0]


def test_inpaint_wires_image_mask_and_drops_empty_latent():
    wf, _ = build(mode="inpaint", comfy_input_image="in.png", comfy_mask_image="mask.png",
                  comfy_scale_to=[1024, 1024], denoise=1.5)
    assert wf["hub_scale_img"]["inputs"]["image"] == ["hub_load_img", 0]
    assert wf["hub_vae_enc"]["inputs"]["pixels"] == ["hub_scale_img", 0]
    assert wf["hub_noise_mask"]["inputs"]["mask"] == ["hub_load_mask", 0]
    assert wf["hub_repeat_lat"]["inputs"]["amount"] == 2
    assert wf["3"]["inputs"]["latent_image"] == ["hub_repeat_lat", 0]
    assert wf["3"]["inputs"]["denoise"] == 1.0
    assert "5" not in wf  # 使われなくなった EmptyLatentImage は外す


def test_missing_required_node_raises():
    bad = {k: v for k, v in TEMPLATE.items() if k != "6"}
    with pytest.raises(wfm.WorkflowError):
        wfm.build_workflow(bad, {"positive": "x"}, [])


def test_resolve_lora_loose_match():
    avail = ["chara/My-Style_1234567.safetensors", "other.safetensors"]
    assert wfm.resolve_lora("my_style", avail) == avail[0]
    assert wfm.resolve_lora("OTHER", avail) == "other.safetensors"
    assert wfm.resolve_lora("none", avail) is None


ANIMA = json.loads((Path(__file__).parent.parent / "workflows" / "anima.json").read_text(encoding="utf-8"))


def test_anima_sets_unet_text_encoder_and_vae():
    wf, _ = wfm.build_workflow(ANIMA, {"positive": "x", "checkpoint": "anima.safetensors", "vae": "v.safetensors",
                                       "text_encoder": "te.safetensors"}, [])
    assert wf["1"]["inputs"]["unet_name"] == "anima.safetensors"
    assert wf["2"]["inputs"]["clip_name"] == "te.safetensors"
    assert wf["3"]["inputs"]["vae_name"] == "v.safetensors"
    assert "hub_vae" not in wf  # 元からある VAELoader の値を替える


def test_lora_model_only_when_positive_has_no_clip_link():
    tpl = json.loads(json.dumps(TEMPLATE))
    tpl["6"]["inputs"]["clip"] = None
    wf, info = wfm.build_workflow(tpl, {"positive": "<lora:foo:0.6>, x"}, ["styles/foo.safetensors"])
    assert wf["hub_lora_0"]["class_type"] == "LoraLoaderModelOnly"
    assert wf["3"]["inputs"]["model"] == ["hub_lora_0", 0]
    assert info["loras"][0]["weight"] == 0.6


def test_img2img_with_vae_override():
    wf, _ = build(mode="img2img", comfy_input_image="in.png", batch_size=1, vae="v.safetensors", denoise=0.4)
    assert wf["hub_vae_enc"]["inputs"]["pixels"] == ["hub_load_img", 0]
    assert wf["hub_vae_enc"]["inputs"]["vae"] == ["hub_vae", 0]
    assert wf["3"]["inputs"]["latent_image"] == ["hub_vae_enc", 0]
    assert "hub_repeat_lat" not in wf and "hub_noise_mask" not in wf
    assert wf["3"]["inputs"]["denoise"] == 0.4


def test_resolve_lora_ambiguous_names():
    assert wfm.resolve_lora("c", ["x/c.safetensors", "y/c.safetensors"]) is None
    assert wfm.resolve_lora("style", ["a/Style_1234567.safetensors", "b/style_7654321.safetensors"]) is None


def test_resolve_lora_subfolder_tail():
    avail = ["SDXL/sub/foo.safetensors", "Pony/other/foo.safetensors"]
    assert wfm.resolve_lora("sub/foo", avail) == "SDXL/sub/foo.safetensors"
    assert wfm.resolve_lora("foo", avail) is None


def test_clip_skip_one_adds_no_node():
    for cs in (None, 1):
        wf, _info = build(clip_skip=cs)
        assert "hub_clip_skip" not in wf
        assert wf["6"]["inputs"]["clip"] == ["4", 1]


def test_clip_skip_inserted_after_loras():
    wf, _info = build(positive="<lora:foo:0.7>, 1girl", clip_skip=2)
    cs = wf["hub_clip_skip"]
    assert cs["class_type"] == "CLIPSetLastLayer"
    assert cs["inputs"] == {"clip": ["hub_lora_0", 1], "stop_at_clip_layer": -2}
    # ポジティブ・ネガティブの両方が CLIPSetLastLayer を通る。LoRA の鎖はそのまま
    assert wf["6"]["inputs"]["clip"] == ["hub_clip_skip", 0]
    assert wf["7"]["inputs"]["clip"] == ["hub_clip_skip", 0]
    assert wf["hub_lora_0"]["inputs"]["clip"] == ["4", 1]
