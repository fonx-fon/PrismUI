"""Civitai（サンプル・ギャラリー・モデル情報）とダウンロードキュー"""
import json
import re
from pathlib import Path

import httpx
from fastapi import APIRouter, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

import civdl
import civitai
import modelinfo
import organize
from modelscan import scan_items
from services import downloader, http
from settings import CFG, KIND_DIR, KIND_LABEL, civitai_api_key, get_profile
from util import reveal_in_explorer, safe_join

router = APIRouter()

# ---------- Civitai ----------
_civ_cache: dict[str, dict] = {}


async def civ_fetch(path: str, params: dict | None = None):
    """Civitai API を取る（エラーは画面に出せる文の HTTPException に）"""
    try:
        return await civitai.get_json(http, path, api_key=civitai_api_key(), params=params)
    except civitai.CivitaiError as e:
        raise HTTPException(e.status_code, str(e))


async def civitai_get(path, params=None):
    """キャッシュ付き（モデル詳細のサンプル・ギャラリー用）"""
    key = path + json.dumps(params or {}, sort_keys=True)
    if key not in _civ_cache:
        _civ_cache[key] = await civ_fetch(path, params)
    return _civ_cache[key]


def _img(i):
    return {
        "url": i.get("url"),
        "width": i.get("width"),
        "height": i.get("height"),
        "nsfw": i.get("nsfwLevel") or i.get("nsfw"),
        "meta": i.get("meta") or {},
    }


@router.get("/api/civitai/samples/{version_id}")
async def civitai_samples(version_id: int):
    """作者が載せたサンプル画像（バージョンのページの画像）"""
    v = await civitai_get(f"model-versions/{version_id}")
    return {
        "images": [_img(i) for i in v.get("images", [])],
        "trained_words": v.get("trainedWords") or [],
        "model_id": v.get("modelId"),
    }


@router.get("/api/civitai/gallery/{version_id}")
async def civitai_gallery(version_id: int, cursor: str | None = None):
    """みんなの投稿（ギャラリー）。リアクションの多い順"""
    params = {"modelVersionId": version_id, "limit": 40, "sort": "Most Reactions"}
    if cursor:
        params["cursor"] = cursor
    d = await civitai_get("images", params)
    return {"images": [_img(i) for i in d.get("items", [])], "next": (d.get("metadata") or {}).get("nextCursor")}


# ---------- Civitai からのダウンロード ----------
# Civitai の type → プロファイルのどのフォルダに入れるか
CIV_KIND = {"checkpoint": "ckpt", "lora": "lora", "locon": "lora", "dora": "lora", "lycoris": "lora", "vae": "vae"}
# 同じバージョンに VAE・Text Encoder が同梱されていることがある（Anima など）→ ファイルの種類で入れ先を変える
FILE_KIND = {"vae": "vae", "textencoder": "te"}


def file_kind(f: dict, model_kind: str | None) -> str | None:
    return FILE_KIND.get(re.sub(r"[^a-z]", "", (f.get("type") or "").lower())) or model_kind


def _civ_thumb(url: str, w: int = 450) -> str:
    return re.sub(r"/(original=true|width=\d+)/", f"/width={w}/", url or "")


def _subdirs(root: Path, depth: int = 3) -> list[str]:
    out = []

    def walk(d: Path, rel: str, n: int):
        try:
            kids = sorted((p for p in d.iterdir() if p.is_dir() and not p.name.startswith(".")), key=lambda p: p.name.lower())
        except OSError:
            return
        for p in kids:
            r = f"{rel}/{p.name}" if rel else p.name
            out.append(r)
            if n > 1:
                walk(p, r, n - 1)

    walk(root, "", depth)
    return out


def _installed_versions() -> dict[int, list[str]]:
    """手元にあるモデルの Civitai バージョンID → ファイル（情報ファイルから）"""
    found: dict[int, list[str]] = {}
    for pid, prof in CFG["profiles"].items():
        for key in ("checkpoint_dir", "lora_dir"):
            items, _ = scan_items(key, pid)
            for it in items:
                vid = (it.get("info") or {}).get("version_id")
                if vid:
                    found.setdefault(int(vid), []).append(f"{prof.get('label') or pid} / {it['name']}")
    return found


