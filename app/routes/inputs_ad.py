"""入力画像・マスク（I2I / Inpaint）と After Detailer（検出モデル一覧・自動マスク下書き）"""
import base64
import io

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
from PIL import ImageChops
from pydantic import BaseModel

from gen import detector
from gen.cropstitch import crop_region, prepare_mask
from services import hub, input_store
from core.settings import CFG, TEMP_THUMB_DIR, adetailer_dirs, output_root, sam_dirs, temp_root
from core.util import safe_join, serve_thumb
from core.i18n import tr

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


# ---------- After Detailer 検出プレビュー（実行前に、どこが描き直されるかを中央の画像に重ねて見る） ----------
class AdPreviewUnit(BaseModel):
    unit: int
    model: str
    confidence: float = 0.3
    max_detections: int = 4
    sort_by: str = "area"
    min_area_ratio: float = 0.001
    use_sam: bool = False
    sam_model: str = "sam2.1_t.pt"
    sam_mask_threshold: float = 0.0
    mask_dilation: int = 4
    mask_blur: int = 8
    padding: int = 32
    resolution: int = 768


class AdPreviewReq(BaseModel):
    image_id: str
    units: list[AdPreviewUnit]


def _mask_data_url(mask) -> str:
    buf = io.BytesIO()
    mask.save(buf, format="PNG", optimize=True)
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


class _SamFailed(Exception):
    pass


def _preview_unit(img, u: AdPreviewUnit, model_path, sam_path) -> dict:
    """1 ユニット分の検出（任意で SAM）を行い、本番と同じマスク拡張・クロップ計算で描き直し範囲を求める（CPU のみ）"""
    # 数値は画面の入力欄の範囲に収める。表示中は打ち替えの途中でも自動で送られるため、
    # 一時的に大きな値（マスク拡張 999 など）が来ても長く CPU を占めないようにする（422 で弾くとプレビューが失敗で消える）
    u = u.model_copy(update={
        "confidence": max(0.01, min(0.99, u.confidence)),
        "max_detections": max(1, min(16, u.max_detections)),
        "sam_mask_threshold": max(-8.0, min(8.0, u.sam_mask_threshold)),
        "mask_dilation": max(-32, min(64, u.mask_dilation)),
        "mask_blur": max(0, min(64, u.mask_blur)),
        "padding": max(0, min(256, u.padding)),
        "resolution": max(256, min(2048, u.resolution)),
    })
    dets = detector.detect(
        img,
        model_path,
        confidence=u.confidence,
        max_detections=u.max_detections,
        sort_by=u.sort_by,
        min_area_ratio=u.min_area_ratio,
    )
    sam_used = False
    if dets and sam_path is not None:
        try:
            dets = detector.refine_with_sam(img, dets, sam_path, mask_threshold=u.sam_mask_threshold)
        except Exception as e:
            raise _SamFailed(e) from e
        sam_used = True
    size = img.size
    boxes = []
    merged = None
    for d in dets:
        # pipeline.py と同じく、検出ごとにマスクを拡張してからクロップ範囲を決める
        m = prepare_mask(d.mask, size, dilation=int(u.mask_dilation))
        bb = m.getbbox()
        if not bb:
            # 収縮でマスクが消えた検出は本番（plan_crop が None）でも描き直さないので数えない
            continue
        box, (iw, ih) = crop_region(bb, size, padding=u.padding, mask_blur=u.mask_blur, resolution=u.resolution)
        merged = m if merged is None else ImageChops.lighter(merged, m)
        boxes.append({
            "box": [round(x, 1) for x in d.box],
            "score": round(d.score, 3),
            "label": d.label,
            "crop": list(box),
            "infer": [iw, ih],
        })
    mask_url = _mask_data_url(merged) if merged is not None else None
    return {"unit": u.unit, "count": len(boxes), "mask": mask_url, "boxes": boxes, "sam_used": sam_used}


def _preview_all(req: AdPreviewReq) -> dict:
    """ディスク走査・画像読込・推論をまとめてスレッドプールで行う（イベントループを塞がない）"""
    rt = detector.runtime_status()
    if not rt["available"]:
        raise HTTPException(400, rt["error"] or tr("server.common.detectionRuntimeNotAvailable"))
    try:
        img = input_store.load_image(req.image_id)
    except FileNotFoundError:
        raise HTTPException(404, tr("server.ad.inputImageNotFound"))
    dirs = adetailer_dirs()
    models = detector.list_models(dirs)   # ユニットごとに走査し直さない
    results = []
    for u in req.units[:4]:
        res = {"unit": u.unit, "count": 0, "mask": None, "boxes": [], "sam_used": False}
        mp = detector.find_model_path(u.model, dirs, models)
        if not mp:
            results.append({**res, "error": tr("server.ad.detectionModelNotFound", model=u.model)})
            continue
        sam_path = None
        if u.use_sam:
            try:
                sam_path = detector.resolve_sam_target(u.sam_model, sam_dirs())
            except ValueError as e:
                results.append({**res, "error": str(e)})
                continue
        try:
            results.append(_preview_unit(img, u, mp, sam_path))
        except _SamFailed as e:
            results.append({**res, "error": tr("server.ad.samEdgeRefinementFailed", e=e.__cause__ or e)})
        except Exception as e:
            results.append({**res, "error": tr("server.ad.detectionFailed", e=e)})
    return {"width": img.size[0], "height": img.size[1], "units": results}


@router.post("/api/adetailer/preview")
async def adetailer_preview(req: AdPreviewReq):
    """有効なユニットそれぞれで検出し、マスク（拡張後）・検出枠・描き直し範囲を返す。生成はしない"""
    return await run_in_threadpool(_preview_all, req)
