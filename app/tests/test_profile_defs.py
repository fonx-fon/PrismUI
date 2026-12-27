"""プロファイルを PROFILE_DEFS に 1 件足すだけで、設定・フォルダの推測と割り当て・系統判定・保存先に反映されるか"""
import copy

import pytest

from core import settings as s
from modellib import modelmgr, organize
from system import engines, setupwiz


@pytest.fixture
def newmodel(monkeypatch):
    """Anima と同じ「本体だけ＋Text Encoder」の形で、架空の系統を足す"""
    d = copy.deepcopy(s.PROFILE_DEFS["anima"])
    d.update(label="New Model", comfy_workflow="newmodel", forge_preset="newm", folder="NewModel",
             default_text_encoder="te_new.safetensors",
             base_model={"name": "New Model", "civitai": ("New Model",), "hints": ("new model", "newmodel"), "tensors": ("new_block",)},
             dl_examples={"lora": (("New Model", ("style",)),), "ckpt": (("New Model", ()),)})
    monkeypatch.setitem(s.PROFILE_DEFS, "newmodel", d)
    return d


def test_every_profile_has_the_same_items():
    keys = [set(d) for d in s.PROFILE_DEFS.values()]
    assert all(k == keys[0] for k in keys)
    for d in s.PROFILE_DEFS.values():
        assert d["model_kind"] in s.MODEL_KINDS


def test_config_and_ui_include_new_profile(newmodel):
    cfg = s._normalize_cfg({})
    assert cfg["profile"] == "sdxl"
    p = cfg["profiles"]["newmodel"]
    assert (p["label"], p["comfy_workflow"], p["forge_preset"]) == ("New Model", "newmodel", "newm")
    assert p["text_encoder"] == "te_new.safetensors"
    assert p["dl_template"] == {"lora": "{base_model}/{category}", "ckpt": "{base_model}"}
    ui = {d["id"]: d for d in s.profile_defs_ui()}
    assert ui["newmodel"]["dir_keys"] == ["checkpoint_dir", "lora_dir", "vae_dir", "text_encoder_dir"]
    assert ui["sdxl"]["dir_keys"] == ["checkpoint_dir", "lora_dir", "vae_dir"]


def test_folders_for_new_profile(newmodel, tmp_path, monkeypatch):
    m = tmp_path / "Models"
    for d in ("StableDiffusion/SDXL", "DiffusionModels/NewModel", "Lora/NewModel", "VAE", "TextEncoders"):
        (m / d).mkdir(parents=True)
    found, missing = setupwiz.suggest_folders(tmp_path)
    assert found["newmodel"]["checkpoint_dir"] == str(m / "DiffusionModels" / "NewModel")
    assert found["newmodel"]["lora_dir"] == str(m / "Lora" / "NewModel")
    assert found["anima"]["checkpoint_dir"] == str(m / "DiffusionModels")
    assert "text_encoder_dir" not in found["sdxl"]
    assert missing == []

    # エンジンには、本体の種類に合う場所として見せる
    monkeypatch.setitem(s.CFG, "profiles", {pid: {"checkpoint_dir": v["checkpoint_dir"]} for pid, v in found.items()})
    monkeypatch.setattr(engines, "MODELS_DIR", tmp_path / "none")
    dirs = engines.model_dirs()
    assert dirs["checkpoints"] == [found["sdxl"]["checkpoint_dir"]]
    assert dirs["diffusion_models"] == [found["anima"]["checkpoint_dir"], found["newmodel"]["checkpoint_dir"]]


def test_base_model_and_destination(newmodel):
    assert modelmgr.normalize_base_model("New Model Turbo") == "New Model"
    assert modelmgr._base_from_tensors(["x.new_block.0"]) == "New Model"
    labels = {pid: d["label"] for pid, d in s.PROFILE_DEFS.items()}
    r = organize.suggest("lora", "New Model", ["style"], labels, {}, template="{base_model}/{category}")
    assert (r["profile"], r["subdir"]) == ("newmodel", "Style")
    ex = organize.preview("lora", "{base_model}/{category}", labels, pid="newmodel")["examples"]
    assert [x["base_model"] for x in ex] == ["New Model"]
    assert (r["matched"], r["notes"]) == ("newmodel", [])


def test_civitai_name_different_from_label(newmodel):
    """Civitai の表記・台帳の名前・画面の名前が違い、固定の表とも重なる系統でも、そのプロファイルに入る"""
    newmodel["label"] = "NM"
    newmodel["base_model"].update(civitai=("Other Name", "Flux.1 D"))
    labels = {pid: d["label"] for pid, d in s.PROFILE_DEFS.items()}
    for name in ("Other Name", "Flux.1 D"):
        r = organize.suggest("lora", name, ["style"], labels, {}, template="{base_model}/{category}")
        assert (r["matched"], r["base"], r["subdir"], r["notes"]) == ("newmodel", "New Model", "Style", [])


def test_definitions_do_not_collide():
    """書き間違い・重なりがあると黙って効かなくなる項目"""
    for b in s.base_model_hints():
        assert all(h == h.lower() for h in b["hints"])   # 小文字にした表記と比べる
    presets = [d["forge_preset"] for d in s.PROFILE_DEFS.values() if d["needs_components"] and d["forge_preset"]]
    assert len(presets) == len(set(presets))   # forge.DEFAULT_MODULES はプリセットごとに 1 組
    assert len(modelmgr.KNOWN_BASE_MODELS) == len(set(modelmgr.KNOWN_BASE_MODELS))


def test_dit_does_not_depend_on_workflow(monkeypatch):
    """Spectrum の初期値に使う DiT かどうかは、選んだワークフローの名前で変わらない"""
    from routes import system

    cfg = s._normalize_cfg({"profiles": {"sdxl": {"comfy_workflow": "my_sdxl"}, "anima": {"comfy_workflow": "txt2img"}}})
    monkeypatch.setitem(s.CFG, "profiles", cfg["profiles"])
    assert {p["id"]: p["dit"] for p in system._meta_payload()["profiles"]} == {"sdxl": False, "anima": True}


def test_unknown_profile_falls_back_to_default():
    assert s.profile_def(None) is s.PROFILE_DEFS["sdxl"]
    assert s.profile_def("nope") is s.PROFILE_DEFS["sdxl"]
