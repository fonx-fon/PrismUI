"""モデル管理（管理台帳・差分同期・編集・削除・Civitai 情報補完・更新チェック＆置き換え）"""
import os
from pathlib import Path

import httpx
from fastapi import APIRouter, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from modellib import civdl
from modellib import civitai
from modellib import modelinfo
from modellib import modelmgr
from modellib import modelupdate
from modellib.modelscan import model_path, scan_items
from services import configured_model_roots, downloader, http, invalidate_ckpt_map, model_registry, models_changed
from system import selfupdate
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
    if res.get("added") or res.get("updated") or res.get("removed"):
        models_changed(["lora", "ckpt"])  # 手で置いた・消したファイルを Forge Neo にも見せる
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
        models_changed([d["kind"] for d in deleted])  # 消したものを Forge Neo の一覧からも外す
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


# ---------- Civitai 更新チェック・置き換え ----------
def _local_installed_versions() -> dict[int, list[str]]:
    """ローカルに導入済みの Civitai version_id → 相対パス一覧（台帳があれば高速に参照）"""
    found: dict[int, list[str]] = {}
    if not model_registry.is_empty():
        for e in model_registry.list_entries():
            vid = (e.get("info") or {}).get("version_id")
            if vid is not None:
                try:
                    found.setdefault(int(vid), []).append(f"{e.get('root_label') or ''} / {e['name']}".lstrip(" /"))
                except (TypeError, ValueError):
                    pass
        return found
    for pid, prof in CFG["profiles"].items():
        for key in ("checkpoint_dir", "lora_dir"):
            items, _ = scan_items(key, pid)
            for it in items:
                vid = (it.get("info") or {}).get("version_id")
                if vid is not None:
                    try:
                        found.setdefault(int(vid), []).append(f"{prof.get('label') or pid} / {it['name']}")
                    except (TypeError, ValueError):
                        pass
    return found


def _resolve_update_target(
    entry_id: str | None = None,
    kind: str | None = None,
    rel: str | None = None,
    profile: str | None = None,
) -> dict:
    """台帳 ID または (kind, rel, profile) から対象モデルの実体とメタ情報を解決する"""
    entry: dict | None = None
    root: Path | None = None
    model_file: Path | None = None
    resolved_rel = ""
    resolved_kind = (kind or "").strip()
    resolved_profile = (profile or "").strip()

    if entry_id:
        entry = model_registry.get(entry_id)
        if not entry:
            raise HTTPException(404, tr("server.modelsManage.modelNotFoundModelRegistry"))
        resolved_kind = entry["kind"]
        root = Path(entry["root"])
        model_file = safe_join(root, entry["name"])
        if not model_file or not model_file.is_file():
            raise HTTPException(404, tr("server.modelsManage.modelFileNotFoundTry"))
        resolved_rel = entry["name"]
        profs = list(entry.get("profiles") or [])
        resolved_profile = resolved_profile or (profs[0] if profs else active_profile_id())
    else:
        if not (resolved_kind and rel):
            raise HTTPException(400, tr("server.modelsManage.noModelSpecified"))
        root, model_file = model_path(resolved_kind, rel, profile)
        if not root or not model_file or not model_file.is_file():
            raise HTTPException(404, tr("server.models.modelNotFound"))
        resolved_rel = model_file.relative_to(root.resolve()).as_posix()
        resolved_profile = resolved_profile or active_profile_id()
        eid = modelmgr.entry_id_of(resolved_kind, root, resolved_rel)
        entry = model_registry.get(eid)

    stem = str(model_file.with_suffix(""))
    sides = {sc: Path(stem + sc) for sc in modelinfo.SIDECARS if Path(stem + sc).is_file()}
    info = modelinfo.sidecar_info(sides)
    fs: dict | None = None
    try:
        fs = modelmgr.collect_fileset(root, resolved_rel, resolved_kind)
        total_size = int(fs["total_size"])
        sidecar_count = len(fs["meta_files"]) + len(fs["preview_files"])
    except modelmgr.ModelManagerError:
        total_size = model_file.stat().st_size if model_file.is_file() else 0
        sidecar_count = 0

    sha256 = str((entry or {}).get("sha256") or "").lower()
    if not sha256 and fs is not None:
        sha256 = modelmgr._existing_sha256(fs) or ""

    # 手動確定されたベースモデルのみ最優先し、それ以外はサイドカーの正確な値を優先（header 推定の SDXL に引っ張られないように）
    entry_base = str((entry or {}).get("base_model") or "").strip()
    info_base = str(info.get("base_model") or "").strip()
    if (entry or {}).get("base_source") == "manual" and entry_base:
        base_model = entry_base
    else:
        base_model = info_base or entry_base
    profiles = list((entry or {}).get("profiles") or ([resolved_profile] if resolved_profile else []))
    return {
        "entry": entry,
        "entry_id": entry["id"] if entry else modelmgr.entry_id_of(resolved_kind, root, resolved_rel),
        "kind": resolved_kind,
        "root": root,
        "file": model_file,
        "rel": resolved_rel,
        "filename": model_file.name,
        "folder": model_file.parent.relative_to(root.resolve()).as_posix() if model_file.parent.resolve() != root.resolve() else "",
        "profile": resolved_profile,
        "profiles": profiles,
        "info": info,
        "base_model": base_model,
        "sha256": sha256,
        "total_size": total_size,
        "sidecar_count": sidecar_count,
    }


