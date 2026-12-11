"""After Detailer 用の物体検出エンジン（CPU YOLO 推論・VRAM 消費ゼロ）。

StabilityMatrix 等の既存 ADetailer / Ultralytics モデルフォルダ（.pt / .onnx）を自動検出し、
bbox モデル・seg モデルの両方からマスク一覧を生成する。
ultralytics が未導入の環境でも安全にインポート・起動でき、画面へ導入案内を返せる。
"""
from collections import OrderedDict
from dataclasses import dataclass
import os
from pathlib import Path
import re
import threading

from PIL import Image, ImageChops

from cropstitch import bbox_to_mask
from i18n import tr

# ultralytics の設定キャッシュを .cache/ultralytics（リポジトリ直下）に閉じて AppData 干渉を防ぐ
_YOLO_CFG_DIR = Path(__file__).parent / ".cache" / "ultralytics"
_YOLO_CFG_DIR.mkdir(parents=True, exist_ok=True)
os.environ.setdefault("YOLO_CONFIG_DIR", str(_YOLO_CFG_DIR))

SAM_CACHE_DIR = Path(__file__).parent / ".cache" / "sam"
SAM_PRESETS = (
    ("sam2.1_t.pt", "server.detector.samTiny"),
    ("sam2.1_s.pt", "server.detector.samSmall"),
    ("sam2.1_b.pt", "server.detector.samBase"),
)
_SAM_NAME_RE = re.compile(r"^sam(\d|_|\.|-)", re.I)

MODEL_EXT = (".pt", ".onnx")
SAM_EXT = (".pt", ".pth")
_CACHE_MAX = 4
_SAM_CACHE_MAX = 2
_model_cache: OrderedDict[str, object] = OrderedDict()
_sam_cache: OrderedDict[str, object] = OrderedDict()
_cache_lock = threading.Lock()
_sam_infer_lock = threading.Lock()
# 同じ YOLO インスタンスの predict() は同時に呼べない（predictor を書き換えて使う）。検出プレビューの連続実行と生成が重なっても安全なように直列にする
_yolo_infer_lock = threading.Lock()


@dataclass
class Detection:
    box: tuple[float, float, float, float]
    mask: Image.Image  # 元画像サイズ・8bit L（白=255 が検出領域）
    score: float
    label: str
    area: int
    from_seg: bool = False


def runtime_status() -> dict:
    """検出ランタイムの利用可否を返す"""
    try:
        import ultralytics  # noqa: F401
        return {"available": True, "backend": "ultralytics", "error": None}
    except Exception as e:
        return {
            "available": False,
            "backend": None,
            "error": tr("server.detector.detectionLibraryUltralyticsNotInstalled", e=e),
        }


def _models_root(path_str: str) -> Path | None:
    p = Path(path_str) if path_str else None
    while p is not None and p.name and p.name.lower() != "models":
        p = p.parent if p.parent != p else None
    return p if (p is not None and p.name) else None


def resolve_dirs(explicit_dir: str, fallback_ckpt_dirs: list[str] | None = None) -> list[Path]:
    """検出モデルを探すディレクトリ一覧を返す（明示設定優先、空欄なら Models 配下を自動推測）"""
    explicit = (explicit_dir or "").strip()
    if explicit:
        p = Path(explicit)
        return [p] if p.is_dir() else []

    found: list[Path] = []
    seen: set[str] = set()
    for ck in fallback_ckpt_dirs or []:
        mroot = _models_root(ck)
        if not mroot or not mroot.is_dir():
            continue
        for sub in ("AfterDetailer", "afterdetailer", "Adetailer", "adetailer", "Ultralytics", "ultralytics"):
            cand = mroot / sub
            if cand.is_dir():
                key = str(cand.resolve()).lower()
                if key not in seen:
                    seen.add(key)
                    found.append(cand)
    return found


