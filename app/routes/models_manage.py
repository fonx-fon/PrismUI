"""モデル管理（管理台帳・差分同期・編集・削除・Civitai 情報補完）"""
from pathlib import Path

from fastapi import APIRouter, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from modellib import modelinfo
from modellib import modelmgr
from services import configured_model_roots, http, invalidate_ckpt_map, model_registry
from core.settings import (
    CFG,
    KIND_LABEL,
    THUMB_DIR,
    active_profile_id,
    civitai_api_key,
    load_presets,
    pstore,
)
from core.util import reveal_in_explorer, safe_image, safe_join, serve_thumb
from core.i18n import tr

router = APIRouter()

# ---------- モデル管理（管理台帳・差分同期・編集・削除・Civitai情報補完） ----------
def _present_managed_entry(e: dict, ref_idx: dict) -> dict:
    profs = list(e.get("profiles") or [])
    primary_prof = profs[0] if profs else active_profile_id()
    plbl = (CFG["profiles"].get(primary_prof) or {}).get("label") or primary_prof
    return {
        **e,
        "profile": primary_prof,
        "profile_label": plbl,
        "kind_label": tr(KIND_LABEL.get(e["kind"], e["kind"])),
        "refs": ref_idx.get(modelmgr._model_stem_norm(e["name"]), {"dict": [], "presets": []})
        if e["kind"] == "lora"
        else {"dict": [], "presets": []},
    }


def _registry_payload(errors: list[str] | None = None) -> dict:
    """台帳の現在内容から一覧レスポンスを組み立てる（ディスク走査・再判定なし）"""
    ref_idx = modelmgr.build_lora_ref_index(pstore().load_dict(), load_presets())
    raw_entries = model_registry.list_entries()
    items = [_present_managed_entry(e, ref_idx) for e in raw_entries]

    by_base: dict[str, int] = {}
    by_kind: dict[str, int] = {"ckpt": 0, "lora": 0, "vae": 0, "te": 0}
    missing_info = 0
    missing_preview = 0
    unclassified = 0
    total_bytes = 0
    for it in items:
        bm = (it.get("base_model") or "").strip()
        if bm:
            by_base[bm] = by_base.get(bm, 0) + 1
        else:
            unclassified += 1
        by_kind[it["kind"]] = by_kind.get(it["kind"], 0) + 1
        if not it.get("has_info"):
            missing_info += 1
        if not it.get("has_preview"):
            missing_preview += 1
        total_bytes += int(it.get("total_size") or 0)

    return {
        "items": items,
        "synced_at": model_registry.synced_at,
        "known_bases": list(modelmgr.KNOWN_BASE_MODELS),
        "roots": configured_model_roots(),
        "counts": {
            "total": len(items),
            "by_base": by_base,
            "by_kind": by_kind,
            "missing_info": missing_info,
            "missing_preview": missing_preview,
            "unclassified": unclassified,
        },
        "total_bytes": total_bytes,
        "errors": list(errors or []),
    }


def _get_or_init_registry_payload() -> dict:
    errors: list[str] = []
    if model_registry.is_empty():
        res = model_registry.sync(configured_model_roots())
        errors = res.get("errors") or []
    return _registry_payload(errors)


@router.get("/api/models/manage")
async def models_manage_list():
    """管理台帳からモデル一覧を返す（初回のみ自動同期、2回目以降は台帳参照のみ）"""
    return await run_in_threadpool(_get_or_init_registry_payload)


@router.post("/api/models/manage/sync")
async def models_manage_sync():
    """設定フォルダと管理台帳を差分同期（未変更ファイルは再判定せずスキップ）"""
    roots = configured_model_roots()
    res = await run_in_threadpool(model_registry.sync, roots)
    invalidate_ckpt_map()
    payload = await run_in_threadpool(_registry_payload, res.get("errors") or [])
    return {"sync": res, **payload}


@router.get("/api/models/manage/thumb")
async def models_manage_thumb(id: str):
    """台帳エントリのプレビューサムネイルを返す"""
    e = model_registry.get(id)
    if not e or not e.get("preview"):
        raise HTTPException(404)
    src = safe_image(e["root"], e["preview"])
    if not src:
        raise HTTPException(404)
    return await serve_thumb(src, f"reg/{id}/{e['preview']}", THUMB_DIR)


@router.get("/api/models/manage/detail")
async def models_manage_detail(id: str):
    """台帳エントリの詳細（サイドカー全文・safetensors 学習タグ等）"""
    e = model_registry.get(id)
    if not e:
        raise HTTPException(404, tr("server.modelsManage.modelNotFoundModelRegistry"))
    f = safe_join(e["root"], e["name"])
    if not f or not f.is_file():
        raise HTTPException(404, tr("server.modelsManage.modelFileNotFoundTry"))
    stem = str(f.with_suffix(""))
    sides = {sc: Path(stem + sc) for sc in modelinfo.SIDECARS if Path(stem + sc).is_file()}
    info = modelinfo.sidecar_info(sides)
    info["description"] = modelinfo.html_to_text(info.get("description", ""))
    train = await run_in_threadpool(modelinfo.training_info, f) if f.suffix.lower() == ".safetensors" else {}
    return {"id": id, "name": e["name"], "info": info, "training": train, "full_path": str(f)}


