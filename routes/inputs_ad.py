"""入力画像・マスク（I2I / Inpaint）と After Detailer（検出モデル一覧・自動マスク下書き）"""
import base64

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
from pydantic import BaseModel

import detector
from services import hub, input_store
from settings import CFG, TEMP_THUMB_DIR, adetailer_dirs, output_root, sam_dirs, temp_root
from util import safe_join, serve_thumb
from i18n import tr

router = APIRouter()

# ---------- 入力画像・マスク（I2I / Inpaint / After Detailer） ----------
@router.post("/api/inputs")
async def upload_input(request: Request, as_mask: bool = False):
    """ブラウザから送られた画像／マスクを .cache/inputs へ保存し ID を返す（raw bytes / JSON data_url 両対応）"""
    ctype = (request.headers.get("content-type") or "").lower()
    raw: bytes = b""
    mask_flag = as_mask
    if "application/json" in ctype:
        body = await request.json()
        data_url = str(body.get("data_url") or body.get("data") or "").strip()
        if "as_mask" in body:
            mask_flag = bool(body["as_mask"])
        if "," in data_url and data_url.startswith("data:"):
            data_url = data_url.split(",", 1)[1]
        try:
            raw = base64.b64decode(data_url)
        except Exception:
            raise HTTPException(400, tr("server.ad.failedDecodeImageData"))
    else:
        raw = await request.body()
    if not raw:
        raise HTTPException(400, tr("server.ad.imageDataEmpty"))
    try:
        info = await run_in_threadpool(
            input_store.save_bytes,
            raw,
            prefix="mask" if mask_flag else "inp",
            as_mask=mask_flag,
        )
    except Exception as e:
        raise HTTPException(400, tr("server.ad.couldNotReadImage", e=e))
    input_store.cleanup(keep_ids=hub.active_input_ids() | {info["id"]})
    return info


class InputFromGalleryReq(BaseModel):
    rel: str
    temp: bool = False


@router.post("/api/inputs/from-gallery")
async def input_from_gallery(req: InputFromGalleryReq):
    """保存済み画像・一時保存画像を直接入力キャッシュへ登録する"""
    src = safe_join(temp_root() if req.temp else output_root(), req.rel)
    if not src or not src.is_file():
        raise HTTPException(404, tr("server.common.imageNotFound"))
    try:
        info = await run_in_threadpool(input_store.save_from_path, src, prefix="inp")
    except Exception as e:
        raise HTTPException(400, tr("server.ad.couldNotReadImage", e=e))
    input_store.cleanup(keep_ids=hub.active_input_ids() | {info["id"]})
    return info


@router.head("/api/inputs/{input_id}")
async def head_input(input_id: str):
    p = input_store.get_path(input_id)
    if not p:
        raise HTTPException(404, tr("server.ad.inputImageNotFound"))
    return Response(status_code=200, headers={"Cache-Control": "no-cache"})


@router.get("/api/inputs/{input_id}/thumb")
async def get_input_thumb(input_id: str):
    """入力キャッシュ画像の縮小版（キュー一覧等の軽量表示用）"""
    p = input_store.get_path(input_id)
    if not p:
        raise HTTPException(404, tr("server.ad.inputImageNotFound"))
    return await serve_thumb(p, f"inp/{input_id}", TEMP_THUMB_DIR, cache_control="no-cache")


@router.get("/api/inputs/{input_id}")
async def get_input(input_id: str):
    p = input_store.get_path(input_id)
    if not p:
        raise HTTPException(404, tr("server.ad.inputImageNotFound"))
    return FileResponse(p, headers={"Cache-Control": "no-cache"})


# ---------- After Detailer（検出モデル一覧・自動マスク下書き） ----------
@router.get("/api/adetailer/models")
async def adetailer_models():
    dirs = adetailer_dirs()
    sdirs = sam_dirs()
    models = await run_in_threadpool(detector.list_models, dirs)
    smodels = await run_in_threadpool(detector.list_sam_models, sdirs)
    rt = detector.runtime_status()
    return {
        "models": models,
        "sam_models": smodels,
        "dirs": [str(d) for d in dirs],
        "configured_dir": CFG.get("adetailer_dir") or "",
        "runtime": rt,
    }


class AdPreviewMaskReq(BaseModel):
    image_id: str
    model: str
    confidence: float = 0.3
    max_detections: int = 4
    sort_by: str = "area"
    min_area_ratio: float = 0.001
    use_sam: bool = False
    sam_model: str = "sam2.1_t.pt"
    sam_mask_threshold: float = 0.0


@router.post("/api/adetailer/preview-mask")
async def adetailer_preview_mask(req: AdPreviewMaskReq):
    """対象画像から YOLO 検出（任意で SAM 2.1 輪郭仕上げ）を実行し、合成マスク ID と検出枠を返す"""
    rt = detector.runtime_status()
    if not rt["available"]:
        raise HTTPException(400, rt["error"] or tr("server.common.detectionRuntimeNotAvailable"))
    dirs = adetailer_dirs()
    mp = detector.find_model_path(req.model, dirs)
    if not mp:
        raise HTTPException(404, tr("server.ad.detectionModelNotFound", model=req.model))
    try:
        img = await run_in_threadpool(input_store.load_image, req.image_id)
    except FileNotFoundError:
        raise HTTPException(404, tr("server.ad.inputImageNotFound"))
    try:
        dets = await run_in_threadpool(
            detector.detect,
            img,
            mp,
            confidence=req.confidence,
            max_detections=req.max_detections,
            sort_by=req.sort_by,
            min_area_ratio=req.min_area_ratio,
        )
    except Exception as e:
        raise HTTPException(500, tr("server.ad.detectionFailed", e=e))
    if not dets:
        return {"count": 0, "mask": None, "boxes": [], "sam_used": False}

    sam_used = False
    if req.use_sam:
        try:
            sam_path = detector.resolve_sam_target(req.sam_model, sam_dirs())
            dets = await run_in_threadpool(
                detector.refine_with_sam,
                img,
                dets,
                sam_path,
                mask_threshold=req.sam_mask_threshold,
            )
            sam_used = True
        except ValueError as e:
            raise HTTPException(400, str(e))
        except Exception as e:
            raise HTTPException(500, tr("server.ad.samEdgeRefinementFailed", e=e))

    merged = detector.combine_masks(img.size, dets)
    mask_info = await run_in_threadpool(input_store.save_image, merged, prefix="mask", as_mask=True)
    return {
        "count": len(dets),
        "mask": mask_info,
        "sam_used": sam_used,
        "boxes": [
            {"box": [round(x, 1) for x in d.box], "score": round(d.score, 3), "label": d.label}
            for d in dets
        ],
    }