def is_sam_filename(name: str) -> bool:
    base = (name or "").replace("\\", "/").split("/")[-1]
    return bool(_SAM_NAME_RE.match(base))


def list_models(dirs: list[Path]) -> list[dict]:
    """指定ディレクトリ配下の YOLO 検出モデル（.pt / .onnx）を列挙する（SAM モデルは除外）"""
    items: list[dict] = []
    seen_rel: set[str] = set()
    for root in dirs:
        if not root.is_dir():
            continue
        for p in sorted(root.rglob("*"), key=lambda x: x.as_posix().lower()):
            if not p.is_file() or p.suffix.lower() not in MODEL_EXT:
                continue
            if is_sam_filename(p.name):
                continue
            rel = p.relative_to(root).as_posix()
            # 複数ルートがあるときに重複名を避ける
            name = rel if rel.lower() not in seen_rel else f"{root.name}/{rel}"
            seen_rel.add(name.lower())
            low = p.name.lower()
            kind = "seg" if "seg" in low else "bbox"
            try:
                size_mb = round(p.stat().st_size / (1024 * 1024), 1)
            except OSError:
                size_mb = 0.0
            items.append({
                "name": name,
                "path": str(p.resolve()),
                "kind": kind,
                "size_mb": size_mb,
            })
    return items


def resolve_sam_dirs(explicit_ad_dir: str = "", fallback_ckpt_dirs: list[str] | None = None) -> list[Path]:
    """SAM モデルを探すディレクトリ一覧を返す（キャッシュ + StabilityMatrix の SAM フォルダ等）"""
    found: list[Path] = []
    seen: set[str] = set()

    def _add(p: Path):
        if p.is_dir():
            key = str(p.resolve()).lower()
            if key not in seen:
                seen.add(key)
                found.append(p)

    _add(SAM_CACHE_DIR)
    if (explicit_ad_dir or "").strip():
        _add(Path(explicit_ad_dir.strip()))
    for ck in fallback_ckpt_dirs or []:
        mroot = _models_root(ck)
        if not mroot or not mroot.is_dir():
            continue
        for sub in ("SAM", "sams", "Sam", "AfterDetailer", "Adetailer", "Ultralytics"):
            _add(mroot / sub)
    return found


def list_sam_models(sam_dirs: list[Path]) -> list[dict]:
    """利用可能な SAM モデル一覧（定番 SAM 2.1 プリセット + ローカル配置済み SAM ファイル）"""
    local_by_name: dict[str, Path] = {}
    for root in sam_dirs:
        if not root.is_dir():
            continue
        for p in sorted(root.rglob("*"), key=lambda x: x.as_posix().lower()):
            if not p.is_file() or p.suffix.lower() not in SAM_EXT:
                continue
            if not is_sam_filename(p.name):
                continue
            local_by_name.setdefault(p.name.lower(), p.resolve())

    items: list[dict] = []
    seen: set[str] = set()
    for fname, label in SAM_PRESETS:
        seen.add(fname.lower())
        hit = local_by_name.get(fname.lower())
        items.append({
            "name": fname,
            "label": tr(label),
            "downloaded": hit is not None,
            "path": str(hit) if hit else str((SAM_CACHE_DIR / fname).resolve()),
        })
    for low_name, p in sorted(local_by_name.items()):
        if low_name in seen:
            continue
        items.append({
            "name": p.name,
            "label": p.name,
            "downloaded": True,
            "path": str(p),
        })
    return items


def resolve_sam_target(sam_model: str, sam_dirs: list[Path]) -> Path:
    """指定された SAM モデル名から実ファイルパス（未DLプリセットはキャッシュ先パス）を返す"""
    raw = (sam_model or "sam2.1_t.pt").replace("\\", "/").strip().split("/")[-1]
    if not raw or not re.fullmatch(r"[a-zA-Z0-9_.\-]+", raw):
        raise ValueError(tr("server.detector.invalidSAMModelName", sam_model=sam_model))
    if Path(raw).suffix.lower() not in SAM_EXT:
        raise ValueError(tr("server.detector.onlyPtPthSAMModels", raw=raw))
    for it in list_sam_models(sam_dirs):
        if it["name"].lower() == raw.lower():
            p = Path(it["path"])
            if not p.exists():
                p.parent.mkdir(parents=True, exist_ok=True)
            return p
    SAM_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    return (SAM_CACHE_DIR / raw).resolve()


