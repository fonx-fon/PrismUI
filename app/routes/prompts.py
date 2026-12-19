"""プロンプト管理（辞書・ワイルドカード・LoRA シート）・プリセット・展開プレビュー"""
import re

from fastapi import APIRouter, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from gen import xyplot as xy_mod
from modellib import lorasheet
from prompt import llm
from prompt import promptexpand as pexp
from prompt import sheetmigrate
from core.settings import CFG, USERDATA_DIR, get_profile, load_presets, pstore, save_presets, wildcard_root
from core.util import atomic_write_text
from core.i18n import tr

router = APIRouter()

# ---------- 辞書・ワイルドカード ----------
@router.get("/api/prompts")
async def prompts():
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
        "sheets": st.load_sheets(),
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
        raise HTTPException(400, tr("server.prompts.namesCanUseLettersDigits"))
    if len(parts) > pexp.DICT_MAX_DEPTH:
        raise HTTPException(400, tr("server.prompts.dictTooDeep"))
    parent = "/".join(parts[:-1])
    if old is not None and (old.rsplit("/", 1)[0] if "/" in old else "") != parent:
        raise HTTPException(400, tr("server.prompts.dictParentChanged"))
    if parent and parent not in names:
        raise HTTPException(400, tr("server.prompts.dictNoParent", name=parent))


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
        raise HTTPException(409, tr("server.prompts.alreadyExists", name=name))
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
            raise HTTPException(409, tr("server.prompts.alreadyExists", name=name))
        names.add(name)
        new.append({"name": name, "category": "" if "/" in name else e.category.strip(),
                    "content": e.content.strip(), "memo": e.memo.strip()})
    st.save_dict(entries + new)
    return {"ok": True, "names": [x["name"] for x in new]}


class SheetDraftReq(BaseModel):
    images: list[dict] = []          # プロンプト材料にする作者サンプル（選択分。未選択なら空）
    strength_images: list[dict] = [] # 推奨強さの推定だけに使う全サンプル meta（空なら images を使う）
    prompts: list[str] = []          # 利用者が貼り付けたプロンプト
    trained_words: list[str] = []
    description: str = ""            # 版とモデルの説明文（/api/civitai/description）
    linked: list[dict] = []          # 選んだリンク先モデルの情報（/api/civitai/linked-materials）
    version_name: str = ""           # この LoRA の版の名前
    versions: list[str] = []         # モデルにある版の名前（説明文がどの版の話かを読み分ける手がかり）
    version_id: int | None = None
    lora_stem: str
    use_llm: bool = True
    use: str | None = None   # 先に使う問い合わせ先（/api/lora-sheet/status の choices の 1 つ）


class SheetOptionIn(BaseModel):
    name: str
    content: str = ""


class SheetChoiceIn(BaseModel):
    name: str
    options: list[SheetOptionIn] = []


class SheetToggleIn(BaseModel):
    name: str
    content: str = ""
    off_content: str = ""
    default: bool = False


class SheetOutfitIn(BaseModel):
    name: str
    content: str = ""
    choices: list[SheetChoiceIn] = []
    toggles: list[SheetToggleIn] = []


class SheetCharIn(BaseModel):
    name: str = ""
    content: str = ""
    choices: list[SheetChoiceIn] = []
    toggles: list[SheetToggleIn] = []
    outfits: list[SheetOutfitIn] = []


class LoraSheetEntry(BaseModel):
    name: str
    profile: str = "sdxl"
    category: str = ""
    lora_stem: str = ""
    weight: float | None = None
    clip_weight: float | None = None
    common: str = ""
    lora: str = ""
    memo: str = ""
    choices: list[SheetChoiceIn] = []
    toggles: list[SheetToggleIn] = []
    chars: list[SheetCharIn] = []
    old_name: str | None = None


def _check_seg(name: str):
    if not name or not re.fullmatch(rf"[{pexp.NAME_CH}]+", name):
        raise HTTPException(400, tr("server.prompts.namesCanUseLettersDigits"))