def _refs_for_target(kind: str, rel: str, version_id: int | None, profiles: list[str] | None = None) -> dict[str, list[str]]:
    if kind == "lora":
        idx = modelmgr.build_lora_ref_index(pstore().load_dict(), load_presets())
        r = idx.get(modelmgr._model_stem_norm(rel), {"dict": [], "presets": []})
        return {"dict": list(r.get("dict") or []), "presets": list(r.get("presets") or []), "param_presets": []}
    if kind == "ckpt":
        return {"dict": [], "presets": [], "param_presets": modelupdate.find_ckpt_param_preset_refs(rel, version_id, profiles=profiles)}
    return {"dict": [], "presets": [], "param_presets": []}


@router.get("/api/models/update-check")
async def model_update_check(
    id: str | None = None,
    kind: str | None = None,
    rel: str | None = None,
    profile: str | None = None,
    force: bool = False,
):
    """対象モデルの Civitai 新バージョン有無を確認する（30 分キャッシュ・force=true で再取得）"""
    target = await run_in_threadpool(_resolve_update_target, id, kind, rel, profile)
    info = target["info"]
    mid = modelmgr._int_or_none(info.get("model_id"))
    vid = modelmgr._int_or_none(info.get("version_id"))

    entry = target["entry"] or {}
    local_meta = {
        "entry_id": target["entry_id"],
        "kind": target["kind"],
        "rel": target["rel"],
        "filename": target["filename"],
        "folder": target["folder"],
        "profile": target["profile"],
        "total_size": target["total_size"],
        "sidecar_count": target["sidecar_count"],
        "has_memo": bool(str(entry.get("memo") or "").strip()),
        "has_manual_base": entry.get("base_source") == "manual" and bool(entry.get("base_model")),
    }

    if not mid:
        return {
            "status": "no_civitai_id",
            "can_enrich": True,
            "local": local_meta,
        }

    cached = False
    checked_at = 0.0
    model_data = None
    if not force:
        hit = modelupdate.model_cache.get(mid)
        if hit:
            checked_at, model_data = hit
            cached = True

    if model_data is None:
        try:
            model_data = await civitai.get_json(http, f"models/{mid}", api_key=civitai_api_key())
        except civitai.CivitaiError as e:
            raise HTTPException(e.status_code, str(e))
        checked_at = modelupdate.model_cache.set(mid, model_data)

    installed = await run_in_threadpool(_local_installed_versions)
    refs = await run_in_threadpool(_refs_for_target, target["kind"], target["rel"], vid, target["profiles"])
    analysis = modelupdate.analyze_versions(
        model_data,
        current_version_id=vid,
        current_base_model=target["base_model"],
        current_sha256=target["sha256"],
        current_trained_words=info.get("trained_words") or [],
        expected_kind=target["kind"],
        installed_versions=installed,
        host_hint=info.get("host"),
    )
    return {
        **analysis,
        "cached": cached,
        "checked_at": checked_at,
        "local": local_meta,
        "refs": refs,
        "key_set": bool(civitai_api_key()),
    }


class ModelReplaceReq(BaseModel):
    entry_id: str | None = None
    kind: str | None = None
    rel: str | None = None
    profile: str | None = None
    version_id: int
    file_id: int
    delete_old: bool = True
    update_refs: bool = True
    overwrite: bool = False
    filename: str = ""