def find_model_path(model_name: str, dirs: list[Path], models: list[dict] | None = None) -> Path | None:
    """モデル名（相対パスまたはファイル名）から実ファイルパスを解決する（models: 走査済みの一覧を使い回すとき）"""
    target = (model_name or "").replace("\\", "/").strip().lower()
    if not target:
        return None
    if models is None:
        models = list_models(dirs)
    for m in models:
        if m["name"].lower() == target:
            return Path(m["path"])
    base = target.split("/")[-1]
    for m in models:
        if m["name"].lower().split("/")[-1] == base:
            return Path(m["path"])
    return None


def _get_yolo(model_path: Path):
    try:
        from ultralytics import YOLO
    except ImportError as e:
        raise RuntimeError(
            tr("server.detector.afterDetailerDetectionLibraryUltralytics")
        ) from e

    key = str(model_path.resolve())
    with _cache_lock:
        if key in _model_cache:
            _model_cache.move_to_end(key)
            return _model_cache[key]
    model = YOLO(key)
    with _cache_lock:
        _model_cache[key] = model
        while len(_model_cache) > _CACHE_MAX:
            _model_cache.popitem(last=False)
    return model


def _tensor_to_mask(mask_arr, target_size: tuple[int, int]) -> Image.Image:
    """セグメンテーション結果配列（0..1）を元画像サイズの 8bit L マスクへ変換"""
    arr = mask_arr.cpu().numpy() if hasattr(mask_arr, "cpu") else mask_arr
    # 0..1 → 0..255 uint8
    u8 = (arr > 0.5).astype("uint8") * 255
    im = Image.fromarray(u8, mode="L")
    if im.size != target_size:
        im = im.resize(target_size, Image.Resampling.BILINEAR)
    return im


def detect(
    image: Image.Image,
    model_path: Path,
    *,
    confidence: float = 0.3,
    max_detections: int = 4,
    sort_by: str = "area",
    min_area_ratio: float = 0.001,
) -> list[Detection]:
    """画像から対象領域を CPU 推論で検出し、マスク付きの Detection リストを返す"""
    rgb = image.convert("RGB")
    w, h = rgb.size
    img_area = max(1, w * h)
    yolo = _get_yolo(model_path)

    with _yolo_infer_lock:
        results = yolo.predict(
            source=rgb,
            conf=max(0.01, min(0.99, float(confidence))),
            device="cpu",
            verbose=False,
        )
    if not results:
        return []

    r = results[0]
    boxes = getattr(r, "boxes", None)
    if boxes is None or len(boxes) == 0:
        return []

    names = getattr(r, "names", {}) or {}
    seg_masks = getattr(r, "masks", None)
    seg_data = seg_masks.data if (seg_masks is not None and getattr(seg_masks, "data", None) is not None) else None

    out: list[Detection] = []
    xyxy_list = boxes.xyxy.cpu().tolist() if hasattr(boxes.xyxy, "cpu") else boxes.xyxy.tolist()
    conf_list = boxes.conf.cpu().tolist() if hasattr(boxes.conf, "cpu") else boxes.conf.tolist()
    cls_list = boxes.cls.cpu().tolist() if hasattr(boxes.cls, "cpu") else boxes.cls.tolist()

    for i, box in enumerate(xyxy_list):
        x1, y1, x2, y2 = float(box[0]), float(box[1]), float(box[2]), float(box[3])
        bw = max(0.0, x2 - x1)
        bh = max(0.0, y2 - y1)
        area = int(bw * bh)
        if area <= 0 or (area / img_area) < float(min_area_ratio or 0.0):
            continue
        score = float(conf_list[i]) if i < len(conf_list) else 0.0
        cid = int(cls_list[i]) if i < len(cls_list) else 0
        label = str(names.get(cid, cid))

        is_seg = seg_data is not None and i < len(seg_data)
        if is_seg:
            mask_img = _tensor_to_mask(seg_data[i], (w, h))
        else:
            mask_img = bbox_to_mask((w, h), (x1, y1, x2, y2), ellipse=False)

        out.append(Detection(box=(x1, y1, x2, y2), mask=mask_img, score=score, label=label, area=area, from_seg=is_seg))

    sb = (sort_by or "area").lower()
    if sb == "confidence":
        out.sort(key=lambda d: d.score, reverse=True)
    elif sb == "left_to_right":
        out.sort(key=lambda d: d.box[0])
    else:
        out.sort(key=lambda d: d.area, reverse=True)

    limit = max(1, int(max_detections or 4))
    return out[:limit]


