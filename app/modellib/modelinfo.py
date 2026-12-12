"""モデル（チェックポイント / LoRA）の付加情報を読む。

- 横に置かれた情報ファイル（StabilityMatrix の .cm-info.json、A1111 Civitai Helper の .civitai.info、
  LoRA Manager の .metadata.json）から Civitai のID・トリガーワードなどを取り出す
- safetensors のヘッダーから学習時の情報（ss_tag_frequency = Training dataset tags など）を読む
"""
import html
import json
import re
import struct
from pathlib import Path

SIDECARS = (".cm-info.json", ".civitai.info", ".metadata.json")
_cache: dict[str, tuple[float, dict]] = {}


def _load(p: Path):
    key = str(p)
    mt = p.stat().st_mtime
    hit = _cache.get(key)
    if hit and hit[0] == mt:
        return hit[1]
    try:
        data = json.loads(p.read_text(encoding="utf-8-sig"))
    except Exception:
        data = {}
    _cache[key] = (mt, data)
    return data


def _words(v):
    """トリガーワードを1語ずつの配列に（"a, b," のような塊も分ける）"""
    out = []
    for w in v or []:
        for x in str(w).split(","):
            x = x.strip()
            if x and x not in out:
                out.append(x)
    return out


def sidecar_info(sidecars: dict[str, Path]) -> dict:
    """見つかった情報ファイルから共通の形に揃える"""
    info = {}
    if p := sidecars.get(".cm-info.json"):
        d = _load(p)
        info = {"model_id": d.get("ModelId"), "version_id": d.get("VersionId"), "model_name": d.get("ModelName"),
                "version_name": d.get("VersionName"), "base_model": d.get("BaseModel"),
                "trained_words": _words(d.get("TrainedWords")), "tags": d.get("Tags") or [],
                "description": d.get("ModelDescription") or "", "nsfw": d.get("Nsfw"), "host": d.get("_host")}
    elif p := sidecars.get(".civitai.info"):
        d = _load(p)
        m = d.get("model") or {}
        info = {"model_id": d.get("modelId"), "version_id": d.get("id"), "model_name": m.get("name"),
                "version_name": d.get("name"), "base_model": d.get("baseModel"),
                "trained_words": _words(d.get("trainedWords")), "tags": m.get("tags") or [],
                "description": m.get("description") or d.get("description") or "", "nsfw": m.get("nsfw")}
    if p := sidecars.get(".metadata.json"):        # LoRA Manager（civitai が空のことも多い）
        d = _load(p)
        c = d.get("civitai") or {}
        fill = {"model_id": c.get("modelId"), "version_id": c.get("id"), "model_name": (c.get("model") or {}).get("name"),
                "version_name": c.get("name"), "base_model": d.get("base_model") if d.get("base_model") != "Unknown" else None,
                "trained_words": _words(c.get("trainedWords") or d.get("trainedWords")),
                "description": d.get("modelDescription") or ""}
        for k, v in fill.items():
            if v and not info.get(k):
                info[k] = v
    return {k: v for k, v in info.items() if v not in (None, "", [])}


def brief(info: dict) -> dict:
    """一覧に載せる分だけ（説明文は詳細を開いたときに渡す）"""
    return {k: info[k] for k in ("model_id", "version_id", "model_name", "version_name", "base_model",
                                 "trained_words", "tags", "nsfw", "host") if k in info}


def html_to_text(s: str) -> str:
    s = re.sub(r"(?i)<br\s*/?>|</p>|</li>|</h\d>", "\n", s or "")
    s = re.sub(r"(?i)<li[^>]*>", "・", s)
    s = re.sub(r"<[^>]+>", "", s)
    s = html.unescape(s)
    return re.sub(r"\n{3,}", "\n\n", s).strip()


def safetensors_meta(path: Path) -> dict:
    """safetensors のヘッダーにある __metadata__ を読む（本体は読まない）"""
    try:
        with open(path, "rb") as f:
            n = struct.unpack("<Q", f.read(8))[0]
            if n <= 0 or n > 100 * 1024 * 1024:
                return {}
            head = json.loads(f.read(n))
        return head.get("__metadata__") or {}
    except Exception:
        return {}


def training_info(path: Path) -> dict:
    meta = safetensors_meta(path)
    if not meta:
        return {}
    tags = {}
    try:
        for ds in json.loads(meta.get("ss_tag_frequency") or "{}").values():
            for t, c in ds.items():
                t = t.strip()
                if t:
                    tags[t] = tags.get(t, 0) + int(c)
    except Exception:
        pass
    pick = {"base_model_version": meta.get("ss_base_model_version"), "sd_model_name": meta.get("ss_sd_model_name"),
            "resolution": meta.get("ss_resolution"), "epochs": meta.get("ss_num_epochs"),
            "images": meta.get("ss_num_train_images"), "network_dim": meta.get("ss_network_dim"),
            "network_alpha": meta.get("ss_network_alpha"), "output_name": meta.get("ss_output_name")}
    return {"tags": sorted(tags.items(), key=lambda x: -x[1]),
            **{k: v for k, v in pick.items() if v not in (None, "", "None")}}
