"""素材（辞書・ワイルドカード）・プリセット・展開プレビュー"""
import re

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from modellib import lorasheet
from prompt import llm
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
        ud, uw, up = set(), set(), set()
        for ln in v["lines"]:
            d, w = pexp.refs_of(ln)
            ud.update(d)
            uw.update(w)
            up.update(pexp.pick_refs_of(ln))
        wcs.append({
            "name": name,
            "file": v["file"],
            "editable": v["editable"],
            "count": len(v["lines"]),
            "samples": [ln.replace(pexp.PICK_SEP, "")[:60] for ln in v["lines"][:5]],
            "uses_dict": sorted(ud),
            "uses_wild": sorted(uw),
            # $親/* の親（画面の堂々巡りのチェックで、子のどれにもつながるものとして数える）
            "uses_pick": sorted(up),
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


class DictBatch(BaseModel):
    entries: list[DictEntry]


@router.post("/api/dict/batch")
async def put_dict_batch(b: DictBatch):
    """辞書をまとめて足す（LoRA キャラシートの保存）。親 → 子の順に並べて送る。
    全部を先に確かめ、1 つでも合わなければ何も保存しない（途中で親だけが残らないように）"""
    st = pstore()
    entries = st.load_dict()
    names = {x["name"] for x in entries}
    new = []
    for e in b.entries:
        name = e.name.strip().lstrip("$")
        _check_dict_name(name, None, names)
        if name in names:
            raise HTTPException(409, tr("server.sozai.alreadyExists", name=name))
        names.add(name)
        new.append({"name": name, "category": "" if "/" in name else e.category.strip(),
                    "content": e.content.strip(), "memo": e.memo.strip()})
    st.save_dict(entries + new)
    return {"ok": True, "names": [x["name"] for x in new]}


class SheetDraftReq(BaseModel):
    images: list[dict] = []        # 作者のサンプル（/api/civitai/samples の images。meta.prompt を使う）
    prompts: list[str] = []        # 利用者が貼り付けたプロンプト
    trained_words: list[str] = []
    description: str = ""          # 版とモデルの説明文（/api/civitai/description）
    version_name: str = ""         # この LoRA の版の名前
    versions: list[str] = []       # モデルにある版の名前（説明文がどの版の話かを読み分ける手がかり）
    version_id: int | None = None
    lora_stem: str
    use_llm: bool = True
    use: str | None = None   # 先に使う問い合わせ先（/api/lora-sheet/status の choices の 1 つ）


@router.get("/api/lora-sheet/status")
async def lora_sheet_status():
    ch = llm.sheet_choices()
    return {"enabled": bool(ch), "choices": ch}


@router.post("/api/lora-sheet/draft")
async def lora_sheet_draft(r: SheetDraftReq):
    """LoRA キャラシートの下書き（docs/lora-sheet.md）。材料をまとめて LLM に渡して分けさせ、答えを材料と照らす。
    LLM が使えない・答えが読めないときは、塊と割合で分ける仕組みで作る（llm: false と理由を返す）"""
    if not llm.sheet_enabled():
        raise HTTPException(404)
    prompts = [(im.get("meta") or {}).get("prompt") or "" for im in r.images] + r.prompts
    strength = lorasheet.lora_strength(r.images + [{"meta": {"prompt": p}} for p in r.prompts], r.version_id, [r.lora_stem])
    reason = ""
    if r.use_llm:
        try:
            res = await llm.sheet(lorasheet.build_materials(prompts, r.trained_words, r.description,
                                                              version_name=r.version_name, versions=r.versions), use=r.use)
            if res["answer"].get("characters"):
                d = lorasheet.from_llm(res["answer"], prompts, r.trained_words, r.description,
                                       lora_stem=r.lora_stem, strength=strength)
                return {**d, "llm": True, "model": res["model"], "ms": res["ms"], "warnings": res["warnings"]}
            reason = "\n".join(res["warnings"] + [tr("server.sozai.sheetLlmNoAnswer")])
        except HTTPException as e:
            reason = str(e.detail)
    d = lorasheet.make_draft(prompts, r.trained_words, lora_stem=r.lora_stem, strength=strength)
    return {**d, "llm": False, "reason": reason, "warnings": []}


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
    # lines には $親/* の後ろの印（PICK_SEP）が入ることがあるので、画面に出す前に除く
    lines = [ln.replace(pexp.PICK_SEP, "") for ln in v["lines"]]
    return {"name": name, **v, "lines": lines, **({"raw": raw.rstrip("\r\n")} if raw is not None else {})}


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