def _get_sam(model_path: Path):
    try:
        from ultralytics import SAM
    except ImportError as e:
        raise RuntimeError(
            tr("server.detector.samEdgeRefinementLibraryUltralytics")
        ) from e

    key = str(model_path.resolve())
    with _cache_lock:
        if key in _sam_cache:
            _sam_cache.move_to_end(key)
            return _sam_cache[key]
    model_path.parent.mkdir(parents=True, exist_ok=True)
    model = SAM(key)
    with _cache_lock:
        _sam_cache[key] = model
        while len(_sam_cache) > _SAM_CACHE_MAX:
            _sam_cache.popitem(last=False)
    return model


def _clean_sam_mask(sam_mask: Image.Image, det: Detection) -> Image.Image:
    """SAM 出力の飛び散りノイズ・範囲外漏れ・細かい砂粒穴を除去し、輪郭の鋭さだけを残す"""
    import cv2
    import numpy as np

    w, h = sam_mask.size
    m = (np.asarray(sam_mask.convert("L")) > 127).astype(np.uint8)
    if not m.any():
        return sam_mask

    # 1. 範囲外への漏れをクリップ（YOLO seg 由来なら少し膨張した seg 領域、bbox 由来なら bbox + 余白）
    bw = max(1.0, det.box[2] - det.box[0])
    bh = max(1.0, det.box[3] - det.box[1])
    seg_core = None
    if det.from_seg:
        pad = max(4, min(14, int(min(bw, bh) * 0.015)))
        seg_core = (np.asarray(det.mask.convert("L").resize((w, h), Image.Resampling.NEAREST)) > 127).astype(np.uint8)
        k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (pad * 2 + 1, pad * 2 + 1))
        roi = cv2.dilate(seg_core, k)
        m = m & roi
    else:
        pad = 8
        x1 = max(0, int(det.box[0]) - pad)
        y1 = max(0, int(det.box[1]) - pad)
        x2 = min(w, int(det.box[2]) + pad)
        y2 = min(h, int(det.box[3]) + pad)
        roi = np.zeros((h, w), dtype=np.uint8)
        roi[y1:y2, x1:x2] = 1
        m = m & roi

    if not m.any():
        return Image.new("L", (w, h), 0)

    # 2. 1〜2px の極小ノイズ粒を除去（輪郭を鈍らせない最小カーネル）
    k3 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, k3)

    # 3. 孤立した飛び散り塊を除去
    #    髪飾り等で分断されたサイドテール等の実パーツ（YOLO seg 本体と重なる塊）は 0.4% 以上なら残し、
    #    余白領域に浮いた背景漏れは落とす
    num, labels, stats, _ = cv2.connectedComponentsWithStats(m, connectivity=8)
    if num > 1:
        areas = stats[1:, cv2.CC_STAT_AREA]
        max_area = int(areas.max())
        cleaned = np.zeros_like(m)
        if seg_core is not None:
            min_in_seg = max(64, int(max_area * 0.004))
            min_out_seg = max(256, int(max_area * 0.10))
            for idx in range(1, num):
                area = int(stats[idx, cv2.CC_STAT_AREA])
                comp = (labels == idx)
                overlap = float((comp & (seg_core > 0)).sum()) / max(1, area)
                if (overlap >= 0.4 and area >= min_in_seg) or area >= min_out_seg:
                    cleaned[comp] = 1
        else:
            min_keep = max(64, int(max_area * 0.01))
            for idx in range(1, num):
                if stats[idx, cv2.CC_STAT_AREA] >= min_keep:
                    cleaned[labels == idx] = 1
        if cleaned.any():
            m = cleaned

    # 4. マスク内部の極小ピンホール（砂粒穴）だけ埋める（目・顔・髪飾り等の大きな抜きは保持）
    inv = 1 - m
    h_num, h_labels, h_stats, _ = cv2.connectedComponentsWithStats(inv, connectivity=4)
    if h_num > 1:
        fg_area = int(m.sum())
        max_hole = max(64, int(fg_area * 0.008))
        for idx in range(1, h_num):
            x, y, ww, hh, area = h_stats[idx]
            touches_border = (x == 0 or y == 0 or (x + ww) >= w or (y + hh) >= h)
            if not touches_border and area <= max_hole:
                m[h_labels == idx] = 1

    return Image.fromarray(m * 255, mode="L")