class ModelEntryUpdateReq(BaseModel):
    id: str
    base_model: str | None = None
    memo: str | None = None
    reset_base: bool = False


@router.patch("/api/models/manage/entry")
async def models_manage_update_entry(req: ModelEntryUpdateReq):
    try:
        updated = await run_in_threadpool(
            model_registry.update_entry,
            req.id,
            base_model=req.base_model,
            memo=req.memo,
            reset_base=req.reset_base,
        )
    except modelmgr.ModelManagerError as e:
        raise HTTPException(e.status_code, str(e))
    ref_idx = await run_in_threadpool(modelmgr.build_lora_ref_index, pstore().load_dict(), load_presets())
    return {"ok": True, "item": _present_managed_entry(updated, ref_idx)}


class ModelBulkBaseReq(BaseModel):
    ids: list[str]
    base_model: str


@router.post("/api/models/manage/bulk-base")
async def models_manage_bulk_base(req: ModelBulkBaseReq):
    if not req.ids:
        raise HTTPException(400, tr("server.modelsManage.noModelSpecified"))
    updated = await run_in_threadpool(model_registry.bulk_update_base, req.ids, req.base_model)
    ref_idx = await run_in_threadpool(modelmgr.build_lora_ref_index, pstore().load_dict(), load_presets())
    return {"ok": True, "count": len(updated), "items": [_present_managed_entry(e, ref_idx) for e in updated]}


class ModelIdReq(BaseModel):
    id: str


class ModelDeleteReq(BaseModel):
    ids: list[str]
    include_sidecars: bool = True


@router.post("/api/models/manage/delete")
async def models_manage_delete(req: ModelDeleteReq):
    if not req.ids:
        raise HTTPException(400, tr("server.modelsManage.nothingDeleteSpecified"))
    deleted: list[dict] = []
    deleted_ids: list[str] = []
    errors: list[str] = []
    deleted_files = 0
    freed_bytes = 0

    for eid in req.ids:
        e = model_registry.get(eid)
        if not e:
            errors.append(tr("server.modelsManage.notModelRegistry", eid=eid))
            continue
        try:
            res = await run_in_threadpool(
                modelmgr.delete_fileset, Path(e["root"]), e["name"], e["kind"], req.include_sidecars
            )
            deleted.append({"id": eid, "kind": e["kind"], "name": e["name"], "profiles": e.get("profiles") or [], **res})
            deleted_ids.append(eid)
            deleted_files += len(res["deleted"])
            freed_bytes += int(res["freed_bytes"])
        except modelmgr.ModelManagerError as err:
            errors.append(f"{e['name']}: {err}")

    if deleted_ids:
        await run_in_threadpool(model_registry.remove, deleted_ids)
        invalidate_ckpt_map()
    return {
        "ok": len(deleted) > 0,
        "deleted": deleted,
        "deleted_files": deleted_files,
        "freed_bytes": freed_bytes,
        "errors": errors,
    }


@router.post("/api/models/manage/reveal")
async def models_manage_reveal(req: ModelIdReq):
    e = model_registry.get(req.id)
    if not e:
        raise HTTPException(404, tr("server.modelsManage.modelNotFoundModelRegistry"))
    f = safe_join(e["root"], e["name"])
    if not f:
        raise HTTPException(400, tr("server.common.invalidLocation"))
    if not reveal_in_explorer(f):
        raise HTTPException(404, tr("server.common.fileNotFound"))
    return {"ok": True}


class ModelEnrichReq(BaseModel):
    id: str
    mode: str = "auto"  # "auto" | "ref" | "preview_only"
    ref: str = ""
    overwrite: bool = False


@router.post("/api/models/manage/enrich")
async def models_manage_enrich(req: ModelEnrichReq):
    if req.mode not in ("auto", "ref", "preview_only"):
        raise HTTPException(400, tr("server.modelsManage.unknownFillMode", mode=req.mode))
    e = model_registry.get(req.id)
    if not e:
        raise HTTPException(404, tr("server.modelsManage.modelNotFoundModelRegistry"))
    root = Path(e["root"])
    try:
        res = await modelmgr.enrich_model(
            http,
            civitai_api_key(),
            root,
            e["name"],
            e["kind"],
            mode=req.mode,
            ref=req.ref,
            overwrite=req.overwrite,
            known_sha256=e.get("sha256") or "",
        )
    except modelmgr.ModelManagerError as err:
        raise HTTPException(err.status_code, str(err))

    invalidate_ckpt_map()
    updated = await run_in_threadpool(
        model_registry.upsert_single,
        kind=e["kind"],
        root=root,
        rel=e["name"],
        profiles=e.get("profiles") or [],
        root_label=e.get("root_label"),
        sha256=res.get("sha256") or e.get("sha256") or None,
    )
    ref_idx = await run_in_threadpool(modelmgr.build_lora_ref_index, pstore().load_dict(), load_presets())
    return {**res, "item": _present_managed_entry(updated, ref_idx)}