def _clean_sheet_parts(choices: list[SheetChoiceIn], toggles: list[SheetToggleIn]) -> tuple[list[dict], list[dict]]:
    """切替（choices）・ON/OFF（toggles）の検証と整形（シート親・グループ・パターン共通）"""
    clean_ch = []
    seen_g: set[str] = set()
    for ch in choices:
        gname = ch.name.strip()
        _check_seg(gname)
        if gname in seen_g:
            raise HTTPException(409, tr("server.prompts.alreadyExists3", name=gname))
        seen_g.add(gname)
        clean_opts = []
        seen_op: set[str] = set()
        for op in ch.options:
            opn = op.name.strip()
            _check_seg(opn)
            if opn in seen_op:
                raise HTTPException(409, tr("server.prompts.alreadyExists3", name=opn))
            seen_op.add(opn)
            clean_opts.append({"name": opn, "content": op.content.strip()})
        if clean_opts:
            clean_ch.append({"name": gname, "options": clean_opts})
    clean_tg = []
    seen_t: set[str] = set()
    for tg in toggles:
        tname = tg.name.strip()
        _check_seg(tname)
        if tname in seen_t:
            raise HTTPException(409, tr("server.prompts.alreadyExists3", name=tname))
        seen_t.add(tname)
        tg_obj = {"name": tname, "content": tg.content.strip(), "default": bool(tg.default)}
        if off_c := tg.off_content.strip():
            tg_obj["off_content"] = off_c
        clean_tg.append(tg_obj)
    return clean_ch, clean_tg


@router.get("/api/lora-sheets")
async def list_lora_sheets(profile: str | None = None):
    prof = get_profile(profile.strip())[0] if (profile and profile.strip()) else None
    return {"sheets": pstore().load_sheets(prof)}


@router.put("/api/lora-sheets")
async def put_lora_sheet(s: LoraSheetEntry):
    """LoRA シート（%名前）をプロファイル単位で保存する（作成・上書き・改名）"""
    name = s.name.strip().lstrip("%@")
    prof, _ = get_profile((s.profile or "sdxl").strip() or "sdxl")
    _check_seg(name)
    st = pstore()
    sheets = st.load_sheets()
    old = (s.old_name or "").strip().lstrip("%@") or None
    existing = {x["name"] for x in sheets if (x.get("profile") or "sdxl") == prof}
    if old not in existing:
        old = None
    if name != old and name in existing:
        raise HTTPException(409, tr("server.prompts.alreadyExists3", name="%" + name))
    root_ch, root_tg = _clean_sheet_parts(s.choices, s.toggles)
    clean_chars = []
    seen_c: set[str] = set()
    multi = len(s.chars) > 1
    for c in s.chars:
        cname = c.name.strip() if multi else (c.name.strip() or name)
        _check_seg(cname)
        if multi:
            if cname in seen_c:
                raise HTTPException(409, tr("server.prompts.alreadyExists3", name=cname))
            seen_c.add(cname)
        char_ch, char_tg = _clean_sheet_parts(c.choices, c.toggles)
        clean_outs = []
        seen_o: set[str] = set()
        for o in c.outfits:
            oname = o.name.strip()
            _check_seg(oname)
            if oname in seen_o:
                raise HTTPException(409, tr("server.prompts.alreadyExists3", name=oname))
            seen_o.add(oname)
            clean_ch, clean_tg = _clean_sheet_parts(o.choices, o.toggles)
            clean_outs.append({"name": oname, "content": o.content.strip(), "choices": clean_ch, "toggles": clean_tg})
        char_obj: dict = {"name": cname, "content": c.content.strip(), "outfits": clean_outs}
        if char_ch:
            char_obj["choices"] = char_ch
        if char_tg:
            char_obj["toggles"] = char_tg
        clean_chars.append(char_obj)
    # LoRA 特別枠（weight / clip_weight / common）を正規化し、互換用の lora 文字列も組み立てる
    stem = s.lora_stem.strip()
    if s.weight is not None:
        w = float(s.weight)
        wc = float(s.clip_weight) if s.clip_weight is not None else None
        common = s.common.strip()
    else:
        stem, w, wc, common = pexp.sheet_lora_parts({
            "lora_stem": stem, "lora": s.lora, "common": s.common if s.common else None,
        })
    saved: dict = {
        "name": name,
        "profile": prof,
        "category": s.category.strip(),
        "lora_stem": stem,
        "weight": w,
        "clip_weight": wc,
        "common": common,
        "lora": "",
        "memo": s.memo.strip(),
        "chars": clean_chars,
    }
    if root_ch:
        saved["choices"] = root_ch
    if root_tg:
        saved["toggles"] = root_tg
    saved["lora"] = pexp.format_sheet_lora(saved)
    out = [x for x in sheets if not ((x.get("profile") or "sdxl") == prof and x["name"] in (old, name))]
    out.append(saved)
    st.save_sheets(out)
    return {"ok": True, "name": name, "profile": prof}


@router.delete("/api/lora-sheets/{name}")
async def delete_lora_sheet(name: str, profile: str = "sdxl"):
    prof, _ = get_profile((profile or "sdxl").strip() or "sdxl")
    st = pstore()
    st.save_sheets([x for x in st.load_sheets() if not ((x.get("profile") or "sdxl") == prof and x["name"] == name)])
    return {"ok": True}


