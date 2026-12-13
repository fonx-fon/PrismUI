"""Civitai 更新チェック・バージョン比較・参照書き換え・置き換え後処理のテスト"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

APP_DIR = Path(__file__).resolve().parents[1]
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

from modellib import modelmgr, modelupdate  # noqa: E402
from prompt import promptexpand as pexp  # noqa: E402


def _make_ver(
    vid: int,
    name: str,
    *,
    base: str = "Illustrious",
    pub: str = "2026-06-01T00:00:00Z",
    ea: bool = False,
    words: list[str] | None = None,
    sha: str = "",
    fname: str = "",
):
    return {
        "id": vid,
        "name": name,
        "baseModel": base,
        "publishedAt": pub,
        "availability": "EarlyAccess" if ea else "Public",
        "trainedWords": words or [],
        "description": f"<p>Notes for {name}</p>",
        "files": [{
            "id": vid * 10,
            "name": fname or f"model_{vid}.safetensors",
            "sizeKB": 102400,
            "type": "Model",
            "primary": True,
            "hashes": {"SHA256": sha} if sha else {},
            "metadata": {"format": "SafeTensor", "fp": "fp16"},
            "pickleScanResult": "Success",
            "virusScanResult": "Success",
        }],
        "images": [{"url": f"https://image.civitai.com/x/{vid}.jpeg", "type": "image"}],
    }


def _make_model(versions: list[dict], *, mtype: str = "LORA"):
    return {
        "id": 12345,
        "name": "Sample Character",
        "type": mtype,
        "nsfw": False,
        "modelVersions": versions,
    }


def test_analyze_update_available_same_base_and_word_diff():
    m = _make_model([
        _make_ver(200, "v2.0", base="Illustrious", pub="2026-10-01T00:00:00Z", words=["char_a", "new_outfit"]),
        _make_ver(100, "v1.0", base="Illustrious", pub="2026-05-01T00:00:00Z", words=["char_a", "old_tag"]),
    ])
    res = modelupdate.analyze_versions(
        m,
        current_version_id=100,
        current_base_model="Illustrious",
        current_trained_words=["char_a", "old_tag"],
        expected_kind="lora",
    )
    assert res["status"] == "update_available"
    assert res["recommended_version_id"] == 200
    assert len(res["newer_same_base"]) == 1
    assert res["newer_same_base"][0]["word_diff"] == {"added": ["new_outfit"], "removed": ["old_tag"]}


def test_analyze_separates_other_base_versions():
    m = _make_model([
        _make_ver(300, "Flux v1", base="Flux.1 D", pub="2026-11-01T00:00:00Z"),
        _make_ver(100, "IL v1", base="Illustrious", pub="2026-05-01T00:00:00Z"),
    ])
    res = modelupdate.analyze_versions(
        m,
        current_version_id=100,
        current_base_model="Illustrious",
        expected_kind="lora",
    )
    assert res["status"] == "other_base_available"
    assert res["newer_same_base"] == []
    assert [v["id"] for v in res["newer_other_base"]] == [300]


def test_analyze_early_access_only():
    m = _make_model([
        _make_ver(200, "v2.0 EA", base="Illustrious", pub="2026-11-01T00:00:00Z", ea=True),
        _make_ver(100, "v1.0", base="Illustrious", pub="2026-05-01T00:00:00Z"),
    ])
    res = modelupdate.analyze_versions(
        m,
        current_version_id=100,
        current_base_model="Illustrious",
        expected_kind="lora",
    )
    assert res["status"] == "early_access"
    assert res["recommended_version_id"] == 200


def test_analyze_installed_newer():
    m = _make_model([
        _make_ver(200, "v2.0", base="Illustrious", pub="2026-10-01T00:00:00Z"),
        _make_ver(100, "v1.0", base="Illustrious", pub="2026-05-01T00:00:00Z"),
    ])
    res = modelupdate.analyze_versions(
        m,
        current_version_id=100,
        current_base_model="Illustrious",
        expected_kind="lora",
        installed_versions={200: ["Lora/char_v2.safetensors"]},
    )
    assert res["status"] == "installed_newer"
    assert res["recommended_version_id"] == 200


def test_analyze_file_replaced_same_version():
    sha_old = "a" * 64
    sha_new = "b" * 64
    m = _make_model([
        _make_ver(100, "v1.0", base="Illustrious", pub="2026-05-01T00:00:00Z", sha=sha_new),
    ])
    res = modelupdate.analyze_versions(
        m,
        current_version_id=100,
        current_base_model="Illustrious",
        current_sha256=sha_old,
        expected_kind="lora",
    )
    assert res["status"] == "file_replaced"
    assert res["file_replaced"] is True
    assert res["recommended_version_id"] == 100


def test_analyze_up_to_date():
    sha = "a" * 64
    m = _make_model([
        _make_ver(100, "v1.0", base="Illustrious", pub="2026-05-01T00:00:00Z", sha=sha),
    ])
    res = modelupdate.analyze_versions(
        m,
        current_version_id=100,
        current_base_model="Illustrious",
        current_sha256=sha,
        expected_kind="lora",
    )
    assert res["status"] == "up_to_date"
    assert res["file_replaced"] is False


def test_model_cache_ttl_and_invalidate():
    cache = modelupdate.ModelCache(ttl=0.05)
    cache.set(1, {"id": 1})
    assert cache.get(1) is not None
    cache.invalidate(1)
    assert cache.get(1) is None

    cache.set(2, {"id": 2})
    time.sleep(0.06)
    assert cache.get(2) is None


def test_replace_lora_in_text_preserves_weights_and_prefix():
    src = "1girl, <lora:char_v1:0.8>, <lora:sub/char_v1:1.0:0.5>, <lora:other_lora:0.7>"
    out, changed = modelupdate._replace_lora_in_text(src, "char_v1", "char_v2")
    assert changed is True
    assert out == "1girl, <lora:char_v2:0.8>, <lora:sub/char_v2:1.0:0.5>, <lora:other_lora:0.7>"


def test_finalize_replacement_carries_meta_rewrites_refs_and_deletes_old(tmp_path, monkeypatch):
    lora_root = tmp_path / "Lora"
    sub = lora_root / "char"
    sub.mkdir(parents=True)

    old_file = sub / "alice_v1.safetensors"
    old_file.write_bytes(b"old-data")
    (sub / "alice_v1.cm-info.json").write_text(json.dumps({"ModelId": 10, "VersionId": 100}), encoding="utf-8")
    (sub / "alice_v1.preview.png").write_bytes(b"\x89PNG\r\n\x1a\nxxxx")

    new_file = sub / "alice_v2.safetensors"
    new_file.write_bytes(b"new-data-longer")
    (sub / "alice_v2.cm-info.json").write_text(json.dumps({"ModelId": 10, "VersionId": 200}), encoding="utf-8")

    reg = modelmgr.ModelRegistry(tmp_path / "models_registry.json")
    old_entry = reg.upsert_single(kind="lora", root=lora_root, rel="char/alice_v1.safetensors", profiles=["sdxl"])
    reg.update_entry(old_entry["id"], base_model="Illustrious", memo="お気に入りキャラ")
    new_entry = reg.upsert_single(kind="lora", root=lora_root, rel="char/alice_v2.safetensors", profiles=["sdxl"])

    dict_path = tmp_path / "prompt_dict.json"
    wild_dir = tmp_path / "wild"
    wild_dir.mkdir()
    store = pexp.Store(dict_path, wild_dir)
    store.save_dict([
        {"name": "alice", "category": "キャラ", "content": "<lora:alice_v1:0.9>, alice_tag", "memo": ""},
        {"name": "other", "category": "キャラ", "content": "<lora:bob_v1:1>", "memo": ""},
    ])

    preset_path = tmp_path / "presets.json"
    preset_path.write_text(json.dumps({"presets": [
        {"name": "AlicePreset", "positive": "<lora:alice_v1:0.75>, smile", "negative": "", "thumb": None},
    ]}), encoding="utf-8")

    monkeypatch.setattr(modelupdate, "pstore", lambda: store)
    monkeypatch.setattr(modelupdate, "load_presets", lambda: json.loads(preset_path.read_text(encoding="utf-8"))["presets"])
    monkeypatch.setattr(modelupdate, "save_presets", lambda items: preset_path.write_text(json.dumps({"presets": items}), encoding="utf-8"))

    res = modelupdate.finalize_replacement(
        registry=reg,
        replace_meta={
            "entry_id": old_entry["id"],
            "old_root": str(lora_root),
            "old_rel": "char/alice_v1.safetensors",
            "kind": "lora",
            "profile": "sdxl",
            "delete_old": True,
            "carry_meta": True,
            "update_refs": True,
            "old_memo": "お気に入りキャラ",
            "old_base_model": "Illustrious",
            "old_base_source": "manual",
            "old_version_id": 100,
        },
        new_root=lora_root,
        new_rel="char/alice_v2.safetensors",
        new_entry_id=new_entry["id"],
        new_version_id=200,
    )

    assert res["old_deleted"] is True
    assert res["meta_carried"] is True
    assert res["refs_updated"]["dict"] == ["$alice"]
    assert res["refs_updated"]["presets"] == ["AlicePreset"]
    assert not old_file.exists()
    assert not (sub / "alice_v1.cm-info.json").exists()
    assert new_file.exists()
    assert reg.get(old_entry["id"]) is None

    updated_new = reg.get(new_entry["id"])
    assert updated_new is not None
    assert updated_new["memo"] == "お気に入りキャラ"
    assert updated_new["base_model"] == "Illustrious"
    assert updated_new["base_source"] == "manual"

    dicts = {d["name"]: d["content"] for d in store.load_dict()}
    assert dicts["alice"] == "<lora:alice_v2:0.9>, alice_tag"
    assert dicts["other"] == "<lora:bob_v1:1>"
    presets = json.loads(preset_path.read_text(encoding="utf-8"))["presets"]
    assert presets[0]["positive"] == "<lora:alice_v2:0.75>, smile"


def test_finalize_replacement_same_path_does_not_delete_new_file(tmp_path, monkeypatch):
    ckpt_root = tmp_path / "Ckpt"
    ckpt_root.mkdir()
    f = ckpt_root / "my_model.safetensors"
    f.write_bytes(b"replaced-content")

    pp_path = tmp_path / "param_presets.json"
    pp_path.write_text(json.dumps({"presets": [{
        "name": "Rec",
        "profile": "sdxl",
        "values": {"ckpt": "my_model.safetensors", "steps": 25},
        "models": [{"name": "my_model.safetensors", "version_id": 100}],
    }]}), encoding="utf-8")
    monkeypatch.setattr(modelupdate, "PARAM_PRESETS_PATH", pp_path)

    reg = modelmgr.ModelRegistry(tmp_path / "reg.json")
    entry = reg.upsert_single(kind="ckpt", root=ckpt_root, rel="my_model.safetensors", profiles=["sdxl"])

    res = modelupdate.finalize_replacement(
        registry=reg,
        replace_meta={
            "entry_id": entry["id"],
            "old_root": str(ckpt_root),
            "old_rel": "my_model.safetensors",
            "kind": "ckpt",
            "profile": "sdxl",
            "delete_old": True,
            "carry_meta": True,
            "update_refs": True,
            "old_memo": "memo-keep",
            "old_base_model": "SDXL",
            "old_base_source": "manual",
            "old_version_id": 100,
        },
        new_root=ckpt_root,
        new_rel="my_model.safetensors",
        new_entry_id=entry["id"],
        new_version_id=200,
    )

    assert res["same_path"] is True
    assert res["old_deleted"] is False
    assert f.exists()
    assert res["refs_updated"]["param_presets"] == ["Rec"]
    saved_pp = json.loads(pp_path.read_text(encoding="utf-8"))["presets"][0]
    assert saved_pp["models"][0]["version_id"] == 200
