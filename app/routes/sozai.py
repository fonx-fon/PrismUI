"""素材（辞書・ワイルドカード）・プリセット・展開プレビュー"""
import re

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from prompt import promptexpand as pexp
from core.settings import load_presets, pstore, save_presets, wildcard_root
from core.util import atomic_write_text
from core.i18n import tr

router = APIRouter()

# ---------- 辞書・ワイルドカード（素材） ----------
@router.get("/api/sozai")
async def sozai():
    st = pstore()
    wcs = []
    for name, v in st.wildcards().items():
        ud, uw = set(), set()
        for ln in v["lines"]:
            d, w = pexp.refs_of(ln)
            ud.update(d)
            uw.update(w)
        wcs.append({
            "name": name,
            "file": v["file"],
            "editable": v["editable"],
            "count": len(v["lines"]),
            "samples": [ln[:60] for ln in v["lines"][:5]],
            "uses_dict": sorted(ud),
            "uses_wild": sorted(uw),
        })
    return {
        "dict": st.load_dict(),
        "wildcards": wcs,
        "wildcards_dir": str(wildcard_root()),
        "dir_ok": wildcard_root().is_dir(),
    }


class DictEntry(BaseModel):
    name: str
    category: str = ""
    content: str = ""
    memo: str = ""
    old_name: str | None = None


def _check_dict_name(name: str, old: str | None, names: set[str]):
    """辞書の名前の決まり（docs/dict-hierarchy.md 2 章）。合わなければ HTTPException"""
    parts = name.split("/")
    if not all(re.fullmatch(rf"[{pexp.NAME_CH}]+", p) for p in parts):
        raise HTTPException(400, tr("server.sozai.namesCanUseLettersDigits"))
    if len(parts) > pexp.DICT_MAX_DEPTH:
        raise HTTPException(400, tr("server.sozai.dictTooDeep"))
    parent = "/".join(parts[:-1])
    if old is not None and (old.rsplit("/", 1)[0] if "/" in old else "") != parent:
        raise HTTPException(400, tr("server.sozai.dictParentChanged"))
    if parent and parent not in names:
        raise HTTPException(400, tr("server.sozai.dictNoParent", name=parent))


@router.put("/api/dict")
async def put_dict(e: DictEntry):
    name = e.name.strip().lstrip("$")
    st = pstore()
    entries = st.load_dict()
    names = {x["name"] for x in entries}
    old = (e.old_name or "").strip().lstrip("$") or None
    if old not in names:
        old = None
    _check_dict_name(name, old, names)
    if name != old and name in names:
        raise HTTPException(409, tr("server.sozai.alreadyExists", name=name))
    # 子と孫は分類を持たない（一番上の親の分類で並ぶ）
    category = "" if "/" in name else e.category.strip()
    out = []
    for x in entries:
        n = x["name"]
        if n == (old or name):
            continue
        if old and old != name and n.startswith(old + "/"):
            x = {**x, "name": name + n[len(old):]}   # 親を改名したら子・孫の名前もまとめて変える
        out.append(x)
    out.append({"name": name, "category": category, "content": e.content.strip(), "memo": e.memo.strip()})
    st.save_dict(out)
    return {"ok": True, "name": name}


@router.delete("/api/dict/{name:path}")
async def delete_dict(name: str):
    """辞書を消す。親を消したら子・孫も消える"""
    st = pstore()
    st.save_dict([x for x in st.load_dict() if x["name"] != name and not x["name"].startswith(name + "/")])
    return {"ok": True}


@router.get("/api/wildcards/{name:path}")
async def get_wildcard(name: str):
    st = pstore()
    v = st.wildcards().get(name)
    if not v:
        raise HTTPException(404, tr("server.sozai.wildcardNotFound"))
    raw = st.wildcard_raw(name) if v.get("editable") else None
    return {"name": name, **v, **({"raw": raw.rstrip("\r\n")} if raw is not None else {})}


class WildText(BaseModel):
    text: str
    old_name: str | None = None


@router.put("/api/wildcards/{name:path}")
async def put_wildcard(name: str, w: WildText):
    st = pstore()
    try:
        path = st.wildcard_path(name)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if w.old_name and w.old_name != name:
        if path.exists():
            raise HTTPException(409, tr("server.sozai.alreadyExists2", name=name))
        old = st.wildcard_path(w.old_name)
        if old.exists():
            old.unlink()
    lines = [ln.rstrip() for ln in w.text.splitlines()]
    atomic_write_text(path, "\n".join(lines).strip() + "\n")
    return {"ok": True}


@router.delete("/api/wildcards/{name:path}")
async def delete_wildcard(name: str):
    try:
        path = pstore().wildcard_path(name)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if path.exists():
        path.unlink()
    return {"ok": True}


@router.get("/api/presets")
async def get_presets():
    return {"presets": load_presets()}


class PresetReq(BaseModel):
    name: str
    positive: str = ""
    negative: str = ""
    thumb: str | None = None
    old_name: str | None = None
    overwrite: bool = False


@router.put("/api/presets")
async def put_preset(req: PresetReq):
    name = req.name.strip()
    if not name:
        raise HTTPException(400, tr("server.sozai.enterName"))
    if req.thumb and not req.thumb.startswith("/api/out/"):
        raise HTTPException(400, tr("server.sozai.useSavedGeneratedImageAs"))
    items = load_presets()
    clash = any(x["name"] == name for x in items) and name != (req.old_name or None)
    if clash and not req.overwrite:
        raise HTTPException(409, tr("server.sozai.alreadyExists3", name=name))
    items = [x for x in items if x["name"] not in (name, req.old_name)]
    items.append({"name": name, "positive": req.positive, "negative": req.negative, "thumb": req.thumb or None})
    save_presets(items)
    return {"ok": True, "name": name}


@router.delete("/api/presets/{name}")
async def delete_preset(name: str):
    save_presets([x for x in load_presets() if x["name"] != name])
    return {"ok": True}


class ExpandReq(BaseModel):
    text: str
    n: int = 3


@router.post("/api/expand")
async def expand_preview(req: ExpandReq):
    st, out, warns = pstore(), [], []
    for _ in range(max(1, min(req.n, 10))):
        t, w = pexp.expand(req.text, st)
        out.append(t)
        warns += [x for x in w if x not in warns]
    return {"results": out, "warnings": warns}
