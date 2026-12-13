"""パラメータプリセット（モデル・サンプラー・スケジューラー・ステップ・CFG・画像サイズ）

- プロファイルごとに持つ（SDXL と Anima では合う値がまったく違うため）
- 保存する項目は選べる。呼び出したときは保存した項目だけを上書きする
"""
import json

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from core.i18n import tr
from core.settings import PROFILE_DEFS, USERDATA_DIR
from core.util import atomic_write_json

router = APIRouter()

PATH = USERDATA_DIR / "param_presets.json"
# 画面の入力欄の id と型
VALUE_KEYS = {"ckpt": str, "sampler": str, "scheduler": str, "steps": int, "cfg": float, "w": int, "h": int, "clipSkip": int}


def load_items() -> list[dict]:
    try:
        return json.loads(PATH.read_text(encoding="utf-8")).get("presets", [])
    except Exception:
        return []


def save_items(items: list[dict]) -> None:
    items = sorted(items, key=lambda x: (x.get("profile", ""), x["name"].lower()))
    atomic_write_json(PATH, {"presets": items})


def clean_values(raw: dict) -> dict:
    out = {}
    for k, typ in VALUE_KEYS.items():
        v = raw.get(k)
        if v is None or v == "":
            continue
        try:
            v = typ(v)
        except (TypeError, ValueError):
            raise HTTPException(400, tr("server.paramPresets.badValue", field=k))
        if typ is str:
            v = v.strip()
            if not v:
                continue
        elif v <= 0 or (k == "clipSkip" and v > 12):
            raise HTTPException(400, tr("server.paramPresets.badValue", field=k))
        out[k] = v
    return out


class ModelRef(BaseModel):
    name: str
    version_id: int | None = None


class ParamPresetReq(BaseModel):
    name: str
    profile: str
    values: dict
    models: list[ModelRef] = []
    old_name: str | None = None
    overwrite: bool = False


@router.get("/api/param-presets")
async def get_param_presets():
    return {"presets": load_items()}


@router.put("/api/param-presets")
async def put_param_preset(req: ParamPresetReq):
    name, prof = req.name.strip(), req.profile.strip()
    if not name:
        raise HTTPException(400, tr("server.paramPresets.enterName"))
    if not prof:
        raise HTTPException(400, tr("server.paramPresets.noProfile"))
    values = clean_values(req.values or {})
    if not PROFILE_DEFS.get(prof, {}).get("clip_skip"):   # Clip skip を使えないプロファイル（Anima）では保存しない
        values.pop("clipSkip", None)
    if not values:
        raise HTTPException(400, tr("server.paramPresets.nothingToSave"))
    models, seen = [], set()
    for m in req.models:
        n = m.name.strip().replace("\\", "/")
        if n and n.lower() not in seen:
            seen.add(n.lower())
            models.append({"name": n, "version_id": m.version_id} if m.version_id else {"name": n})
    items = load_items()
    same = lambda x, nm: x.get("profile") == prof and x["name"] == nm  # noqa: E731
    clash = any(same(x, name) for x in items) and name != (req.old_name or None)
    if clash and not req.overwrite:
        raise HTTPException(409, tr("server.paramPresets.alreadyExists", name=name))
    items = [x for x in items if not (same(x, name) or (req.old_name and same(x, req.old_name)))]
    items.append({"name": name, "profile": prof, "values": values, "models": models})
    save_items(items)
    return {"ok": True, "name": name}


@router.delete("/api/param-presets")
async def delete_param_preset(profile: str, name: str):
    save_items([x for x in load_items() if not (x.get("profile") == profile and x["name"] == name)])
    return {"ok": True}
