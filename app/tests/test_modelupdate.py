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
    # 同じ SDXL 系の別ベース（NoobAI）は「別ベース」として残す
    m = _make_model([
        _make_ver(300, "Noob v1", base="NoobAI", pub="2026-11-01T00:00:00Z"),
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


def test_analyze_hides_other_family_versions():
    # 系統が違う版（Anima・Flux）は使えないので、版の一覧にも出さない
    m = _make_model([
        _make_ver(400, "Anima v1", base="Anima", pub="2026-12-01T00:00:00Z"),
        _make_ver(300, "Flux v1", base="Flux.1 D", pub="2026-11-01T00:00:00Z"),
        _make_ver(100, "IL v1", base="Illustrious", pub="2026-05-01T00:00:00Z"),
    ])
    res = modelupdate.analyze_versions(
        m,
        current_version_id=100,
        current_base_model="Illustrious",
        expected_kind="lora",
    )
    assert res["status"] == "up_to_date"
    assert [v["id"] for v in res["versions"]] == [100]
    assert res["newer_other_base"] == []


def test_analyze_hides_other_family_using_civitai_base_when_local_blank():
    # 手元のベースモデルが空でも、Civitai 側の今の版のベースで系統を決める
    m = _make_model([
        _make_ver(400, "Anima v1", base="Anima", pub="2026-12-01T00:00:00Z"),
        _make_ver(100, "XL v1", base="SDXL 1.0", pub="2026-05-01T00:00:00Z"),
    ])
    res = modelupdate.analyze_versions(m, current_version_id=100, current_base_model="", expected_kind="lora")
    assert res["status"] == "up_to_date"
    assert [v["id"] for v in res["versions"]] == [100]


def test_base_family_treats_other_and_unknown_as_unknown():
    assert modelmgr.base_family("Illustrious") == "SDXL"
    assert modelmgr.base_family("Pony") == "SDXL"
    assert modelmgr.base_family("Anima") == "Anima"
    assert modelmgr.base_family("Other") == ""
    assert modelmgr.base_family("Unknown") == ""
    assert modelmgr.base_family("") == ""


def test_analyze_other_base_is_unknown_family():
    # 手元も Civitai 側も Other（系統不明）なら、新しい Anima 版を外さない
    m = _make_model([
        _make_ver(400, "Anima v1", base="Anima", pub="2026-12-01T00:00:00Z"),
        _make_ver(100, "v1", base="Other", pub="2026-05-01T00:00:00Z"),
    ])
    res = modelupdate.analyze_versions(m, current_version_id=100, current_base_model="Other", expected_kind="lora")
    assert [v["id"] for v in res["versions"]] == [400, 100]
    # 手元が Other でも Civitai 側の今の版が SDXL なら、その系統で Anima 版を外す
    m2 = _make_model([
        _make_ver(400, "Anima v1", base="Anima", pub="2026-12-01T00:00:00Z"),
        _make_ver(100, "v1", base="SDXL 1.0", pub="2026-05-01T00:00:00Z"),
    ])
    res2 = modelupdate.analyze_versions(m2, current_version_id=100, current_base_model="Other", expected_kind="lora")
    assert [v["id"] for v in res2["versions"]] == [100]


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


def test_analyze_excludes_training_data_and_malformed_entries():
    m = {
        "id": 999,
        "name": "Edge Case",
        "type": "LORA",
        "nsfw": False,
        "modelVersions": [
            {"id": "bad-id", "name": "broken", "files": []},
            {
                "id": 300,
                "name": "v3 zip only",
                "baseModel": "Illustrious",
                "publishedAt": "2026-12-01T00:00:00Z",
                "files": [{"id": 3001, "name": "dataset.zip", "type": "Training Data", "sizeKB": "bad", "primary": True}],
            },
            {
                "id": 200,
                "name": "v2",
                "baseModel": "illustrious",
                "publishedAt": "2026-10-01T00:00:00Z",
                "files": [
                    {"id": 2001, "name": "train.zip", "type": "Training Data", "sizeKB": 500},
                    {"id": 2002, "name": "ok_v2.safetensors", "type": "Model", "sizeKB": "bad", "primary": True},
                ],
            },
        ],
    }
    res = modelupdate.analyze_versions(
        m,
        current_version_id=200,
        current_base_model="Illustrious",
        expected_kind="lora",
    )
    assert res["status"] == "up_to_date"
    assert res["recommended_version_id"] == 200
    v2 = next(v for v in res["versions"] if v["id"] == 200)
    assert [f["name"] for f in v2["files"]] == ["ok_v2.safetensors"]
    assert v2["files"][0]["size_kb"] == 0.0

    # Checkpoint モデルで VAE のみの版は更新候補にならず、Pruned タイプは残る
    m_ckpt = {
        "id": 1000,
        "name": "Ckpt Edge",
        "type": "Checkpoint",
        "nsfw": False,
        "modelVersions": [
            {
                "id": 500,
                "name": "v2 vae-only",
                "baseModel": "SDXL 1.0",
                "publishedAt": "2026-12-01T00:00:00Z",
                "files": [{"id": 5001, "name": "fix.safetensors", "type": "VAE", "primary": True}],
            },
            {
                "id": 400,
                "name": "v1",
                "baseModel": "SDXL 1.0",
                "publishedAt": "2026-06-01T00:00:00Z",
                "files": [{"id": 4001, "name": "base_pruned.safetensors", "type": "Pruned", "primary": True}],
            },
        ],
    }
    res_ckpt = modelupdate.analyze_versions(
        m_ckpt,
        current_version_id=400,
        current_base_model="SDXL",
        expected_kind="ckpt",
    )
    assert res_ckpt["status"] == "up_to_date"
    assert res_ckpt["newer_same_base"] == []
    v400 = next(v for v in res_ckpt["versions"] if v["id"] == 400)
    assert [f["name"] for f in v400["files"]] == ["base_pruned.safetensors"]


def test_rewrite_ckpt_param_presets_respects_subfolder_and_profile(tmp_path, monkeypatch):
    pp_path = tmp_path / "param_presets.json"
    pp_path.write_text(json.dumps({"presets": [
        {
            "name": "IL_Preset",
            "profile": "sdxl",
            "values": {"ckpt": "Illustrious/base_v1.safetensors", "steps": 25},
            "models": [{"name": "Illustrious/base_v1.safetensors", "version_id": "invalid"}],
        },
        {
            "name": "Pony_Preset",
            "profile": "sdxl",
            "values": {"ckpt": "Pony/base_v1.safetensors", "steps": 25},
            "models": [{"name": "Pony/base_v1.safetensors", "version_id": 555}],
        },
        {
            "name": "Anima_Preset",
            "profile": "anima",
            "values": {"ckpt": "base_v1.safetensors", "steps": 28},
            "models": [{"name": "base_v1.safetensors"}],
        },
    ]}), encoding="utf-8")
    monkeypatch.setattr(modelupdate, "PARAM_PRESETS_PATH", pp_path)

    refs = modelupdate.find_ckpt_param_preset_refs("Illustrious/base_v1.safetensors", profiles=["sdxl"])
    assert refs == ["IL_Preset"]

    touched = modelupdate.rewrite_ckpt_param_presets(
        "Illustrious/base_v1.safetensors",
        "Illustrious/base_v2.safetensors",
        old_version_id=100,
        new_version_id=200,
        profiles=["sdxl"],
    )
    assert touched == ["IL_Preset"]
    saved = {p["name"]: p for p in json.loads(pp_path.read_text(encoding="utf-8"))["presets"]}
    assert saved["IL_Preset"]["values"]["ckpt"] == "Illustrious/base_v2.safetensors"
    assert saved["IL_Preset"]["models"][0]["version_id"] == 200
    assert saved["Pony_Preset"]["values"]["ckpt"] == "Pony/base_v1.safetensors"
    assert saved["Anima_Preset"]["values"]["ckpt"] == "base_v1.safetensors"


def test_finalize_replacement_keep_old_empty_root_and_delete_error(tmp_path, monkeypatch):
    root = tmp_path / "Lora"
    root.mkdir()
    old_f = root / "m_v1.safetensors"
    old_f.write_bytes(b"old")
    new_f = root / "m_v2.safetensors"
    new_f.write_bytes(b"new")
    reg = modelmgr.ModelRegistry(tmp_path / "reg.json")
    old_e = reg.upsert_single(kind="lora", root=root, rel="m_v1.safetensors", profiles=["sdxl"])
    new_e = reg.upsert_single(kind="lora", root=root, rel="m_v2.safetensors", profiles=["sdxl"])

    # delete_old=False: 旧版が残る
    res_keep = modelupdate.finalize_replacement(
        registry=reg,
        replace_meta={
            "entry_id": old_e["id"], "old_root": str(root), "old_rel": "m_v1.safetensors",
            "kind": "lora", "delete_old": False, "update_refs": False,
        },
        new_root=root, new_rel="m_v2.safetensors", new_entry_id=new_e["id"], new_version_id=2,
    )
    assert res_keep["old_deleted"] is False
    assert old_f.exists()

    # old_root="" でも安全に削除をスキップ
    res_empty = modelupdate.finalize_replacement(
        registry=reg,
        replace_meta={
            "entry_id": old_e["id"], "old_root": "", "old_rel": "m_v1.safetensors",
            "kind": "lora", "delete_old": True, "update_refs": False,
        },
        new_root=root, new_rel="m_v2.safetensors", new_entry_id=new_e["id"], new_version_id=2,
    )
    assert res_empty["old_deleted"] is False

    # delete_fileset がロック等で失敗しても警告を返し新版は残る
    def _boom(*_a, **_kw):
        raise modelmgr.ModelManagerError("file locked", 409)

    monkeypatch.setattr(modelmgr, "delete_fileset", _boom)
    res_err = modelupdate.finalize_replacement(
        registry=reg,
        replace_meta={
            "entry_id": old_e["id"], "old_root": str(root), "old_rel": "m_v1.safetensors",
            "kind": "lora", "delete_old": True, "update_refs": False,
        },
        new_root=root, new_rel="m_v2.safetensors", new_entry_id=new_e["id"], new_version_id=2,
    )
    assert res_err["old_deleted"] is False
    assert len(res_err["warnings"]) == 1
    assert new_f.exists()


def test_model_replace_route_validations_and_base_priority(tmp_path, monkeypatch):
    import asyncio
    import pytest
    from fastapi import HTTPException
    from routes import models_manage

    root = tmp_path / "Lora"
    root.mkdir()
    old_f = root / "alice.safetensors"
    old_f.write_bytes(b"old")
    (root / "alice.cm-info.json").write_text(
        json.dumps({"ModelId": 100, "VersionId": 1000, "BaseModel": "Illustrious"}), encoding="utf-8"
    )
    reg = modelmgr.ModelRegistry(tmp_path / "reg.json")
    entry = reg.upsert_single(kind="lora", root=root, rel="alice.safetensors", profiles=["sdxl"])
    # header 推定の SDXL に書き換えてもサイドカーの Illustrious が優先されることを確認
    reg.entries[entry["id"]]["base_model"] = "SDXL"
    reg.entries[entry["id"]]["base_source"] = "header"
    monkeypatch.setattr(models_manage, "model_registry", reg)

    resolved = models_manage._resolve_update_target(entry_id=entry["id"])
    assert resolved["base_model"] == "Illustrious"
    reg.entries[entry["id"]]["base_model"] = "CustomBase"
    reg.entries[entry["id"]]["base_source"] = "manual"
    assert models_manage._resolve_update_target(entry_id=entry["id"])["base_model"] == "CustomBase"

    # ダミーダウンローダー＆Civitai レスポンス
    class _DummyDL:
        def __init__(self):
            self.tasks = {}

        async def add(self, **kw):
            return {"id": "t1", "name": kw["dest"].name, "dest": str(kw["dest"]), "status": "pending"}

    dl = _DummyDL()
    monkeypatch.setattr(models_manage, "downloader", dl)
    monkeypatch.setattr(models_manage.selfupdate, "ensure_not_updating", lambda: None)

    mock_ver = {
        "id": 2000,
        "modelId": 100,
        "name": "v2",
        "files": [
            {"id": 1, "name": "alice.safetensors", "type": "Model", "downloadUrl": "https://civitai.com/api/download/models/2000"},
            {"id": 2, "name": "dataset.zip", "type": "Training Data", "downloadUrl": "https://civitai.com/api/download/models/2000?type=Training%20Data"},
        ],
    }
    mock_model = {"id": 100, "name": "Alice", "type": "LORA", "nsfw": False}

    async def _fake_get_json(_client, path, **_kw):
        if path == "model-versions/2000":
            return mock_ver
        if path == "model-versions/9999":
            return {**mock_ver, "id": 9999, "modelId": 999}
        if path == "model-versions/3000":
            return {**mock_ver, "id": 3000, "baseModel": "Anima"}
        if path == "model-versions/1000":
            return {**mock_ver, "id": 1000, "baseModel": "Anima"}
        if path == "models/100":
            return mock_model
        raise AssertionError(f"unexpected path: {path}")

    monkeypatch.setattr(models_manage.civitai, "get_json", _fake_get_json)

    # 1. delete_old=False で拡張子省略の同名入力 → 409 (file_exists)
    with pytest.raises(HTTPException) as exc1:
        asyncio.run(models_manage.model_replace(models_manage.ModelReplaceReq(
            entry_id=entry["id"], version_id=2000, file_id=1, delete_old=False, overwrite=False, filename="alice",
        )))
    assert exc1.value.status_code == 409
    assert exc1.value.detail["code"] == "file_exists"

    # 2. 非モデル拡張子 (.zip) → 400
    with pytest.raises(HTTPException) as exc2:
        asyncio.run(models_manage.model_replace(models_manage.ModelReplaceReq(
            entry_id=entry["id"], version_id=2000, file_id=2, delete_old=True,
        )))
    assert exc2.value.status_code == 400

    # 3. 別モデルの version_id → 400
    with pytest.raises(HTTPException) as exc3:
        asyncio.run(models_manage.model_replace(models_manage.ModelReplaceReq(
            entry_id=entry["id"], version_id=9999, file_id=1, delete_old=True,
        )))
    assert exc3.value.status_code == 400

    # 4. 同一モデルの置き換え進行中に別名で二重置き換え → 409
    dl.tasks["busy1"] = {
        "status": "downloading",
        "dest": str(root / "alice_v2.safetensors"),
        "_replace": {"entry_id": entry["id"], "old_root": str(root), "old_rel": "alice.safetensors", "kind": "lora"},
    }
    with pytest.raises(HTTPException) as exc4:
        asyncio.run(models_manage.model_replace(models_manage.ModelReplaceReq(
            entry_id=entry["id"], version_id=2000, file_id=1, delete_old=True, filename="alice_v3.safetensors",
        )))
    assert exc4.value.status_code == 409

    # 5. 系統が違う版（Illustrious に対する Anima）→ 400（同じフォルダに入れない）
    reg.entries[entry["id"]]["base_model"] = "Illustrious"
    with pytest.raises(HTTPException) as exc5:
        asyncio.run(models_manage.model_replace(models_manage.ModelReplaceReq(
            entry_id=entry["id"], version_id=3000, file_id=1, delete_old=True,
        )))
    assert exc5.value.status_code == 400
    assert "Anima" in str(exc5.value.detail)

    # 6. 今の版そのもの（version_id が同じ）は、手元の系統と違っても系統では断らない
    dl.tasks.clear()
    res6 = asyncio.run(models_manage.model_replace(models_manage.ModelReplaceReq(
        entry_id=entry["id"], version_id=1000, file_id=1, delete_old=True, overwrite=True,
    )))
    assert res6