@router.post("/api/models/replace")
async def model_replace(req: ModelReplaceReq):
    """新しいバージョンを同じフォルダへダウンロードし、完了後にメモ引き継ぎ・参照書き換え・旧版削除を行う"""
    selfupdate.ensure_not_updating()
    target = await run_in_threadpool(_resolve_update_target, req.entry_id, req.kind, req.rel, req.profile)

    try:
        v = await civitai.get_json(http, f"model-versions/{req.version_id}", api_key=civitai_api_key())
    except civitai.CivitaiError as e:
        raise HTTPException(e.status_code, str(e))
    f = next((x for x in v.get("files") or [] if x.get("id") == req.file_id), None)
    if not f:
        raise HTTPException(404, tr("server.common.fileNotFound"))
    url = str(f.get("downloadUrl") or "").strip()
    try:
        parsed_url = httpx.URL(url)
    except httpx.InvalidURL:
        raise HTTPException(400, tr("server.downloads.onlyCivitaiDownloadsSupported"))
    if parsed_url.scheme != "https" or parsed_url.host not in civdl.CIVITAI_HOSTS:
        raise HTTPException(400, tr("server.downloads.onlyCivitaiDownloadsSupported"))

    mid = modelmgr._int_or_none(v.get("modelId"))
    if not mid:
        raise HTTPException(400, tr("server.modelmgr.couldNotDetermineModelID"))
    target_mid = modelmgr._int_or_none(target["info"].get("model_id"))
    if target_mid is not None and mid != target_mid:
        raise HTTPException(400, tr("server.modelUpdate.modelIdMismatch"))

    try:
        m = await civitai.get_json(http, f"models/{mid}", api_key=civitai_api_key())
    except civitai.CivitaiError as e:
        raise HTTPException(e.status_code, str(e))
    modelupdate.model_cache.set(mid, m)

    # 系統が違う版（SDXL 系に対する Anima など）は今のフォルダに入れても使えないので断る
    # 今の版そのもの（ファイルの差し替え・同じ版の別ファイル）は analyze_versions と同じく断らない
    cur_vid = modelmgr._int_or_none(target["info"].get("version_id"))
    cur_raw = None
    if cur_vid is not None:
        cur_raw = next((x for x in m.get("modelVersions") or [] if isinstance(x, dict) and modelmgr._int_or_none(x.get("id")) == cur_vid), None)
    cur_family = modelmgr.base_family(target["base_model"]) or modelmgr.base_family((cur_raw or {}).get("baseModel"))
    new_family = modelmgr.base_family(v.get("baseModel"))
    if req.version_id != cur_vid and cur_family and new_family and cur_family.lower() != new_family.lower():
        raise HTTPException(400, tr("server.modelUpdate.otherFamilyVersion", base=v.get("baseModel") or new_family))

    fk = modelupdate.file_kind_of(f, m.get("type"))
    if fk != target["kind"]:
        raise HTTPException(400, tr("server.downloads.fileTypeDoesNotMatch"))

    orig = str(f.get("name") or "")
    if not modelupdate.is_supported_model_filename(orig, target["kind"]):
        raise HTTPException(400, tr("server.modelmgr.notSupportedModelFile"))
    ext = Path(orig).suffix or ".safetensors"
    name = civdl.safe_name(req.filename or orig)
    if not name:
        raise HTTPException(400, tr("server.downloads.enterFileName"))
    if not name.lower().endswith(ext.lower()):
        name += ext
    if not modelupdate.is_supported_model_filename(name, target["kind"]):
        raise HTTPException(400, tr("server.modelmgr.notSupportedModelFile"))

    base = target["root"].resolve()
    sub = target["folder"]
    dest = safe_join(base, f"{sub}/{name}" if sub else name)
    if not dest:
        raise HTTPException(400, tr("server.downloads.invalidSaveLocation"))

    same_as_old = dest.resolve() == target["file"].resolve()
    # 別ファイルとの衝突、または delete_old=False（旧版を残す）なのに同名衝突する場合は 409 で確認を求める
    if dest.exists() and not req.overwrite and (not same_as_old or not req.delete_old):
        raise HTTPException(
            409,
            {"code": "file_exists", "message": tr("server.downloads.fileSameNameAlreadyExists", path=dest.relative_to(base).as_posix())},
        )

    dest_norm = os.path.normcase(str(dest.resolve()))
    target_old_norm = os.path.normcase(str(target["file"].resolve()))
    for existing_task in downloader.tasks.values():
        if existing_task.get("status") not in ("pending", "downloading", "verifying"):
            continue
        if os.path.normcase(str(Path(existing_task.get("dest") or "").resolve())) == dest_norm:
            raise HTTPException(409, tr("server.downloads.fileAlreadyDownloading"))
        rep = existing_task.get("_replace")
        if isinstance(rep, dict):
            if rep.get("entry_id") and rep.get("entry_id") == target["entry_id"]:
                raise HTTPException(409, tr("server.modelUpdate.replaceAlreadyRunning"))
            rep_root = str(rep.get("old_root") or "").strip()
            rep_rel = str(rep.get("old_rel") or "").strip()
            if rep_root and rep_rel and rep.get("kind") == target["kind"]:
                if os.path.normcase(str((Path(rep_root) / rep_rel).resolve())) == target_old_norm:
                    raise HTTPException(409, tr("server.modelUpdate.replaceAlreadyRunning"))

    img = next((i for i in v.get("images") or [] if (i.get("type") or "image") == "image"), None)
    entry = target["entry"] or {}
    replace_meta = {
        "entry_id": target["entry_id"],
        "old_root": str(target["root"]),
        "old_rel": target["rel"],
        "kind": target["kind"],
        "profile": target["profile"],
        "profiles": target["profiles"],
        "delete_old": bool(req.delete_old),
        "carry_meta": True,
        "update_refs": bool(req.update_refs),
        "old_memo": str(entry.get("memo") or ""),
        "old_base_model": str(entry.get("base_model") or ""),
        "old_base_source": str(entry.get("base_source") or ""),
        "old_version_id": modelmgr._int_or_none(target["info"].get("version_id")),
    }
    selfupdate.ensure_not_updating()
    task = await downloader.add(
        url=url,
        dest=dest,
        model=m,
        version=v,
        file=f,
        preview_url=modelupdate._civ_thumb(img["url"], 450) if img else None,
        profile=target["profile"],
        kind=target["kind"],
        host=target["info"].get("host"),
        replace=replace_meta,
    )
    return task
