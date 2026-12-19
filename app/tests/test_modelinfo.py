import json
from pathlib import Path

from modellib import modelinfo


def test_sidecar_info_cm_info_reads_version_description(tmp_path: Path):
    p = tmp_path / "sample.cm-info.json"
    p.write_text(
        json.dumps(
            {
                "ModelId": 100,
                "VersionId": 200,
                "ModelName": "Sample LoRA",
                "VersionName": "v2.0",
                "BaseModel": "Illustrious",
                "TrainedWords": ["trigger_a, trigger_b"],
                "ModelDescription": "<p>Model <b>desc</b></p>",
                "VersionDescription": "<p>Version <i>notes</i></p>",
                "Nsfw": False,
            }
        ),
        encoding="utf-8",
    )
    info = modelinfo.sidecar_info({".cm-info.json": p})
    assert info["description"] == "<p>Model <b>desc</b></p>"
    assert info["version_description"] == "<p>Version <i>notes</i></p>"
    assert info["trained_words"] == ["trigger_a", "trigger_b"]
    # brief() には説明文を含めない
    b = modelinfo.brief(info)
    assert "description" not in b
    assert "version_description" not in b


def test_sidecar_info_civitai_info_separates_model_and_version_desc(tmp_path: Path):
    p = tmp_path / "sample.civitai.info"
    p.write_text(
        json.dumps(
            {
                "id": 201,
                "modelId": 101,
                "name": "v1.5",
                "baseModel": "SDXL 1.0",
                "description": "<p>Ver desc</p>",
                "trainedWords": ["foo"],
                "model": {
                    "name": "CivInfo LoRA",
                    "description": "<p>Mod desc</p>",
                    "tags": ["character"],
                    "nsfw": True,
                },
            }
        ),
        encoding="utf-8",
    )
    info = modelinfo.sidecar_info({".civitai.info": p})
    assert info["description"] == "<p>Mod desc</p>"
    assert info["version_description"] == "<p>Ver desc</p>"
    assert info["nsfw"] is True


def test_sidecar_info_metadata_json_fills_missing_descriptions(tmp_path: Path):
    p = tmp_path / "sample.metadata.json"
    p.write_text(
        json.dumps(
            {
                "base_model": "Pony",
                "modelDescription": "<p>Meta model</p>",
                "civitai": {
                    "id": 301,
                    "modelId": 300,
                    "name": "v1",
                    "description": "<p>Meta ver</p>",
                    "trainedWords": ["bar"],
                },
            }
        ),
        encoding="utf-8",
    )
    info = modelinfo.sidecar_info({".metadata.json": p})
    assert info["description"] == "<p>Meta model</p>"
    assert info["version_description"] == "<p>Meta ver</p>"
