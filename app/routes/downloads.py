"""Civitai（サンプル・ギャラリー・モデル情報）とダウンロードキュー"""
import asyncio
import json
import os
import re
from pathlib import Path

import httpx
from fastapi import APIRouter, HTTPException, Query
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from modellib import civdl
from modellib import civitai
from modellib import modelinfo
from modellib import organize
from system import selfupdate
from modellib.modelscan import scan_items
from services import downloader, http, model_registry
from core.settings import CFG, KIND_DIR, KIND_LABEL, civitai_api_key, clean_dl_template, get_profile
from core.util import reveal_in_explorer, safe_join
from core.i18n import tr

router = APIRouter()

# ---------- Civitai ----------
_civ_cache: dict[str, dict] = {}


async def civ_fetch(path: str, params: dict | None = None, *, try_red: bool = False):
    """Civitai API を取る（エラーは画面に出せる文の HTTPException に）"""
    try:
        return await civitai.get_json(http, path, api_key=civitai_api_key(), params=params)
    except civitai.CivitaiError as e:
        # civitai.red 限定モデルは .com 側で 404/403 になることがあるため、指定時は .red 側も試す
        if try_red and e.status_code in (403, 404) and not os.environ.get("HUB_CIVITAI_API"):
            try:
                return await civitai.get_json(
                    http, path, api_key=civitai_api_key(), params=params, api_base="https://civitai.red/api/v1"
                )
            except civitai.CivitaiError as e2:
                raise HTTPException(e2.status_code, str(e2))
        raise HTTPException(e.status_code, str(e))


async def civitai_get(path, params=None, *, try_red: bool = False):
    """キャッシュ付き（モデル詳細のサンプル・ギャラリー用）"""
    key = path + json.dumps(params or {}, sort_keys=True)
    if key not in _civ_cache:
        _civ_cache[key] = await civ_fetch(path, params, try_red=try_red)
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


@router.get("/api/civitai/description/{version_id}")
async def civitai_description(version_id: int):
    """版とモデルの説明文（HTML を外した文）・版の名前一覧・説明文内の他モデルへのリンク。LoRA キャラシートの材料。
    取れなかったものは空"""
    v = await civitai_get(f"model-versions/{version_id}", try_red=True)
    model, versions = "", []
    mid = v.get("modelId")
    if mid:
        try:
            m = await civitai_get(f"models/{mid}", try_red=True)
            model = m.get("description") or ""
            versions = [str(x.get("name") or "") for x in m.get("modelVersions") or [] if x.get("name")]
        except HTTPException:
            pass
    v_html = v.get("description") or ""
    links = modelinfo.extract_civitai_links(v_html + "\n" + model, exclude_model_id=mid)
    return {"version": modelinfo.html_to_text(v_html), "model": modelinfo.html_to_text(model),
            "version_name": str(v.get("name") or ""), "versions": versions, "links": links}


class LinkedItemReq(BaseModel):
    model_id: int | None = None
    version_id: int | None = None
    url: str = ""


class LinkedMaterialsReq(BaseModel):
    items: list[LinkedItemReq] = []


@router.post("/api/civitai/linked-materials")
async def civitai_linked_materials(req: LinkedMaterialsReq):
    """説明文内のリンク先モデル（civitai.com / red / green）の説明文・トリガーワードをまとめて取得する"""
    targets: list[tuple[int, int | None]] = []
    seen: set[tuple[int, int | None]] = set()
    for it in req.items[:20]:
        mid, vid = it.model_id, it.version_id
        if not mid and it.url:
            mid, vid = modelinfo.parse_civitai_model_url(it.url)
        if mid and (mid, vid) not in seen:
            seen.add((mid, vid))
            targets.append((mid, vid))
    sem = asyncio.Semaphore(4)
    out: list[dict] = []
    errors: list[str] = []

    async def fetch_one(mid: int, vid: int | None):
        async with sem:
            try:
                m = await civitai_get(f"models/{mid}", try_red=True)
            except HTTPException as e:
                errors.append(f"models/{mid}: {e.detail}")
                return None
            vers = m.get("modelVersions") or []
            ver = next((x for x in vers if vid and x.get("id") == vid), None) or (vers[0] if vers else {})
            v_desc = modelinfo.html_to_text(ver.get("description") or "")
            m_desc = modelinfo.html_to_text(m.get("description") or "")
            desc = "\n\n".join(x for x in (v_desc, m_desc) if x)
            return {
                "model_id": mid,
                "version_id": ver.get("id"),
                "name": str(m.get("name") or f"models/{mid}"),
                "version_name": str(ver.get("name") or ""),
                "trained_words": ver.get("trainedWords") or [],
                "description": desc,
            }

    for res in await asyncio.gather(*(fetch_one(mid, vid) for mid, vid in targets)):
        if res:
            out.append(res)
    return {"items": out, "errors": errors}