@router.get("/api/lora-sheet/status")
async def lora_sheet_status():
    ch = llm.sheet_choices()
    # 保存済みの @シート名 を %シート名 に書き換えたことを、最初の 1 回だけ知らせる（prompt/sheetmigrate.py）
    notice = await run_in_threadpool(sheetmigrate.take_notice, USERDATA_DIR)
    return {"enabled": bool(ch), "choices": ch, "migrated": notice}


@router.post("/api/lora-sheet/draft")
async def lora_sheet_draft(r: SheetDraftReq):
    """LoRA キャラシートの下書き（docs/lora-sheet.md）。材料をまとめて LLM に渡して分けさせ、答えを材料と照らす。
    LLM が使えない・答えが読めないときは、塊と割合で分ける仕組みで作る（llm: false と理由を返す）"""
    if not llm.sheet_enabled():
        raise HTTPException(404)
    prompts = [(im.get("meta") or {}).get("prompt") or "" for im in r.images] + r.prompts
    str_imgs = (r.strength_images or r.images) + [{"meta": {"prompt": p}} for p in r.prompts]
    strength = lorasheet.lora_strength(str_imgs, r.version_id, [r.lora_stem])
    reason = ""
    if r.use_llm:
        try:
            # claude / agy は長文対応（上限なし）、ollama は既定コンテキストに収める
            def make_mat(kind: str) -> str:
                limit = None if kind in ("claude", "agy") else lorasheet.DESC_MAX
                return lorasheet.build_materials(
                    prompts, r.trained_words, r.description,
                    version_name=r.version_name, versions=r.versions, linked=r.linked, desc_max=limit,
                )
            res = await llm.sheet(make_mat, use=r.use)
            if res["answer"].get("characters"):
                d = lorasheet.from_llm(res["answer"], prompts, r.trained_words, r.description,
                                       lora_stem=r.lora_stem, strength=strength, linked=r.linked)
                return {**d, "llm": True, "model": res["model"], "ms": res["ms"], "warnings": res["warnings"]}
            reason = "\n".join(res["warnings"] + [tr("server.prompts.sheetLlmNoAnswer")])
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
        raise HTTPException(404, tr("server.prompts.wildcardNotFound"))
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
            raise HTTPException(409, tr("server.prompts.alreadyExists2", name=name))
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
        raise HTTPException(400, tr("server.prompts.enterName"))
    if req.thumb and not req.thumb.startswith("/api/out/"):
        raise HTTPException(400, tr("server.prompts.useSavedGeneratedImageAs"))
    items = load_presets()
    clash = any(x["name"] == name for x in items) and name != (req.old_name or None)
    if clash and not req.overwrite:
        raise HTTPException(409, tr("server.prompts.alreadyExists3", name=name))
    items = [x for x in items if x["name"] not in (name, req.old_name)]
    items.append({"name": name, "positive": req.positive, "negative": req.negative, "thumb": req.thumb or None})
    save_presets(items)
    return {"ok": True, "name": name}


@router.delete("/api/presets/{name}")
async def delete_preset(name: str):
    save_presets([x for x in load_presets() if x["name"] != name])
    return {"ok": True}


class PatternsReq(BaseModel):
    positive: str = ""
    negative: str = ""
    count: int = 1   # 1 パターンあたりの枚数（バッチ回数）
    profile: str | None = None


@router.post("/api/expand/patterns")
async def expand_patterns(req: PatternsReq):
    """全パターン生成で何通りになるか（生成ボタンを押したときの確認用）。over なら上限を超えている"""
    prof = (req.profile or CFG.get("profile") or "sdxl").strip()
    pats, warns, over = await run_in_threadpool(
        xy_mod.expand_patterns, req.positive, req.negative, max(1, min(req.count, 100)), pstore(prof)
    )
    return {"count": len(pats), "over": over, "max": xy_mod.MAX_CELLS, "warnings": warns}


class ExpandReq(BaseModel):
    text: str
    n: int = 3
    profile: str | None = None


@router.post("/api/expand")
async def expand_preview(req: ExpandReq):
    prof = (req.profile or CFG.get("profile") or "sdxl").strip()
    st, out, warns = pstore(prof), [], []
    for _ in range(max(1, min(req.n, 10))):
        t, w = pexp.expand(req.text, st)
        out.append(t)
        warns += [x for x in w if x not in warns]
    return {"results": out, "warnings": warns}