def _ver(v: dict) -> dict:
    return {
        "id": v.get("id"),
        "name": v.get("name"),
        "base_model": v.get("baseModel"),
        "published": v.get("publishedAt") or v.get("createdAt"),
        "trained_words": v.get("trainedWords") or [],
        "description": modelinfo.html_to_text(v.get("description") or ""),
        "early_access": (v.get("availability") or "") == "EarlyAccess",
        "files": [{
            "id": f.get("id"),
            "name": f.get("name"),
            "size_kb": f.get("sizeKB") or 0,
            "type": f.get("type"),
            "format": (f.get("metadata") or {}).get("format"),
            "fp": (f.get("metadata") or {}).get("fp"),
            "size": (f.get("metadata") or {}).get("size"),
            "primary": bool(f.get("primary")),
            "sha256": ((f.get("hashes") or {}).get("SHA256") or "").upper(),
            "scan_ok": f.get("pickleScanResult") in (None, "Success") and f.get("virusScanResult") in (None, "Success"),
        } for f in v.get("files") or []],
        "images": [{
            "url": i.get("url"),
            "thumb": _civ_thumb(i.get("url")),
            "nsfw": i.get("nsfwLevel") or 0,
            "type": i.get("type") or "image",
            "width": i.get("width"),
            "height": i.get("height"),
        } for i in v.get("images") or []],
    }


@router.get("/api/civitai/model")
async def civitai_model(ref: str):
    """URL か ID からモデルの情報（バージョン・ファイル・画像）と、保存先の候補"""
    mid, vid = civdl.parse_ref(ref)
    if not mid and not vid:
        raise HTTPException(400, "Civitai のモデルのURL（https://civitai.com/models/… や https://civitai.red/models/…）かIDを入れてください")
    in_host = civdl.parse_host(ref)
    if not mid:
        mid = (await civ_fetch(f"model-versions/{vid}")).get("modelId")
    m = await civ_fetch(f"models/{mid}")
    installed = await run_in_threadpool(_installed_versions)
    dirs = {}
    for pid, prof in CFG["profiles"].items():
        dirs[pid] = {}
        for kind, key in (("ckpt", "checkpoint_dir"), ("lora", "lora_dir"), ("vae", "vae_dir"), ("te", "text_encoder_dir")):
            root = (prof.get(key) or "").strip()
            ok = bool(root) and Path(root).is_dir()
            dirs[pid][kind] = {"root": root, "ok": ok, "subdirs": await run_in_threadpool(_subdirs, Path(root)) if ok and kind in ("ckpt", "lora") else []}
    kind = CIV_KIND.get(re.sub(r"[^a-z]", "", (m.get("type") or "").lower()))
    versions = [_ver(v) for v in m.get("modelVersions") or []]
    for v in versions:
        for f in v["files"]:
            f["kind"] = file_kind(f, kind)
    # 保存先の推測（organize.py）。プロファイルを切り替えたとき用に全プロファイル分
    if kind in ("lora", "ckpt"):
        labels = {k: v.get("label") or k for k, v in CFG["profiles"].items()}
        subs = {pid: dirs[pid][kind]["subdirs"] for pid in dirs}
        for v in versions:
            first = organize.suggest(kind, v["base_model"], m.get("tags") or [], labels, subs)
            v["dest"] = {"default": first["profile"],
                         "by_profile": {pid: organize.suggest(kind, v["base_model"], m.get("tags") or [], labels, subs, pid=pid)
                                        for pid in labels}}
    nsfw = bool(m.get("nsfw"))
    return {
        "id": m.get("id"),
        "name": m.get("name"),
        "type": m.get("type"),
        "kind": kind,
        "kind_label": KIND_LABEL.get(kind or "", ""),
        "creator": (m.get("creator") or {}).get("username"),
        "tags": m.get("tags") or [],
        "nsfw": nsfw,
        "host": civdl.resolve_host(in_host, nsfw),
        "description": modelinfo.html_to_text(m.get("description") or ""),
        "stats": m.get("stats") or {},
        "versions": versions,
        "version_id": vid,
        "installed": {str(k): v for k, v in installed.items()},
        "dirs": dirs,
        "profiles": [{"id": k, "label": v.get("label") or k} for k, v in CFG["profiles"].items()],
        "key_set": bool(civitai_api_key()),
    }


