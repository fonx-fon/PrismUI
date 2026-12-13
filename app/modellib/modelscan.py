"""プロファイルのモデルフォルダを走査する（一覧・パス解決・必要容量の見積もり）"""
from pathlib import Path

from modellib import modelinfo
from core.settings import KIND_DIR, MODEL_EXT, get_profile
from core.util import IMG_EXT, safe_join
from core.i18n import tr


def scan_items(key: str, profile: str | None = None):
    """プロファイルの <key> フォルダを再帰的に見て [{name, preview, info?}] を返す"""
    pid, prof = get_profile(profile)
    d = (prof.get(key) or "").strip()
    if not d:
        return [], tr("server.modelscan.notSetSettings", profile=prof.get('label') or pid, name=key)
    root = Path(d)
    if not root.is_dir():
        return [], tr("server.common.folderNotFound", d=d)
    models_, images, sides = [], {}, {}
    for p in root.rglob("*"):
        if not p.is_file():
            continue
        rel = p.relative_to(root).as_posix()
        low = rel.lower()
        suf = p.suffix.lower()
        if suf in MODEL_EXT:
            models_.append(p)
        elif suf in IMG_EXT:
            images[low] = rel
        else:
            for sc in modelinfo.SIDECARS:
                if low.endswith(sc):
                    sides.setdefault(low[: -len(sc)], {})[sc] = p
    items = []
    for p in sorted(models_, key=lambda x: x.relative_to(root).as_posix().lower()):
        stem = p.relative_to(root).with_suffix("").as_posix().lower()
        prev = next((images[stem + v + e] for v in ("", ".preview") for e in IMG_EXT if stem + v + e in images), None)
        item = {"name": p.relative_to(root).as_posix(), "preview": prev}
        info = modelinfo.sidecar_info(sides.get(stem, {}))
        if info:
            item["info"] = modelinfo.brief(info)
        items.append(item)
    return items, None


def model_path(kind: str, rel: str, profile: str | None = None):
    _pid, prof = get_profile(profile)
    d = (prof.get(KIND_DIR.get(kind, "")) or "").strip()
    if not d:
        return None, None
    root = Path(d).resolve()
    f = safe_join(root, rel)
    if not f or not f.is_file():
        return root, None
    return root, f


def _file_size_in_kind(kind: str, name: str, profile: str | None) -> int:
    name = (name or "").strip()
    if not name:
        return 0
    root, f = model_path(kind, name, profile)
    if f and f.is_file():
        try:
            return f.stat().st_size
        except OSError:
            return 0
    if root and root.is_dir():
        low = name.replace("\\", "/").lower()
        base = low.split("/")[-1]
        for p in root.rglob("*"):
            if not p.is_file():
                continue
            rel = p.relative_to(root).as_posix().lower()
            if rel == low or p.name.lower() == base:
                try:
                    return p.stat().st_size
                except OSError:
                    return 0
    return 0


def estimate_model_bytes(profile_id: str | None, params: dict, prof: dict | None = None) -> int:
    """生成に必要なローカルモデル（Checkpoint + VAE + Text Encoder）の合計ファイルサイズ"""
    prof = prof or {}
    total = _file_size_in_kind("ckpt", params.get("checkpoint") or "", profile_id)
    vae = (params.get("vae") or prof.get("vae") or "").strip()
    te = (params.get("text_encoder") or prof.get("text_encoder") or "").strip()
    if vae:
        total += _file_size_in_kind("vae", vae, profile_id)
    if te:
        total += _file_size_in_kind("te", te, profile_id)
    return total
