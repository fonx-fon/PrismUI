"""モデル一覧（チェックポイント・LoRA・VAE/TE）・詳細・プレビューのサムネイル"""
import asyncio
from pathlib import Path

from fastapi import APIRouter, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from modellib import modelinfo
from modellib import modelmgr
from backends import BackendError
from modellib.modelscan import model_path, scan_items
from services import comfy_backend, forge_backend, get_backend, model_registry
from core.settings import (
    KIND_DIR,
    MODEL_EXT,
    PROFILE_DEFS,
    THUMB_DIR,
    get_profile,
    load_presets,
    pstore,
    save_cfg,
)
from core.util import safe_image, serve_thumb
from core.i18n import tr

router = APIRouter()

def _scan_plain(d: str):
    """フォルダ内のモデルファイル（相対パス・/区切り）"""
    if not d:
        return [], None
    root = Path(d)
    if not root.is_dir():
        return [], tr("server.common.folderNotFound", d=d)
    files = sorted((p.relative_to(root).as_posix() for p in root.rglob("*")
                    if p.is_file() and p.suffix.lower() in MODEL_EXT + (".gguf",)), key=str.lower)
    return files, None


@router.get("/api/components")
async def list_components(profile: str | None = None):
    """VAE・Text Encoder の候補（プロファイルのフォルダから読む）と、いま選んでいるもの"""
    pid, prof = get_profile(profile)
    meta = PROFILE_DEFS.get(pid, {})
    vaes, e1 = _scan_plain(prof.get("vae_dir", ""))
    tes, e2 = _scan_plain(prof.get("text_encoder_dir", "")) if meta.get("needs_components") else ([], None)
    return {"profile": pid, "vaes": vaes, "text_encoders": tes,
            "vae_dir": prof.get("vae_dir", ""), "text_encoder_dir": prof.get("text_encoder_dir", ""),
            "needs_text_encoder": bool(meta.get("needs_components")),
            "vae": prof.get("vae", ""), "text_encoder": prof.get("text_encoder", ""),
            "default_vae": meta.get("default_vae", ""), "default_text_encoder": meta.get("default_text_encoder", ""),
            "errors": [e for e in (e1, e2) if e]}


class CompSel(BaseModel):
    profile: str | None = None
    vae: str | None = None
    text_encoder: str | None = None


@router.put("/api/components")
async def set_components(req: CompSel):
    """生成画面で選んだ VAE / Text Encoder をプロファイルに記録する（次回もそのまま）"""
    pid, prof = get_profile(req.profile)
    if req.vae is not None:
        prof["vae"] = req.vae.strip()
    if req.text_encoder is not None and PROFILE_DEFS.get(pid, {}).get("needs_components"):
        prof["text_encoder"] = req.text_encoder.strip()
    save_cfg()
    return {"ok": True, "vae": prof.get("vae", ""), "text_encoder": prof.get("text_encoder", "")}


@router.get("/api/components/backend")
async def list_components_backend():
    """（旧）ComfyUI / Forge Neo から VAE・Text Encoder（CLIP）候補をまとめて取得する"""
    c_comp, f_mods = await asyncio.gather(
        comfy_backend.list_components(),
        forge_backend.list_modules(),
    )
    vaes: list[str] = []
    clips: list[str] = []
    for v in c_comp.get("vaes") or []:
        if v not in vaes:
            vaes.append(v)
    for c in c_comp.get("text_encoders") or []:
        if c not in clips:
            clips.append(c)
    for m in f_mods or []:
        nm = m.get("name") or ""
        fn = (m.get("filename") or nm).replace("\\", "/").lower()
        if not nm:
            continue
        if "vae" in fn:
            if nm not in vaes:
                vaes.append(nm)
        elif any(k in fn for k in ("text_encoder", "clip", "qwen", "t5", "gemma", "llama")):
            if nm not in clips:
                clips.append(nm)
        else:
            if nm not in vaes:
                vaes.append(nm)
            if nm not in clips:
                clips.append(nm)
    return {"vaes": vaes, "text_encoders": clips, "forge_modules": f_mods or []}