class DownloadReq(BaseModel):
    version_id: int
    file_id: int
    profile: str
    kind: str
    subdir: str = ""
    filename: str = ""
    overwrite: bool = False
    host: str | None = None


@router.post("/api/downloads")
async def add_download(req: DownloadReq):
    pid, prof = get_profile(req.profile)
    key = KIND_DIR.get(req.kind)
    if req.kind not in KIND_LABEL or not key:
        raise HTTPException(400, "この種類のモデルは保存先がありません")
    root = (prof.get(key) or "").strip()
    if not root:
        raise HTTPException(400, f"設定の「{prof.get('label') or pid}」に {KIND_LABEL[req.kind]} のフォルダがありません（⚙ 設定 → モデル・フォルダ）")
    # ダウンロードURL・ハッシュはクライアントから受け取らず、Civitai から取り直す
    v = await civ_fetch(f"model-versions/{req.version_id}")
    f = next((x for x in v.get("files") or [] if x.get("id") == req.file_id), None)
    if not f:
        raise HTTPException(404, "ファイルが見つかりません")
    url = f.get("downloadUrl") or ""
    if httpx.URL(url).host not in civdl.CIVITAI_HOSTS:
        raise HTTPException(400, "Civitai 以外のダウンロード先には対応していません")
    m = await civ_fetch(f"models/{v.get('modelId')}")
    kind = file_kind(f, CIV_KIND.get(re.sub(r"[^a-z]", "", (m.get("type") or "").lower())))
    if kind != req.kind:
        raise HTTPException(400, "ファイルの種類と保存先が合いません。画面を読み直してください")

    orig = f.get("name") or "model.safetensors"
    ext = Path(orig).suffix or ".safetensors"
    name = civdl.safe_name(req.filename or orig)
    if not name:
        raise HTTPException(400, "ファイル名を入れてください")
    if not name.lower().endswith(ext.lower()):
        name += ext
    try:
        sub = civdl.safe_subdir(req.subdir)
    except civdl.DownloadError as e:
        raise HTTPException(400, str(e))
    base = Path(root).resolve()
    dest = safe_join(base, f"{sub}/{name}" if sub else name)
    if not dest:
        raise HTTPException(400, "保存先が正しくありません")
    if dest.exists() and not req.overwrite:
        raise HTTPException(409, f"同じ名前のファイルがもうあります: {dest.relative_to(base).as_posix()}")
    busy = [t for t in downloader.tasks.values() if t["dest"] == str(dest) and t["status"] in ("pending", "downloading", "verifying")]
    if busy:
        raise HTTPException(409, "同じファイルをダウンロード中です")

    img = next((i for i in v.get("images") or [] if (i.get("type") or "image") == "image"), None)
    task = await downloader.add(url=url, dest=dest, model=m, version=v, file=f,
                                preview_url=_civ_thumb(img["url"], 450) if img else None, profile=pid, kind=req.kind,
                                host=req.host)
    return task


@router.get("/api/downloads")
async def list_downloads():
    return {"tasks": downloader.list()}


@router.delete("/api/downloads/{tid}")
async def cancel_download(tid: str):
    """待ち・実行中は取り消し、終わったものは一覧から消す（ファイルは消さない）"""
    if not await downloader.cancel(tid):
        raise HTTPException(404, "見つかりません")
    return {"ok": True}


@router.post("/api/downloads/{tid}/retry")
async def retry_download(tid: str):
    if not await downloader.retry(tid):
        raise HTTPException(400, "再試行できません")
    return {"ok": True}


@router.post("/api/downloads/clear")
async def clear_downloads():
    await downloader.clear_finished()
    return {"ok": True}


@router.post("/api/downloads/{tid}/reveal")
async def reveal_download(tid: str):
    t = downloader.tasks.get(tid)
    if not t:
        raise HTTPException(404, "見つかりません")
    if not reveal_in_explorer(t["dest"]):
        raise HTTPException(404, "フォルダが見つかりません")
    return {"ok": True}
