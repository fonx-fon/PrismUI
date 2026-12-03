"""Danbooru タグ補完（語彙の配信・更新・日本語別名のユーザー設定）"""
import json

from fastapi import APIRouter, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel

import tagdb
from settings import BASE, CFG, USERDATA_DIR
from util import atomic_write_json

router = APIRouter()

# ---------- Danbooru タグ補完 ----------
tag_vocab = tagdb.TagVocab(BASE / ".cache")
tag_updater = tagdb.TagUpdater(tag_vocab)


def _tag_min() -> int:
    return int(CFG.get("tag_min_count") or tagdb.DEFAULT_MIN_COUNT)


@router.get("/api/tags/vocab")
async def tags_vocab(request: Request):
    """補完用のタグ一覧（gzip 済み）。作れないときは 404 で、画面側はタグ補完だけ無効にする"""
    meta = await run_in_threadpool(tag_vocab.ensure, _tag_min())
    if not meta:
        raise HTTPException(404, tag_vocab.error or "タグ一覧がありません")
    etag = tagdb.TagVocab.etag(meta)
    headers = {"ETag": etag, "Cache-Control": "no-cache", "Vary": "Accept-Encoding"}
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    if "gzip" in (request.headers.get("accept-encoding") or ""):
        return FileResponse(tag_vocab.gz_path, media_type="application/json", headers={**headers, "Content-Encoding": "gzip"})
    return FileResponse(tag_vocab.json_path, media_type="application/json", headers=headers)


@router.get("/api/tags/source")
async def tags_source():
    """設定画面用：今の一覧（同梱版か取得済みか・別名の有無・データの日付）と、更新の進み具合"""
    meta = await run_in_threadpool(tag_vocab.ensure, _tag_min())
    keys = ("src", "count", "has_alias", "data_date", "fetched_at", "min_count", "min_count_note")
    return {"current": {k: meta.get(k) for k in keys} if meta else None,
            "error": "" if meta else tag_vocab.error,
            "update": tag_updater.status(),
            "sources": [{"name": v[0], "url": "https://huggingface.co/datasets/" + v[0]} for v in tagdb.SOURCES.values()]}


@router.post("/api/tags/update")
async def tags_update():
    """Hugging Face から元データを取ってきて一覧を作り直す（裏で進む。進み具合は /api/tags/source）"""
    tag_updater.start(_tag_min())
    return tag_updater.status()


TAG_USER_PATH = USERDATA_DIR / "tag_alias_user.json"


def _load_tag_user() -> dict:
    try:
        d = json.loads(TAG_USER_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        d = {}
    return {k: [p for p in d.get(k, []) if isinstance(p, dict) and p.get("alias") and p.get("tag")] for k in ("hidden", "added")}


class TagAliasPair(BaseModel):
    alias: str
    tag: str


class TagUserReq(BaseModel):
    hidden: list[TagAliasPair] = []
    added: list[TagAliasPair] = []


@router.get("/api/tags/user")
async def tags_user_get():
    """日本語補完のユーザー設定：hidden = 出さない alias→タグ、added = 自分で登録した 日本語→タグ"""
    return _load_tag_user()


@router.put("/api/tags/user")
async def tags_user_put(req: TagUserReq):
    def clean(pairs):
        seen, out = set(), []
        for p in pairs:
            a, t = p.alias.strip(), p.tag.strip()
            if a and t and (a, t) not in seen and len(a) <= 40:
                seen.add((a, t)); out.append({"alias": a, "tag": t})
        return out
    data = {"hidden": clean(req.hidden), "added": clean(req.added)}
    atomic_write_json(TAG_USER_PATH, data)
    return data
