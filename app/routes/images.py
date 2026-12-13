"""ギャラリー（保存済み・一時保存・ボツ箱）と画像ファイル・サムネイルの配信"""

from fastapi import APIRouter, HTTPException
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
from pydantic import BaseModel

from services import cleanup_temp_all, gallery, hub, with_ckpt
from core.settings import CFG, TEMP_THUMB_DIR, THUMB_DIR, output_root, temp_root
from core.util import reveal_in_explorer, safe_image, safe_join, serve_thumb
from core.i18n import tr

router = APIRouter()

# ---------- ギャラリー（保存済み・一時保存・ボツ箱） ----------


@router.get("/api/gallery")
async def gallery_list(
    q: str = "",
    day: str = "",
    model: str = "",
    lora: str = "",
    scope: str = "saved",
    trash: bool = False,
    offset: int = 0,
    limit: int = 200,
):
    eff_scope = "trash" if (scope == "saved" and trash) else scope
    r = await run_in_threadpool(gallery.query, q, day, model, lora, eff_scope, max(0, offset), max(1, min(limit, 500)))
    r["items"] = [with_ckpt(x) for x in r["items"]]
    r["trash_keep_days"] = int(CFG.get("trash_keep_days", 0) or 0)
    r["root"] = str(temp_root() if eff_scope == "temp" else output_root())
    return r


@router.get("/api/gallery/item/{rel:path}")
async def gallery_item(rel: str, temp: bool = False):
    it = await run_in_threadpool(lambda: gallery.get(rel, is_temp=temp))
    if not it:
        raise HTTPException(404, tr("server.common.imageNotFound"))
    return with_ckpt(it)


class TrashReq(BaseModel):
    rels: list[str]
    trash: bool = True  # False でボツ箱から戻す


@router.post("/api/gallery/trash")
async def gallery_trash(req: TrashReq):
    moved, errors = {}, []
    for rel in req.rels:
        try:
            moved[rel] = gallery.move(rel, req.trash)
        except Exception as e:
            errors.append(f"{rel}: {e}")
    return {"moved": moved, "errors": errors}


@router.post("/api/gallery/trash/clear")
async def gallery_trash_clear():
    deleted = await run_in_threadpool(gallery.clear_trash)
    return {"ok": True, "deleted": deleted}


class TempRelsReq(BaseModel):
    rels: list[str]


@router.post("/api/gallery/promote")
async def gallery_promote(req: TempRelsReq):
    """一時保存画像を通常保存フォルダへ移動する"""
    promoted, errors = {}, []
    for rel in req.rels:
        try:
            _troot, src = gallery.temp_path(rel)
            if not src.is_file():
                raise FileNotFoundError(rel)
            info = gallery.get(rel, is_temp=True)
            new_rel, _dst = await hub.promote_temp_file(src, params=(info or {}).get("params"))
            gallery.temp_items.pop(rel, None)
            new_item = await run_in_threadpool(lambda: gallery.get(new_rel, is_temp=False))
            promoted[rel] = with_ckpt(new_item) if new_item else {"rel": new_rel, "url": f"/api/out/{new_rel}", "temp": False, "trash": False}
        except Exception as e:
            errors.append(f"{rel}: {e}")
    return {"promoted": promoted, "errors": errors}


@router.post("/api/gallery/temp/delete")
async def gallery_temp_delete(req: TempRelsReq):
    deleted, errors = [], []
    for rel in req.rels:
        try:
            gallery.delete_temp(rel)
            deleted.append(rel)
        except Exception as e:
            errors.append(f"{rel}: {e}")
    return {"deleted": deleted, "errors": errors}


@router.post("/api/gallery/temp/clear")
async def gallery_temp_clear():
    deleted = await run_in_threadpool(cleanup_temp_all)
    return {"ok": True, "deleted": deleted}


class RevealReq(BaseModel):
    rel: str = ""
    temp: bool = False


@router.post("/api/gallery/reveal")
async def gallery_reveal(req: RevealReq):
    """エクスプローラーで開く（画像を選んだ状態で）"""
    f = safe_join(temp_root() if req.temp else output_root(), req.rel, allow_root=True)
    if not f:
        raise HTTPException(400, tr("server.common.invalidLocation"))
    if not f.exists():
        raise HTTPException(404, tr("server.common.notFound"))
    reveal_in_explorer(f)
    return {"ok": True}


@router.get("/api/othumb/{rel:path}")
async def out_thumb(rel: str):
    """保存した画像の縮小版（.cache/thumbs にキャッシュ）"""
    src = safe_image(output_root(), rel)
    if not src:
        raise HTTPException(404)
    return await serve_thumb(src, f"out/{rel}", THUMB_DIR)


@router.get("/api/out/{rel:path}")
async def out_file(rel: str):
    f = safe_join(output_root(), rel)
    if not f or not f.is_file():
        raise HTTPException(404, tr("server.common.imageNotFound"))
    return FileResponse(f)


@router.get("/api/tthumb/{rel:path}")
async def temp_thumb(rel: str):
    """一時保存画像の縮小版（.cache/thumbs_temp にキャッシュ）"""
    src = safe_image(temp_root(), rel)
    if not src:
        raise HTTPException(404)
    return await serve_thumb(src, f"temp/{rel}", TEMP_THUMB_DIR, cache_control="no-cache")


@router.get("/api/temp/{rel:path}")
async def temp_file(rel: str):
    f = safe_join(temp_root(), rel)
    if not f or not f.is_file():
        raise HTTPException(404, tr("server.images.temporaryImageNotFound"))
    return FileResponse(f, headers={"Cache-Control": "no-cache"})