@router.get("/api/model-detail/{kind}/{rel:path}")
async def model_detail(kind: str, rel: str, profile: str | None = None):
    """カードの詳細: 情報ファイルの中身＋safetensorsの学習情報（Training dataset tags）＋ファイルメタ"""
    root, f = model_path(kind, rel, profile)
    if not f or not root:
        raise HTTPException(404, tr("server.models.modelNotFound"))
    stem = str(f.with_suffix(""))
    sides = {sc: Path(stem + sc) for sc in modelinfo.SIDECARS if Path(stem + sc).is_file()}
    info = modelinfo.sidecar_info(sides)
    raw_desc = info.get("description") or ""
    raw_vdesc = info.get("version_description") or ""
    info["description_html"] = raw_desc
    info["version_description_html"] = raw_vdesc
    info["description"] = modelinfo.html_to_text(raw_desc)
    info["version_description"] = modelinfo.html_to_text(raw_vdesc)
    train = await run_in_threadpool(modelinfo.training_info, f) if f.suffix.lower() == ".safetensors" else {}
    try:
        fs = await run_in_threadpool(modelmgr.collect_fileset, root, rel, kind)
        sidecars = [p.relative_to(fs["root"]).as_posix() for p in (*fs["meta_files"], *fs["preview_files"])]
        size, total_size = fs["size"], fs["total_size"]
    except modelmgr.ModelManagerError:
        sidecars = []
        size = total_size = f.stat().st_size if f.is_file() else 0
    try:
        mtime = f.stat().st_mtime
    except OSError:
        mtime = 0.0
    try:
        rel_norm = f.relative_to(root).as_posix()
    except ValueError:
        rel_norm = rel.replace("\\", "/")
    reg_entry = model_registry.get(modelmgr.entry_id_of(kind, root, rel_norm))
    memo = str((reg_entry or {}).get("memo") or "")
    refs = {"dict": [], "presets": []}
    if kind == "lora":
        ref_idx = await run_in_threadpool(modelmgr.build_lora_ref_index, pstore().load_dict(), load_presets())
        refs = ref_idx.get(modelmgr._model_stem_norm(rel), refs)
    return {
        "name": rel,
        "info": info,
        "training": train,
        "memo": memo,
        "size": size,
        "total_size": total_size,
        "mtime": mtime,
        "sidecars": sidecars,
        "full_path": str(f),
        "refs": refs,
    }


@router.get("/api/thumb/{kind}/{rel:path}")
async def thumb(kind: str, rel: str, profile: str | None = None):
    """プレビュー画像の縮小版（.cache/thumbs にキャッシュ）"""
    pid, prof = get_profile(profile)
    d = (prof.get(KIND_DIR.get(kind, "")) or "").strip()
    if not d:
        raise HTTPException(404)
    src = safe_image(d, rel)
    if not src:
        raise HTTPException(404)
    return await serve_thumb(src, f"{pid}/{kind}/{rel}", THUMB_DIR)


@router.get("/api/checkpoints")
async def checkpoints(profile: str | None = None, backend: str | None = None):
    pid, prof = get_profile(profile)
    b = get_backend(backend)
    items, err = scan_items("checkpoint_dir", pid)
    b_models = await b.ensure_models([it["name"] for it in items], prof, await b.list_models(prof))
    for it in items:
        resolved = b.resolve_model(it["name"], b_models) if b_models is not None else None
        it["backend_name"] = resolved
        it["comfy"] = resolved  # 旧画面互換
    return {
        "items": items,
        "error": err,
        "backend": b.id,
        "backend_label": b.label,
        "backend_ok": b_models is not None,
        "comfy_ok": b_models is not None,
        "profile": pid,
    }


@router.get("/api/options")
async def options(backend: str | None = None):
    b = get_backend(backend)
    try:
        res = await b.options()
        return {**res, "backend": b.id}
    except BackendError as e:
        raise HTTPException(e.status_code, str(e))


@router.get("/api/loras")
async def loras(profile: str | None = None):
    pid, _prof = get_profile(profile)
    items, err = scan_items("lora_dir", pid)
    return {"loras": [i["name"] for i in items], "items": items, "error": err, "profile": pid}


@router.get("/api/upscalers")
async def upscalers(backend: str | None = None):
    """利用可能なアップスケーラー一覧（先頭に組み込みの Lanczos を配置）"""
    b = get_backend(backend)
    b_list = await b.list_upscalers()
    seen = {"lanczos"}
    merged = ["Lanczos"]
    for nm in b_list:
        if nm and nm.lower() not in seen:
            seen.add(nm.lower())
            merged.append(nm)
    # 一覧が空のときは、つながっていないのか、本当に 1 つもないのかを見分ける（画面は、つながっているときだけ
    # 「一覧にない」と出す。つながっていないだけで前に選んだものを「ない」と言わないように）
    online = bool(b_list)
    if not online:
        try:
            online = bool((await b.status()).get("ok"))
        except Exception:
            online = False
    return {"upscalers": merged, "backend": b.id, "backend_upscalers": b_list, "online": online}
