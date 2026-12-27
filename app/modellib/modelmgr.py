"""モデル管理（管理台帳・差分同期・付随ファイルセット・参照チェック・削除・Civitai/CivArchive 補完）

- 管理台帳（userdata/models_registry.json）を信頼できる単一ソースとして保持し、
  一覧表示のたびに再スキャン／再判定を行わない。
- 新規ファイル検出時のみ、サイドカー（.cm-info.json 等）→ safetensors ヘッダの順で
  ベースモデルを1回だけ判定して台帳へ記録する。
- ユーザーが手動で確定した分類（base_source == "manual"）やメモは再同期・補完でも上書きしない。
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import struct
import threading
import time
import zlib
from pathlib import Path
from typing import Any

import httpx

from modellib import civdl
from modellib import civitai
from modellib import modelinfo
from core.settings import base_model_hints
from core.util import atomic_write_json
from core.i18n import tr

MODEL_EXTS_BY_KIND: dict[str, tuple[str, ...]] = {
    "ckpt": (".safetensors", ".ckpt", ".pt"),
    "lora": (".safetensors", ".ckpt", ".pt"),
    "vae": (".safetensors", ".ckpt", ".pt", ".gguf"),
    "te": (".safetensors", ".ckpt", ".pt", ".gguf"),
}
# 長い拡張子から先に照合する
META_SUFFIXES = (".cm-info.json", ".civitai.info", ".metadata.json", ".json")
PREVIEW_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".gif")

# UI の候補表示や並び順用の代表ベースモデル一覧（自由入力も可）
KNOWN_BASE_MODELS: tuple[str, ...] = tuple(dict.fromkeys((
    "Illustrious",
    "NoobAI",
    "Pony",
    "SDXL",
    "SD 1.5",
    *(b["name"] for b in base_model_hints()),   # プロファイルの定義に書いてある系統（Anima など）
    "QwenImage",
    "Flux",
    "SD 3",
    "Wan",
    "Hunyuan",
    "Chroma",
    "HiDream",
    "AuraFlow",
    "ZImage",
)))   # 定義の系統が下の固定の名前と重なっても 1 つにする

_NEXT_DATA_RE = re.compile(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', re.S)
_LORA_TAG_RE = re.compile(r"<lora:([^:>]+)(?::\s*[-\d.]+)?(?::\s*[-\d.]+)?\s*>", re.I)
_CIVARCHIVE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) PrismUI/0.4"
_MAX_SAFETENSORS_HEADER = 32 * 1024 * 1024  # 32MB 上限（本体は一切読まない）


class ModelManagerError(Exception):
    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code


class NotFoundError(ModelManagerError):
    def __init__(self, message: str):
        super().__init__(message, status_code=404)


def _strip_suffix(name: str, suffixes: tuple[str, ...]) -> str | None:
    low = name.lower()
    for s in suffixes:
        if low.endswith(s):
            return name[: -len(s)]
    return None


def _preview_stem(name: str) -> str | None:
    base = _strip_suffix(name, PREVIEW_EXTS)
    if base is None:
        return None
    if base.lower().endswith(".preview"):
        base = base[: -len(".preview")]
    return base


def _model_stem_norm(rel: str) -> str:
    base = rel.replace("\\", "/").split("/")[-1]
    return re.sub(r"\.(safetensors|ckpt|pt|bin|gguf)$", "", base, flags=re.I).lower()


def _as_tags(v: Any) -> list[str]:
    if not isinstance(v, list):
        return []
    out: list[str] = []
    for t in v:
        if isinstance(t, str) and t.strip():
            out.append(t.strip())
        elif isinstance(t, dict) and isinstance(t.get("name"), str) and t["name"].strip():
            out.append(t["name"].strip())
    return out


def _int_or_none(v: Any) -> int | None:
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def _image_ext_from_bytes(data: bytes) -> str | None:
    """マジックバイトで画像形式を判定（動画やHTML等を弾く）"""
    if len(data) < 12:
        return None
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return ".png"
    if data[:3] == b"\xff\xd8\xff":
        return ".jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return ".gif"
    return None


def root_id_of(root: Path | str) -> str:
    """物理ディレクトリパスの安定した短い識別子"""
    norm = str(Path(root).resolve()).lower().rstrip("\\/")
    return f"{zlib.crc32(norm.encode('utf-8')):08x}"


def entry_id_of(kind: str, root: Path | str, rel: str) -> str:
    return f"{kind}|{root_id_of(root)}|{rel}"


def make_root_label(root: Path | str) -> str:
    """StabilityMatrix の Models\\ 配下ならそれ以降を、そうでなければ末尾2階層を分かりやすく表示"""
    p = Path(root)
    parts = p.parts
    for i, part in enumerate(parts):
        if part.lower() == "models" and i + 1 < len(parts):
            return "/".join(parts[i + 1 :])
    tail = [x for x in parts[-2:] if x and x not in ("\\", "/")]
    return "/".join(tail) or str(p)


# 同じ仕組みで互いに使えるベースモデルのまとまり（正規化した名前 → 系統）。ここにないものはその名前が系統
_BASE_FAMILY = {"Illustrious": "SDXL", "NoobAI": "SDXL", "Pony": "SDXL"}


def base_family(raw: str | None) -> str:
    """ベースモデルの系統（Illustrious・NoobAI・Pony → SDXL）。わからなければ空（Civitai の Other・Unknown も不明）"""
    norm = normalize_base_model(raw)
    if norm.lower() in ("other", "unknown"):
        return ""
    return _BASE_FAMILY.get(norm, norm)


def normalize_base_model(raw: str | None) -> str:
    """Civitai 等の表記ゆれを管理しやすいベースモデル名へ正規化（未知の表記はそのまま残す）"""
    s = (raw or "").strip()
    if not s:
        return ""
    low = s.lower()
    if "illustrious" in low or low in ("il", "ilxl"):
        return "Illustrious"
    if "noob" in low:
        return "NoobAI"
    if "pony" in low:
        return "Pony"
    # プロファイルの定義に書いてある系統（Anima など）。広い言葉で見る下の判定より先に見る
    for b in base_model_hints():
        if any(h in low for h in b["hints"]):
            return b["name"]
    if "qwen" in low:
        return "QwenImage"
    if "flux" in low:
        return "Flux"
    if "sdxl" in low or "sd_xl" in low or "sd xl" in low:
        return "SDXL"
    if low.startswith(("sd 1.", "sd1.", "sd_v1", "sd15", "sd 15")) or "stable-diffusion-v1" in low:
        return "SD 1.5"
    if low.startswith(("sd 2.", "sd2.", "sd_v2")):
        return "SD 2"
    if low.startswith(("sd 3", "sd3")):
        return "SD 3"
    if "wan" in low and ("video" in low or "2.1" in low or "2.2" in low or low == "wan"):
        return "Wan"
    if "hunyuan" in low:
        return "Hunyuan"
    if "hidream" in low:
        return "HiDream"
    if "chroma" in low:
        return "Chroma"
    if "auraflow" in low:
        return "AuraFlow"
    if "z-image" in low or "zimage" in low:
        return "ZImage"
    return s


def _base_from_tensors(keys: list[str]) -> str:
    """プロファイルの定義に書いたテンソル名の手がかりから、ベースモデル名を探す（なければ空）"""
    return next((b["name"] for b in base_model_hints() if any(h in k for k in keys for h in b["tensors"])), "")


def infer_base_from_safetensors(path: Path, kind: str) -> str:
    """safetensors の先頭 JSON ヘッダのみからベースモデル系統を推定（本体は読まない・初回同期時のみ使用）"""
    if path.suffix.lower() != ".safetensors":
        return ""
    try:
        with path.open("rb") as f:
            raw_len = f.read(8)
            if len(raw_len) < 8:
                return ""
            n = struct.unpack("<Q", raw_len)[0]
            if n <= 0 or n > _MAX_SAFETENSORS_HEADER:
                return ""
            head = json.loads(f.read(n))
    except Exception:
        return ""
    if not isinstance(head, dict):
        return ""

    # 1. __metadata__ の明示ヒントを優先
    meta = head.get("__metadata__")
    if isinstance(meta, dict):
        for k in ("ss_base_model_version", "modelspec.architecture", "modelspec.title", "ss_sd_model_name"):
            v = str(meta.get(k) or "").strip()
            if not v or v.lower() == "none":
                continue
            cand = normalize_base_model(v)
            if cand in KNOWN_BASE_MODELS or cand != v:
                return cand

    # 2. テンソルキー名の構造から推定
    keys = [k for k in head.keys() if k != "__metadata__"]
    if not keys:
        return ""

    if kind == "lora":
        has_te2 = any("lora_te2_" in k or "te2_" in k for k in keys)
        if has_te2:
            return "SDXL"
        if any("double_blocks" in k or "single_blocks" in k for k in keys):
            return "Flux"
        if any("transformer_blocks" in k and ("img_mod" in k or "txt_mod" in k) for k in keys):
            return "QwenImage"
        if own := _base_from_tensors(keys):
            return own
        if any("joint_blocks" in k for k in keys):
            return "SD 3"
        if any("lora_te_" in k or "lora_unet_" in k for k in keys):
            # SDXL の UNet-only LoRA は label_emb / input_blocks_8 等を持つことがある
            if any("label_emb" in k or "add_embedding" in k for k in keys):
                return "SDXL"
            return "SD 1.5"
        return ""

    if kind == "ckpt":
        has_embed1 = any(k.startswith("conditioner.embedders.1.") or ".embedders.1." in k for k in keys)
        if has_embed1:
            return "SDXL"
        if any(k.startswith("cond_stage_model.transformer.text_model.") for k in keys):
            return "SD 1.5"
        if any("double_blocks.0." in k for k in keys):
            return "Flux"
        if any("transformer_blocks.0.img_mod" in k for k in keys) or (
            any("img_in." in k for k in keys) and any("txt_in." in k for k in keys) and any("transformer_blocks.0." in k for k in keys)
        ):
            return "QwenImage"
        if own := _base_from_tensors(keys):
            return own
        if any("joint_blocks.0." in k for k in keys):
            return "SD 3"
        if any("blocks.0.self_attn.q" in k for k in keys) and any("text_embedding" in k or "patch_embedding" in k for k in keys):
            return "Wan"
        # UNet 単体（SDXL diffusion_model のみ）
        if any("label_emb.0.0.weight" in k for k in keys):
            return "SDXL"
        return ""

    return ""


def collect_fileset(root: Path, rel: str, kind: str) -> dict[str, Any]:
    """モデル本体と同一フォルダ・同一 stem の付随ファイル一式（メタデータ・プレビュー）を返す"""
    root_res = root.resolve()
    model_path = (root_res / rel).resolve()
    if root_res not in model_path.parents or not model_path.is_file():
        raise NotFoundError(tr("server.modelmgr.modelNotFound", rel=rel))

    exts = MODEL_EXTS_BY_KIND.get(kind, (".safetensors", ".ckpt", ".pt"))
    if model_path.suffix.lower() not in exts:
        raise ModelManagerError(tr("server.modelmgr.notSupportedModelFile"), 400)

    stem_low = model_path.stem.lower()
    parent = model_path.parent
    meta_files: list[Path] = []
    preview_files: list[Path] = []

    try:
        entries = list(parent.iterdir())
    except OSError as e:
        raise ModelManagerError(tr("server.modelmgr.cannotReadFolder", e=e), 500)

    for p in entries:
        if not p.is_file() or p == model_path:
            continue
        ms = _strip_suffix(p.name, META_SUFFIXES)
        if ms is not None and ms.lower() == stem_low:
            meta_files.append(p)
            continue
        ps = _preview_stem(p.name)
        if ps is not None and ps.lower() == stem_low:
            preview_files.append(p)

    meta_files.sort(key=lambda x: x.name.lower())
    preview_files.sort(key=lambda x: x.name.lower())
    all_files = [model_path, *meta_files, *preview_files]

    def _safe_size(p: Path) -> int:
        try:
            return p.stat().st_size
        except OSError:
            return 0

    model_size = _safe_size(model_path)
    total_size = sum(_safe_size(p) for p in all_files)

    return {
        "root": root_res,
        "model": model_path,
        "rel": model_path.relative_to(root_res).as_posix(),
        "stem": model_path.stem,
        "meta_files": meta_files,
        "preview_files": preview_files,
        "all_files": all_files,
        "size": model_size,
        "total_size": total_size,
    }


def _pick_preview(root: Path, model_path: Path, prev_rels: list[str]) -> str | None:
    if not prev_rels:
        return None
    prev_map = {r.lower(): r for r in prev_rels}
    stem_rel_low = model_path.relative_to(root).with_suffix("").as_posix().lower()
    for v in ("", ".preview"):
        for e in PREVIEW_EXTS:
            hit = prev_map.get(stem_rel_low + v + e)
            if hit:
                return hit
    return prev_rels[0]


def _sidecar_signature(root: Path, rels: list[str], stats: dict[str, tuple[int, float]]) -> str:
    """付随ファイル群の名前・サイズ・mtime から軽量な変更検知署名を作る"""
    parts = []
    for r in rels:
        sz, mt = stats.get(r, (0, 0.0))
        parts.append(f"{r}:{sz}:{int(mt)}")
    return "|".join(parts)


def _scan_dir_raw(root: Path, kind: str) -> tuple[list[dict[str, Any]], str | None]:
    """物理フォルダを走査し、差分同期用の生ファイルセット情報を返す（ここでは safetensors ヘッダは読まない）"""
    if not root.is_dir():
        return [], tr("server.common.folderNotFound", d=root)

    exts = MODEL_EXTS_BY_KIND.get(kind, (".safetensors", ".ckpt", ".pt"))
    models_: list[Path] = []
    images_by_dir_stem: dict[tuple[str, str], list[str]] = {}
    sides_by_dir_stem: dict[tuple[str, str], dict[str, Path]] = {}
    all_meta_by_dir_stem: dict[tuple[str, str], list[str]] = {}
    file_stats: dict[str, tuple[int, float]] = {}

    for dirpath, _dirnames, filenames in os.walk(root):
        dp = Path(dirpath)
        dir_rel = dp.relative_to(root).as_posix() if dp != root else ""
        dir_key = dir_rel.lower()
        for fname in filenames:
            p = dp / fname
            rel = f"{dir_rel}/{fname}" if dir_rel else fname
            try:
                st = p.stat()
                file_stats[rel] = (st.st_size, st.st_mtime)
            except OSError:
                file_stats[rel] = (0, 0.0)
            suf = p.suffix.lower()
            if suf in exts:
                models_.append(p)
                continue
            ms = _strip_suffix(fname, META_SUFFIXES)
            if ms is not None:
                key = (dir_key, ms.lower())
                all_meta_by_dir_stem.setdefault(key, []).append(rel)
                low_name = fname.lower()
                for sc in modelinfo.SIDECARS:
                    if low_name.endswith(sc):
                        sides_by_dir_stem.setdefault(key, {})[sc] = p
                        break
                continue
            ps = _preview_stem(fname)
            if ps is not None:
                key = (dir_key, ps.lower())
                images_by_dir_stem.setdefault(key, []).append(rel)

    out: list[dict[str, Any]] = []
    for p in sorted(models_, key=lambda x: x.relative_to(root).as_posix().lower()):
        rel = p.relative_to(root).as_posix()
        dir_rel = p.parent.relative_to(root).as_posix() if p.parent != root else ""
        key = (dir_rel.lower(), p.stem.lower())
        size, mtime = file_stats.get(rel, (0, 0.0))
        meta_rels = sorted(all_meta_by_dir_stem.get(key, []), key=str.lower)
        prev_rels = sorted(images_by_dir_stem.get(key, []), key=str.lower)
        sidecar_rels = [*meta_rels, *prev_rels]
        total_size = size + sum(file_stats.get(r, (0, 0.0))[0] for r in sidecar_rels)
        out.append({
            "path": p,
            "name": rel,
            "filename": p.name,
            "folder": dir_rel,
            "size": size,
            "total_size": total_size,
            "mtime": mtime,
            "meta_rels": meta_rels,
            "prev_rels": prev_rels,
            "sidecars": sidecar_rels,
            "sidecar_sig": _sidecar_signature(root, sidecar_rels, file_stats),
            "sides_paths": sides_by_dir_stem.get(key, {}),
            "preview": _pick_preview(root, p, prev_rels),
        })
    return out, None


def _build_entry_from_raw(
    raw: dict[str, Any],
    *,
    kind: str,
    root_str: str,
    root_label: str,
    profiles: list[str],
    existing: dict[str, Any] | None = None,
    sha256_override: str | None = None,
) -> dict[str, Any]:
    """生ファイル情報から台帳エントリを構築する（新規・変更時のみ呼ばれる）"""
    eid = entry_id_of(kind, root_str, raw["name"])
    info = modelinfo.sidecar_info(raw["sides_paths"])
    brief = modelinfo.brief(info) if info else None
    has_cm_info = any(r.lower().endswith(".cm-info.json") for r in raw["meta_rels"])
    has_info = bool(brief and (brief.get("model_id") or brief.get("base_model") or brief.get("model_name")))

    # 既存エントリのユーザー確定情報・メモ・ハッシュを保護
    prev_source = (existing or {}).get("base_source") or ""
    prev_base = (existing or {}).get("base_model") or ""
    same_body = bool(existing and existing.get("size") == raw["size"] and int(existing.get("mtime") or 0) == int(raw["mtime"]))
    memo = str((existing or {}).get("memo") or "")
    sha256 = (sha256_override or "").lower()
    if not sha256 and same_body:
        sha256 = str((existing or {}).get("sha256") or "").lower()
    if not sha256:
        # サイドカーに SHA256 があればそれを拾う
        for p in raw["sides_paths"].values():
            try:
                d = json.loads(p.read_text(encoding="utf-8-sig"))
                s = (d.get("Hashes") or {}).get("SHA256") if isinstance(d, dict) else None
                if isinstance(s, str) and len(s.strip()) == 64:
                    sha256 = s.strip().lower()
                    break
            except Exception:
                pass

    # ベースモデル判定（手動確定は最優先保護 → Civitaiサイドカー → safetensorsヘッダ初回判定）
    if prev_source == "manual" and prev_base:
        base_model, base_source = prev_base, "manual"
    elif brief and brief.get("base_model"):
        base_model = normalize_base_model(brief.get("base_model"))
        base_source = "civitai" if base_model else "unknown"
    elif same_body and prev_source == "header" and prev_base:
        base_model, base_source = prev_base, "header"
    else:
        inferred = infer_base_from_safetensors(raw["path"], kind)
        if inferred:
            base_model, base_source = inferred, "header"
        else:
            base_model, base_source = "", "unknown"

    entry: dict[str, Any] = {
        "id": eid,
        "kind": kind,
        "root": root_str,
        "root_label": root_label,
        "profiles": list(profiles),
        "name": raw["name"],
        "filename": raw["filename"],
        "folder": raw["folder"],
        "size": raw["size"],
        "total_size": raw["total_size"],
        "mtime": raw["mtime"],
        "sidecar_sig": raw["sidecar_sig"],
        "preview": raw["preview"],
        "sidecars": raw["sidecars"],
        "has_cm_info": has_cm_info,
        "has_info": has_info,
        "has_preview": bool(raw["preview"]),
        "sha256": sha256,
        "base_model": base_model,
        "base_source": base_source,
        "memo": memo,
    }
    if brief:
        entry["info"] = brief
    return entry


class ModelRegistry:
    """userdata/models_registry.json で管理するモデル台帳"""

    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.RLock()
        self.synced_at: float = 0.0
        self.entries: dict[str, dict[str, Any]] = {}
        self._load()

    def _load(self):
        with self._lock:
            if not self.path.is_file():
                self.synced_at = 0.0
                self.entries = {}
                return
            try:
                data = json.loads(self.path.read_text(encoding="utf-8"))
                self.synced_at = float(data.get("synced_at") or 0.0)
                raw_entries = data.get("entries") or {}
                if isinstance(raw_entries, dict):
                    self.entries = {k: v for k, v in raw_entries.items() if isinstance(v, dict) and v.get("id")}
                else:
                    self.entries = {}
            except Exception:
                self.synced_at = 0.0
                self.entries = {}

    def _save(self):
        with self._lock:
            payload = {
                "version": 1,
                "synced_at": self.synced_at,
                "entries": self.entries,
            }
            atomic_write_json(self.path, payload)

    def is_empty(self) -> bool:
        with self._lock:
            return self.synced_at == 0.0 and len(self.entries) == 0

    def get(self, entry_id: str) -> dict[str, Any] | None:
        with self._lock:
            e = self.entries.get(entry_id)
            return dict(e) if e else None

    def list_entries(self) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(v) for v in self.entries.values()]

    def sync(self, roots: list[dict[str, Any]]) -> dict[str, Any]:
        """設定済みモデルフォルダ群と台帳を差分同期する。
        未変更の既知ファイルは一切再判定せずスキップする。"""
        added = 0
        updated = 0
        unchanged = 0
        errors: list[str] = []
        new_entries: dict[str, dict[str, Any]] = {}
        new_items_list: list[dict[str, Any]] = []

        with self._lock:
            old_entries = dict(self.entries)

        for spec in roots:
            kind = spec["kind"]
            root_str = spec["root"]
            root_label = spec.get("root_label") or make_root_label(root_str)
            profiles = list(spec.get("profiles") or [])
            if not root_str:
                continue
            root_p = Path(root_str)
            if not root_p.is_dir():
                if kind in ("ckpt", "lora"):
                    errors.append(tr("server.modelmgr.folderNotFound", root_label=root_label, root_str=root_str))
                continue
            raws, err = _scan_dir_raw(root_p, kind)
            if err:
                errors.append(err)
                continue
            for raw in raws:
                eid = entry_id_of(kind, root_str, raw["name"])
                ex = old_entries.get(eid)
                if (
                    ex
                    and ex.get("size") == raw["size"]
                    and int(ex.get("mtime") or 0) == int(raw["mtime"])
                    and ex.get("sidecar_sig") == raw["sidecar_sig"]
                ):
                    # 既知かつ未変更 → 判定処理ゼロでそのまま維持
                    kept = {**ex, "root": root_str, "root_label": root_label, "profiles": profiles}
                    new_entries[eid] = kept
                    unchanged += 1
                    continue

                built = _build_entry_from_raw(
                    raw, kind=kind, root_str=root_str, root_label=root_label, profiles=profiles, existing=ex
                )
                new_entries[eid] = built
                if ex:
                    updated += 1
                else:
                    added += 1
                    new_items_list.append(built)

        # 消失エントリの検出＋移動/リネーム時の手動設定引き継ぎ（同一 kind & (sha256一致 or ファイル名+サイズ一致)）
        removed_entries = [v for k, v in old_entries.items() if k not in new_entries]
        if removed_entries and new_items_list:
            by_sha = {(e["kind"], e["sha256"]): e for e in removed_entries if e.get("sha256")}
            by_ns = {(e["kind"], e["filename"].lower(), e["size"]): e for e in removed_entries}
            for item in new_items_list:
                src = by_sha.get((item["kind"], item.get("sha256") or "")) if item.get("sha256") else None
                if not src:
                    src = by_ns.get((item["kind"], item["filename"].lower(), item["size"]))
                if not src:
                    continue
                if src.get("base_source") == "manual" and src.get("base_model"):
                    item["base_model"] = src["base_model"]
                    item["base_source"] = "manual"
                if src.get("memo") and not item.get("memo"):
                    item["memo"] = src["memo"]
                if src.get("sha256") and not item.get("sha256"):
                    item["sha256"] = src["sha256"]

        removed = len(removed_entries)
        with self._lock:
            self.entries = new_entries
            self.synced_at = time.time()
            self._save()

        return {
            "added": added,
            "updated": updated,
            "removed": removed,
            "unchanged": unchanged,
            "total": len(new_entries),
            "synced_at": self.synced_at,
            "errors": errors,
        }

    def upsert_single(
        self,
        *,
        kind: str,
        root: Path,
        rel: str,
        profiles: list[str],
        root_label: str | None = None,
        sha256: str | None = None,
    ) -> dict[str, Any]:
        """単一ファイル（ダウンロード完了・Civitai 補完直後）を台帳へ即座に反映して保存"""
        root_str = str(root)
        fs = collect_fileset(root, rel, kind)
        p = fs["model"]
        dir_rel = p.parent.relative_to(fs["root"]).as_posix() if p.parent != fs["root"] else ""
        try:
            mtime = p.stat().st_mtime
        except OSError:
            mtime = 0.0

        meta_rels = [mp.relative_to(fs["root"]).as_posix() for mp in fs["meta_files"]]
        prev_rels = [pp.relative_to(fs["root"]).as_posix() for pp in fs["preview_files"]]
        sidecars = [*meta_rels, *prev_rels]
        stats: dict[str, tuple[int, float]] = {}
        for sp in (*fs["meta_files"], *fs["preview_files"]):
            r = sp.relative_to(fs["root"]).as_posix()
            try:
                st = sp.stat()
                stats[r] = (st.st_size, st.st_mtime)
            except OSError:
                stats[r] = (0, 0.0)
        sides_paths = {}
        for mp in fs["meta_files"]:
            low = mp.name.lower()
            for sc in modelinfo.SIDECARS:
                if low.endswith(sc):
                    sides_paths[sc] = mp
                    break

        raw = {
            "path": p,
            "name": fs["rel"],
            "filename": p.name,
            "folder": dir_rel,
            "size": fs["size"],
            "total_size": fs["total_size"],
            "mtime": mtime,
            "meta_rels": meta_rels,
            "prev_rels": prev_rels,
            "sidecars": sidecars,
            "sidecar_sig": _sidecar_signature(fs["root"], sidecars, stats),
            "sides_paths": sides_paths,
            "preview": _pick_preview(fs["root"], p, prev_rels),
        }
        eid = entry_id_of(kind, root_str, fs["rel"])
        with self._lock:
            existing = self.entries.get(eid)
            entry = _build_entry_from_raw(
                raw,
                kind=kind,
                root_str=root_str,
                root_label=root_label or (existing or {}).get("root_label") or make_root_label(root_str),
                profiles=profiles or (existing or {}).get("profiles") or [],
                existing=existing,
                sha256_override=sha256,
            )
            self.entries[eid] = entry
            if not self.synced_at:
                self.synced_at = time.time()
            self._save()
            return dict(entry)

    def update_entry(
        self,
        entry_id: str,
        *,
        base_model: str | None = None,
        memo: str | None = None,
        reset_base: bool = False,
    ) -> dict[str, Any]:
        """台帳エントリのベースモデル（手動確定）やメモを更新する"""
        with self._lock:
            ex = self.entries.get(entry_id)
            if not ex:
                raise NotFoundError(tr("server.modelmgr.noMatchingModelModelRegistry"))
            entry = dict(ex)
            if reset_base:
                # サイドカー → safetensors ヘッダから再判定して自動に戻す
                info_bm = (entry.get("info") or {}).get("base_model")
                if info_bm:
                    entry["base_model"] = normalize_base_model(info_bm)
                    entry["base_source"] = "civitai" if entry["base_model"] else "unknown"
                else:
                    p = Path(entry["root"]) / entry["name"]
                    inferred = infer_base_from_safetensors(p, entry["kind"]) if p.is_file() else ""
                    entry["base_model"] = inferred
                    entry["base_source"] = "header" if inferred else "unknown"
            elif base_model is not None:
                val = base_model.strip()
                if val:
                    entry["base_model"] = val
                    entry["base_source"] = "manual"
                else:
                    entry["base_model"] = ""
                    entry["base_source"] = "unknown"
            if memo is not None:
                entry["memo"] = memo.strip()
            self.entries[entry_id] = entry
            self._save()
            return dict(entry)

    def bulk_update_base(self, entry_ids: list[str], base_model: str) -> list[dict[str, Any]]:
        val = (base_model or "").strip()
        updated: list[dict[str, Any]] = []
        with self._lock:
            for eid in entry_ids:
                ex = self.entries.get(eid)
                if not ex:
                    continue
                entry = dict(ex)
                if val:
                    entry["base_model"] = val
                    entry["base_source"] = "manual"
                else:
                    entry["base_model"] = ""
                    entry["base_source"] = "unknown"
                self.entries[eid] = entry
                updated.append(dict(entry))
            if updated:
                self._save()
        return updated

    def remove(self, entry_ids: list[str]) -> int:
        cnt = 0
        with self._lock:
            for eid in entry_ids:
                if eid in self.entries:
                    del self.entries[eid]
                    cnt += 1
            if cnt:
                self._save()
        return cnt


def build_lora_ref_index(dict_entries: list[dict[str, Any]], presets: list[dict[str, Any]]) -> dict[str, dict[str, list[str]]]:
    """辞書・プリセットから参照されている LoRA stem（小文字）の索引を作る"""
    idx: dict[str, dict[str, list[str]]] = {}

    def _add(stem_low: str, bucket: str, label: str):
        rec = idx.setdefault(stem_low, {"dict": [], "presets": []})
        if label not in rec[bucket]:
            rec[bucket].append(label)

    for e in dict_entries or []:
        dname = str(e.get("name") or "").strip()
        content = str(e.get("content") or "")
        for m in _LORA_TAG_RE.finditer(content):
            st = _model_stem_norm(m.group(1))
            if st and dname:
                _add(st, "dict", f"${dname}")

    for pr in presets or []:
        pname = str(pr.get("name") or "").strip()
        text = "\n".join([str(pr.get("positive") or ""), str(pr.get("negative") or "")])
        for m in _LORA_TAG_RE.finditer(text):
            st = _model_stem_norm(m.group(1))
            if st and pname:
                _add(st, "presets", pname)

    return idx


def delete_fileset(root: Path, rel: str, kind: str, include_sidecars: bool = True) -> dict[str, Any]:
    """モデルファイル（および任意で付随サイドカー・プレビュー一式）を削除する"""
    fs = collect_fileset(root, rel, kind)
    targets = fs["all_files"] if include_sidecars else [fs["model"]]
    deleted: list[str] = []
    freed = 0
    errors: list[str] = []

    for p in targets:
        try:
            sz = p.stat().st_size if p.exists() else 0
            p.unlink()
            deleted.append(p.relative_to(fs["root"]).as_posix())
            freed += sz
        except OSError as e:
            errors.append(f"{p.name}: {e}")

    if fs["model"].exists():
        raise ModelManagerError(tr("server.modelmgr.couldNotDeleteModelAnother", errors='; '.join(errors)), 409)

    return {
        "rel": fs["rel"],
        "deleted": deleted,
        "freed_bytes": freed,
        "warnings": errors,
    }


def sha256_file(path: Path) -> str:
    """ファイルの SHA256 ハッシュ（小文字 hex）を計算する"""
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(8 << 20):
            h.update(chunk)
    return h.hexdigest().lower()


def _existing_sha256(fs: dict[str, Any]) -> str | None:
    """既存のサイドカーに記録されている SHA256 があれば返す"""
    for p in fs["meta_files"]:
        try:
            d = json.loads(p.read_text(encoding="utf-8-sig"))
        except Exception:
            continue
        if not isinstance(d, dict):
            continue
        hashes = d.get("Hashes")
        if isinstance(hashes, dict):
            s = hashes.get("SHA256")
            if isinstance(s, str) and len(s.strip()) == 64:
                return s.strip().lower()
        for f in d.get("files") or []:
            h = (f or {}).get("hashes") or {}
            s = h.get("SHA256")
            if isinstance(s, str) and len(s.strip()) == 64:
                return s.strip().lower()
    return None


def _build_cm_info_from_version(version: dict[str, Any], model: dict[str, Any] | None, sha256: str,
                                fetched_by: str = "sha256", host: str | None = None) -> dict[str, Any]:
    """Civitai の version + model レスポンスから StabilityMatrix 互換 .cm-info.json を構築する"""
    m = version.get("model") or {}
    files = version.get("files") or []
    file0 = next((f for f in files if isinstance(f, dict) and f.get("primary")), None) or (files[0] if files else {})
    hashes = (file0.get("hashes") or {}) if isinstance(file0, dict) else {}
    meta = (file0.get("metadata") or {}) if isinstance(file0, dict) else {}
    nsfw = bool((model or {}).get("nsfw") if model is not None else m.get("nsfw"))
    info: dict[str, Any] = {
        "ModelId": _int_or_none(version.get("modelId") or (model or {}).get("id")),
        "ModelName": (model or {}).get("name") or m.get("name"),
        "ModelDescription": (model or {}).get("description") or "",
        "Nsfw": nsfw,
        "Tags": _as_tags((model or {}).get("tags")),
        "ModelType": str((model or {}).get("type") or m.get("type") or "").upper(),
        "VersionId": _int_or_none(version.get("id")),
        "VersionName": version.get("name"),
        "VersionDescription": version.get("description") or "",
        "BaseModel": version.get("baseModel"),
        "FileMetadata": {
            "fp": meta.get("fp"),
            "size": meta.get("size"),
            "format": meta.get("format"),
        },
        "Hashes": {
            "SHA256": (sha256 or hashes.get("SHA256") or "").upper(),
            "CRC32": hashes.get("CRC32"),
            "BLAKE3": hashes.get("BLAKE3"),
        },
        "TrainedWords": version.get("trainedWords") or [],
        "Stats": (model or {}).get("stats") or version.get("stats") or {},
        "Source": 0,
        "_fetched_by": f"PrismUI ({fetched_by})",
    }
    if h := civdl.normalize_host(host):
        info["_host"] = h
    return info


def _image_urls_from_version(version: dict[str, Any]) -> list[str]:
    """静止画を優先してプレビュー候補 URL 一覧を返す"""
    imgs: list[str] = []
    vids: list[str] = []
    for im in version.get("images") or []:
        url = (im or {}).get("url")
        if not (isinstance(url, str) and url.startswith("http")):
            continue
        is_vid = (im.get("type") == "video") or url.lower().endswith((".mp4", ".webm"))
        (vids if is_vid else imgs).append(url)
    return imgs + vids


def _pick_civarchive_model(props: dict[str, Any]) -> dict[str, Any]:
    models = props.get("models") or []
    for m in models:
        if (m.get("platform") or "").lower() == "civitai":
            return m
    return models[0]


def _build_cm_info_from_civarchive(props: dict[str, Any], sha256: str) -> tuple[dict[str, Any], list[str]]:
    m = _pick_civarchive_model(props)
    v = m.get("version") or {}
    files = v.get("files") or []
    f0 = files[0] if files else {}
    info = {
        "ModelId": _int_or_none(m.get("id")),
        "ModelName": m.get("name"),
        "ModelDescription": m.get("description") or "",
        "Nsfw": bool(m.get("is_nsfw")),
        "Tags": [t for t in (m.get("tags") or []) if isinstance(t, str)],
        "ModelType": str(m.get("type") or "").upper(),
        "VersionId": _int_or_none(v.get("id")),
        "VersionName": v.get("name"),
        "VersionDescription": v.get("description") or "",
        "BaseModel": v.get("base_model"),
        "FileMetadata": {"fp": None, "size": None, "format": "SafeTensor"},
        "Hashes": {"SHA256": (f0.get("sha256") or sha256).upper(), "CRC32": None, "BLAKE3": None},
        "TrainedWords": [t for t in (v.get("trigger") or []) if isinstance(t, str)] if isinstance(v.get("trigger"), list) else [],
        "Stats": {"downloadCount": m.get("download_count"), "rating": m.get("rating")},
        "Source": 0,
        "_origin": "civarchive",
        "_fetched_by": "PrismUI (civarchive)",
        "_deleted_from_civitai": bool(m.get("deleted_at") or v.get("deleted_at")),
    }
    urls: list[str] = []
    for im in (v.get("images") or []):
        url = (im or {}).get("image_url") or (im or {}).get("url")
        if isinstance(url, str) and url.startswith("http"):
            urls.append(url)
    return info, urls


async def _fetch_civarchive_props(client: httpx.AsyncClient, sha256: str) -> dict[str, Any]:
    """Civitai から削除されたモデル向けのフォールバック（civarchive.com の __NEXT_DATA__ を読む）"""
    url = f"https://civarchive.com/search?q={sha256.lower()}"
    try:
        r = await client.get(url, headers={"User-Agent": _CIVARCHIVE_UA}, follow_redirects=True, timeout=25)
    except httpx.HTTPError as e:
        raise ModelManagerError(tr("server.modelmgr.cannotConnectCivArchive", name=e.__class__.__name__), 502)
    if r.status_code == 404:
        raise NotFoundError(tr("server.modelmgr.notFoundCivArchiveEither"))
    if r.status_code != 200:
        raise ModelManagerError(tr("server.modelmgr.couldNotFetchCivArchiveHttp", status_code=r.status_code), 502)
    m = _NEXT_DATA_RE.search(r.text)
    if not m:
        raise ModelManagerError(tr("server.modelmgr.couldNotReadCivArchivePage"), 502)
    try:
        data = json.loads(m.group(1))
    except json.JSONDecodeError:
        raise ModelManagerError(tr("server.modelmgr.failedParseCivArchiveResponse"), 502)
    props = (data.get("props") or {}).get("pageProps") or {}
    if not props.get("models"):
        raise NotFoundError(tr("server.modelmgr.notFoundCivArchiveEither"))
    return props


async def _download_preview_image(
    client: httpx.AsyncClient,
    fs: dict[str, Any],
    urls: list[str],
    *,
    headers: dict[str, str],
    overwrite: bool = False,
) -> str:
    """候補 URL から静止画を検証して <stem>.preview.<ext> として保存する"""
    if not urls:
        return tr("server.modelmgr.noneListed")
    if fs["preview_files"] and not overwrite:
        return tr("server.modelmgr.keptExisting")
    last_err = ""
    for url in urls[:6]:
        try:
            r = await client.get(url, headers=headers, follow_redirects=True, timeout=25)
            if r.status_code >= 400:
                last_err = f"HTTP {r.status_code}"
                continue
            ext = _image_ext_from_bytes(r.content)
            if not ext:
                last_err = tr("server.modelmgr.notImageVideoEtc")
                continue
            if overwrite:
                for old in fs["preview_files"]:
                    try:
                        old.unlink(missing_ok=True)
                    except OSError:
                        pass
            dst = fs["model"].parent / f"{fs['stem']}.preview{ext}"
            dst.write_bytes(r.content)
            return tr("server.modelmgr.fetched")
        except httpx.HTTPError as e:
            last_err = e.__class__.__name__
        except OSError as e:
            return tr("server.modelmgr.saveFailed", e=e)
    return tr("server.modelmgr.fetchFailed", reason=last_err or tr("server.modelmgr.noUsableImage"))


async def enrich_model(
    client: httpx.AsyncClient,
    api_key: str,
    root: Path,
    rel: str,
    kind: str,
    *,
    mode: str = "auto",
    ref: str = "",
    overwrite: bool = False,
    known_sha256: str = "",
) -> dict[str, Any]:
    """モデルに Civitai / CivArchive の情報ファイル（.cm-info.json）およびプレビュー画像を補完する。
    台帳に計算済み SHA256 がある場合はハッシュ再計算を省略する。"""
    import asyncio

    fs = collect_fileset(root, rel, kind)
    cm_path = fs["model"].parent / f"{fs['stem']}.cm-info.json"
    headers = civitai.auth_headers(api_key)

    if mode == "preview_only":
        if fs["preview_files"] and not overwrite:
            raise ModelManagerError(tr("server.modelmgr.previewImageAlreadyExistsConfirm"), 409)
    else:
        if cm_path.exists() and not overwrite:
            raise ModelManagerError(tr("server.modelmgr.infoFileCmInfoJson"), 409)

    async def _civ_get(path: str) -> dict[str, Any]:
        try:
            return await civitai.get_json(client, path, api_key=api_key,
                                          not_found=tr("server.modelmgr.notRegisteredCivitai404"))
        except civitai.CivitaiError as e:
            if e.status_code == 404:
                raise NotFoundError(str(e))  # 呼び出し側は 404 を CivArchive へのフォールバックに使う
            raise ModelManagerError(str(e), e.status_code)

    async def _resolve_sha() -> str:
        s = (known_sha256 or "").strip().lower()
        if len(s) == 64:
            return s
        return _existing_sha256(fs) or await asyncio.to_thread(sha256_file, fs["model"])

    # ---------- プレビュー画像のみ補完 ----------
    if mode == "preview_only":
        vid = None
        if fs["meta_files"]:
            sides = {}
            for p in fs["meta_files"]:
                low = p.name.lower()
                for sc in modelinfo.SIDECARS:
                    if low.endswith(sc):
                        sides[sc] = p
                        break
            info0 = modelinfo.sidecar_info(sides)
            vid = _int_or_none(info0.get("version_id"))

        source = "Civitai"
        urls: list[str] = []
        sha_used = (known_sha256 or "").strip().lower()
        if vid:
            try:
                v = await _civ_get(f"model-versions/{vid}")
                urls = _image_urls_from_version(v)
            except NotFoundError:
                urls = []
        if not urls:
            sha_used = await _resolve_sha()
            try:
                v = await _civ_get(f"model-versions/by-hash/{sha_used}")
                urls = _image_urls_from_version(v)
                source = "Civitai"
            except NotFoundError:
                props = await _fetch_civarchive_props(client, sha_used)
                _, urls = _build_cm_info_from_civarchive(props, sha_used)
                source = "CivArchive"
        pv_status = await _download_preview_image(
            client, fs, urls, headers=headers if source == "Civitai" else {}, overwrite=overwrite
        )
        return {
            "ok": True,
            "mode": mode,
            "source": source,
            "sha256": sha_used,
            "preview_status": pv_status,
            "info_saved": False,
        }

    # ---------- URL / ID 指定補完 ----------
    if mode == "ref":
        mid, vid = civdl.parse_ref(ref)
        if not mid and not vid:
            raise ModelManagerError(tr("server.modelmgr.enterCivitaiModelURLModel"), 400)
        in_host = civdl.parse_host(ref)
        if not mid and vid:
            v0 = await _civ_get(f"model-versions/{vid}")
            mid = _int_or_none(v0.get("modelId"))
        if not mid:
            raise NotFoundError(tr("server.modelmgr.couldNotDetermineModelID"))
        m = await _civ_get(f"models/{mid}")
        versions = m.get("modelVersions") or []
        if not versions:
            raise NotFoundError(tr("server.modelmgr.modelHasNoVersionInformation"))
        chosen = None
        if vid:
            chosen = next((x for x in versions if _int_or_none(x.get("id")) == vid), None)
        if not chosen:
            target_name = fs["model"].name.lower()
            chosen = next(
                (x for x in versions if any((f.get("name") or "").lower() == target_name for f in x.get("files") or [])),
                versions[0],
            )
        sha = await _resolve_sha()
        version_payload = {
            **chosen,
            "modelId": m.get("id"),
            "model": {"name": m.get("name"), "type": m.get("type"), "nsfw": m.get("nsfw")},
        }
        resolved_host = civdl.resolve_host(in_host, bool(m.get("nsfw")))
        info = _build_cm_info_from_version(version_payload, m, sha, fetched_by="ref", host=resolved_host)
        cm_path.write_text(json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8")
        pv_status = await _download_preview_image(
            client, fs, _image_urls_from_version(version_payload), headers=headers, overwrite=overwrite
        )
        return {
            "ok": True,
            "mode": mode,
            "source": "Civitai",
            "sha256": sha,
            "preview_status": pv_status,
            "info_saved": True,
            "model_name": info.get("ModelName"),
        }

    # ---------- 自動補完（SHA256 → Civitai by-hash → CivArchive フォールバック） ----------
    sha = await _resolve_sha()
    source = "Civitai"
    urls = []
    try:
        version = await _civ_get(f"model-versions/by-hash/{sha}")
        model_data = None
        mid = _int_or_none(version.get("modelId"))
        if mid:
            try:
                model_data = await _civ_get(f"models/{mid}")
            except ModelManagerError:
                model_data = None
        info = _build_cm_info_from_version(version, model_data, sha, fetched_by="sha256")
        urls = _image_urls_from_version(version)
    except NotFoundError:
        try:
            props = await _fetch_civarchive_props(client, sha)
            info, urls = _build_cm_info_from_civarchive(props, sha)
            source = "CivArchive"
        except NotFoundError:
            raise NotFoundError(tr("server.modelmgr.noMatchingModelCivitaiCivArchive"))

    cm_path.write_text(json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8")
    pv_status = await _download_preview_image(
        client, fs, urls, headers=headers if source == "Civitai" else {}, overwrite=overwrite
    )
    return {
        "ok": True,
        "mode": mode,
        "source": source,
        "sha256": sha,
        "preview_status": pv_status,
        "info_saved": True,
        "model_name": info.get("ModelName"),
    }
