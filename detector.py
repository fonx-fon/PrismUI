"""After Detailer 用の物体検出エンジン（CPU YOLO 推論・VRAM 消費ゼロ）。

StabilityMatrix 等の既存 ADetailer / Ultralytics モデルフォルダ（.pt / .onnx）を自動検出し、
bbox モデル・seg モデルの両方からマスク一覧を生成する。
ultralytics が未導入の環境でも安全にインポート・起動でき、画面へ導入案内を返せる。
"""
from collections import OrderedDict
from dataclasses import dataclass
import os
from pathlib import Path
import threading

from PIL import Image, ImageChops

from cropstitch import bbox_to_mask

# ultralytics の設定キャッシュを hub/.cache/ultralytics に閉じて AppData 干渉を防ぐ
_YOLO_CFG_DIR = Path(__file__).parent / ".cache" / "ultralytics"
_YOLO_CFG_DIR.mkdir(parents=True, exist_ok=True)
os.environ.setdefault("YOLO_CONFIG_DIR", str(_YOLO_CFG_DIR))

MODEL_EXT = (".pt", ".onnx")
_CACHE_MAX = 4
_model_cache: OrderedDict[str, object] = OrderedDict()
_cache_lock = threading.Lock()


@dataclass
class Detection:
    box: tuple[float, float, float, float]
    mask: Image.Image  # 元画像サイズ・8bit L（白=255 が検出領域）
    score: float
    label: str
    area: int


def runtime_status() -> dict:
    """検出ランタイムの利用可否を返す"""
    try:
        import ultralytics  # noqa: F401
        return {"available": True, "backend": "ultralytics", "error": None}
    except Exception as e:
        return {
            "available": False,
            "backend": None,
            "error": f"検出ライブラリ（ultralytics）が未導入です（{e}）",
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
        for sub in ("Adetailer", "adetailer", "Ultralytics", "ultralytics"):
            cand = mroot / sub
            if cand.is_dir():
                key = str(cand.resolve()).lower()
                if key not in seen:
                    seen.add(key)
                    found.append(cand)
    return found


def list_models(dirs: list[Path]) -> list[dict]:
    """指定ディレクトリ配下の検出モデル（.pt / .onnx）を列挙する"""
    items: list[dict] = []
    seen_rel: set[str] = set()
    for root in dirs:
        if not root.is_dir():
            continue
        for p in sorted(root.rglob("*"), key=lambda x: x.as_posix().lower()):
            if not p.is_file() or p.suffix.lower() not in MODEL_EXT:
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


def find_model_path(model_name: str, dirs: list[Path]) -> Path | None:
    """モデル名（相対パスまたはファイル名）から実ファイルパスを解決する"""
    target = (model_name or "").replace("\\", "/").strip().lower()
    if not target:
        return None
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
            "After Detailer の検出ライブラリ（ultralytics）が未導入です。"
            "hub フォルダで CPU 版 PyTorch + ultralytics を導入してください"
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

        if seg_data is not None and i < len(seg_data):
            mask_img = _tensor_to_mask(seg_data[i], (w, h))
        else:
            mask_img = bbox_to_mask((w, h), (x1, y1, x2, y2), ellipse=False)

        out.append(Detection(box=(x1, y1, x2, y2), mask=mask_img, score=score, label=label, area=area))

    sb = (sort_by or "area").lower()
    if sb == "confidence":
        out.sort(key=lambda d: d.score, reverse=True)
    elif sb == "left_to_right":
        out.sort(key=lambda d: d.box[0])
    else:
        out.sort(key=lambda d: d.area, reverse=True)

    limit = max(1, int(max_detections or 4))
    return out[:limit]


def combine_masks(size: tuple[int, int], detections: list[Detection]) -> Image.Image:
    """複数検出のマスクを 1 枚のグレースケールマスクに合成する（プレビュー・下書き用）"""
    merged = Image.new("L", size, 0)
    for det in detections:
        merged = ImageChops.lighter(merged, det.mask)
    return merged