def refine_with_sam(
    image: Image.Image,
    detections: list[Detection],
    sam_path: Path,
    *,
    mask_threshold: float = 0.0,
) -> list[Detection]:
    """YOLO で検出したバウンディングボックスを SAM（SAM 2.1 等）へ渡し、輪郭マスクへ差し替える"""
    if not detections:
        return []
    rgb = image.convert("RGB")
    w, h = rgb.size
    bboxes = [list(d.box) for d in detections]
    thr = max(-10.0, min(10.0, float(mask_threshold)))
    sam = _get_sam(sam_path)
    with _sam_infer_lock:
        old_th = getattr(getattr(sam, "model", None), "mask_threshold", 0.0)
        try:
            if getattr(sam, "model", None) is not None:
                sam.model.mask_threshold = thr
            pred = getattr(sam, "predictor", None)
            if pred is not None and getattr(pred, "model", None) is not None:
                pred.model.mask_threshold = thr
            results = sam.predict(
                source=rgb,
                bboxes=bboxes,
                device="cpu",
                verbose=False,
            )
        finally:
            if getattr(sam, "model", None) is not None:
                sam.model.mask_threshold = old_th
            pred = getattr(sam, "predictor", None)
            if pred is not None and getattr(pred, "model", None) is not None:
                pred.model.mask_threshold = old_th
    if not results:
        return detections
    r = results[0]
    seg_masks = getattr(r, "masks", None)
    seg_data = seg_masks.data if (seg_masks is not None and getattr(seg_masks, "data", None) is not None) else None
    if seg_data is None or len(seg_data) == 0:
        return detections

    refined: list[Detection] = []
    for i, d in enumerate(detections):
        if i < len(seg_data):
            m = _tensor_to_mask(seg_data[i], (w, h))
            m = _clean_sam_mask(m, d)
            if m.getbbox() is not None:
                refined.append(Detection(box=d.box, mask=m, score=d.score, label=d.label, area=d.area, from_seg=True))
                continue
        refined.append(d)
    return refined


def combine_masks(size: tuple[int, int], detections: list[Detection]) -> Image.Image:
    """複数検出のマスクを 1 枚のグレースケールマスクに合成する（プレビュー・下書き用）"""
    merged = Image.new("L", size, 0)
    for det in detections:
        merged = ImageChops.lighter(merged, det.mask)
    return merged