@router.get("/api/civitai/gallery/{version_id}")
async def civitai_gallery(version_id: int, cursor: str | None = None):
    """みんなの投稿（ギャラリー）。リアクションの多い順"""
    params = {"modelVersionId": version_id, "limit": 40, "sort": "Most Reactions"}
    if cursor:
        params["cursor"] = cursor
    d = await civitai_get("images", params)
    return {"images": [_img(i) for i in d.get("items", [])], "next": (d.get("metadata") or {}).get("nextCursor")}


_SEARCH_TYPES = {
    "ckpt": ["Checkpoint"],
    "lora": ["LORA"],
    "locon": ["LoCon"],
    "dora": ["DoRA"],
    "vae": ["VAE"],
}
_SEARCH_SORTS = {"Most Downloaded", "Highest Rated", "Newest"}
_SEARCH_PERIODS = {"AllTime", "Year", "Month", "Week", "Day"}


def _search_item(m: dict, installed: dict[int, list[str]]) -> dict:
    versions = m.get("modelVersions") or []
    latest = versions[0] if versions else {}
    img = None
    for v in versions:
        img = next((i for i in (v.get("images") or []) if (i.get("type") or "image") == "image" and i.get("url")), None)
        if img:
            break
    nsfw = bool(m.get("nsfw"))
    kind = CIV_KIND.get(re.sub(r"[^a-z]", "", (m.get("type") or "").lower()))
    vids = [v.get("id") for v in versions if v.get("id") is not None]
    inst_any = any(int(vid) in installed for vid in vids)
    inst_latest = bool(latest.get("id") is not None and int(latest["id"]) in installed)
    return {
        "id": m.get("id"),
        "name": m.get("name") or "",
        "type": m.get("type") or "",
        "kind": kind,
        "creator": (m.get("creator") or {}).get("username") or "",
        "nsfw": nsfw,
        "host": civdl.resolve_host(None, nsfw),
        "tags": (m.get("tags") or [])[:8],
        "stats": m.get("stats") or {},
        "version_id": latest.get("id"),
        "version_name": latest.get("name") or "",
        "base_model": latest.get("baseModel") or "",
        "published": latest.get("publishedAt") or latest.get("createdAt"),
        "thumb": _civ_thumb(img["url"], 450) if img else None,
        "thumb_nsfw": (img.get("nsfwLevel") or 0) if img else (16 if nsfw else 0),
        "installed": inst_any,
        "installed_latest": inst_latest,
    }


@router.get("/api/civitai/search")
async def civitai_search(
    q: str = "",
    tag: str = "",
    username: str = "",
    kind: list[str] = Query(default=[]),
    base_model: list[str] = Query(default=[]),
    sort: str = "Most Downloaded",
    period: str = "Week",
    nsfw: bool = False,
    cursor: str | None = None,
    page: int | None = None,
    limit: int = 24,
):
    """Civitai のモデル一覧・検索"""
    has_query = bool(q.strip())
    params: dict = {
        "limit": max(1, min(limit, 50)),
        "sort": sort if sort in _SEARCH_SORTS else "Most Downloaded",
        # Civitai API は query と period (Week 等) を併用すると後フィルタで極端に減るため、キーワード検索時は全期間固定にする
        "period": "AllTime" if has_query else (period if period in _SEARCH_PERIODS else "Week"),
        "nsfw": "true" if nsfw else "false",
    }
    if has_query:
        params["query"] = q.strip()
    if tag.strip():
        params["tag"] = tag.strip()
    if username.strip():
        params["username"] = username.strip()
    # 種別・ベースは複数選べる（Civitai API は同じ名前を繰り返して渡すと「どれか」に当たるものを返す）
    types = [t for k in dict.fromkeys(kind) for t in _SEARCH_TYPES.get(k, [])]
    if types:
        params["types"] = types
    bases = list(dict.fromkeys(b.strip() for b in base_model if b.strip()))
    if bases:
        params["baseModels"] = bases
    if cursor:
        params["cursor"] = cursor
    elif page and page > 1:
        params["page"] = page

    d = await civ_fetch("models", params)
    installed = await run_in_threadpool(_installed_versions)
    items = [_search_item(m, installed) for m in d.get("items") or []]
    meta = d.get("metadata") or {}
    next_cursor = meta.get("nextCursor") or None
    next_page = None
    if not next_cursor:
        np_url = meta.get("nextPage") or ""
        m_page = re.search(r"[?&]page=(\d+)", np_url)
        if m_page:
            next_page = int(m_page.group(1))
        elif meta.get("currentPage") and meta.get("totalPages") and meta["currentPage"] < meta["totalPages"]:
            next_page = int(meta["currentPage"]) + 1
    return {
        "items": items,
        "next_cursor": next_cursor,
        "next_page": next_page,
    }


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
    raw_desc = v.get("description") or ""
    return {
        "id": v.get("id"),
        "name": v.get("name"),
        "base_model": v.get("baseModel"),
        "published": v.get("publishedAt") or v.get("createdAt"),
        "trained_words": v.get("trainedWords") or [],
        "description": modelinfo.html_to_text(raw_desc),
        "description_html": raw_desc,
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
        raise HTTPException(400, tr("server.downloads.enterCivitaiModelURLUrl"))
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
    # 保存先の推測（organize.py）。プロファイルごとの dl_template で全プロファイル分を作る
    if kind in ("lora", "ckpt"):
        labels = {k: v.get("label") or k for k, v in CFG["profiles"].items()}
        subs = {pid: dirs[pid][kind]["subdirs"] for pid in dirs}
        tpls = {pid: (CFG["profiles"][pid].get("dl_template") or {}).get(kind) for pid in labels}
        for v in versions:
            first = organize.suggest(kind, v["base_model"], m.get("tags") or [], labels, subs, template="")
            v["dest"] = {"default": first["profile"],
                         "by_profile": {pid: organize.suggest(kind, v["base_model"], m.get("tags") or [], labels, subs, pid=pid, template=tpls[pid])
                                        for pid in labels}}
    nsfw = bool(m.get("nsfw"))
    raw_desc = m.get("description") or ""
    return {
        "id": m.get("id"),
        "name": m.get("name"),
        "type": m.get("type"),
        "kind": kind,
        "kind_label": tr(KIND_LABEL.get(kind or "", "")),
        "creator": (m.get("creator") or {}).get("username"),
        "tags": m.get("tags") or [],
        "nsfw": nsfw,
        "host": civdl.resolve_host(in_host, nsfw),
        "description": modelinfo.html_to_text(raw_desc),
        "description_html": raw_desc,
        "stats": m.get("stats") or {},
        "versions": versions,
        "version_id": vid,
        "installed": {str(k): v for k, v in installed.items()},
        "dirs": dirs,
        "profiles": [{"id": k, "label": v.get("label") or k} for k, v in CFG["profiles"].items()],
        "key_set": bool(civitai_api_key()),
    }


class DestPreviewReq(BaseModel):
    kind: str
    template: str = ""
    profile: str | None = None


@router.post("/api/civitai/dest-preview")
async def civitai_dest_preview(req: DestPreviewReq):
    """設定画面：ダウンロード先の並びの見本"""
    if req.kind not in ("lora", "ckpt"):
        raise HTTPException(400, tr("server.downloads.thereNoSaveLocationKind"))
    labels = {k: v.get("label") or k for k, v in CFG["profiles"].items()}
    pid = req.profile if req.profile in labels else None
    return organize.preview(req.kind, clean_dl_template(req.template), labels, pid=pid)


@router.get("/api/civitai/dest-layout")
async def civitai_dest_layout(kind: str, profile: str | None = None):
    """設定画面：今のモデルフォルダの並びと推測結果（モデル管理の台帳から）"""
    if kind not in ("lora", "ckpt"):
        raise HTTPException(400, tr("server.downloads.thereNoSaveLocationKind"))
    labels = {k: v.get("label") or k for k, v in CFG["profiles"].items()}
    pid = profile if profile in labels else None
    target_labels = {pid: labels[pid]} if pid else labels
    entries = await run_in_threadpool(model_registry.list_entries)
    return {
        "profiles": target_labels,
        "layout": organize.layout(entries, kind, labels, pid=pid),
        "inferred": organize.infer(entries, kind, labels, pid=pid),
        "synced_at": model_registry.synced_at,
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
    selfupdate.ensure_not_updating()
    pid, prof = get_profile(req.profile)
    key = KIND_DIR.get(req.kind)
    if req.kind not in KIND_LABEL or not key:
        raise HTTPException(400, tr("server.downloads.thereNoSaveLocationKind"))
    root = (prof.get(key) or "").strip()
    if not root:
        raise HTTPException(400, tr("server.downloads.hasNoFolderSettingsSettings", profile=prof.get('label') or pid, kind=tr(KIND_LABEL[req.kind])))
    # ダウンロードURL・ハッシュはクライアントから受け取らず、Civitai から取り直す
    v = await civ_fetch(f"model-versions/{req.version_id}")
    f = next((x for x in v.get("files") or [] if x.get("id") == req.file_id), None)
    if not f:
        raise HTTPException(404, tr("server.common.fileNotFound"))
    url = f.get("downloadUrl") or ""
    if httpx.URL(url).host not in civdl.CIVITAI_HOSTS:
        raise HTTPException(400, tr("server.downloads.onlyCivitaiDownloadsSupported"))
    m = await civ_fetch(f"models/{v.get('modelId')}")
    kind = file_kind(f, CIV_KIND.get(re.sub(r"[^a-z]", "", (m.get("type") or "").lower())))
    if kind != req.kind:
        raise HTTPException(400, tr("server.downloads.fileTypeDoesNotMatch"))

    orig = f.get("name") or "model.safetensors"
    ext = Path(orig).suffix or ".safetensors"
    name = civdl.safe_name(req.filename or orig)
    if not name:
        raise HTTPException(400, tr("server.downloads.enterFileName"))
    if not name.lower().endswith(ext.lower()):
        name += ext
    try:
        sub = civdl.safe_subdir(req.subdir)
    except civdl.DownloadError as e:
        raise HTTPException(400, str(e))
    base = Path(root).resolve()
    dest = safe_join(base, f"{sub}/{name}" if sub else name)
    if not dest:
        raise HTTPException(400, tr("server.downloads.invalidSaveLocation"))
    if dest.exists() and not req.overwrite:
        raise HTTPException(409, tr("server.downloads.fileSameNameAlreadyExists", path=dest.relative_to(base).as_posix()))
    busy = [t for t in downloader.tasks.values() if t["dest"] == str(dest) and t["status"] in ("pending", "downloading", "verifying")]
    if busy:
        raise HTTPException(409, tr("server.downloads.fileAlreadyDownloading"))

    img = next((i for i in v.get("images") or [] if (i.get("type") or "image") == "image"), None)
    selfupdate.ensure_not_updating()   # Civitai に問い合わせているあいだに更新が始まっていないか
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
        raise HTTPException(404, tr("server.common.notFound"))
    return {"ok": True}


@router.post("/api/downloads/{tid}/retry")
async def retry_download(tid: str):
    selfupdate.ensure_not_updating()
    if not await downloader.retry(tid):
        raise HTTPException(400, tr("server.downloads.cannotRetry"))
    return {"ok": True}


@router.post("/api/downloads/clear")
async def clear_downloads():
    await downloader.clear_finished()
    return {"ok": True}


@router.post("/api/downloads/{tid}/reveal")
async def reveal_download(tid: str):
    t = downloader.tasks.get(tid)
    if not t:
        raise HTTPException(404, tr("server.common.notFound"))
    if not reveal_in_explorer(t["dest"]):
        raise HTTPException(404, tr("server.downloads.folderNotFound"))
    return {"ok": True}
