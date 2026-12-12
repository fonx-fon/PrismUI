"""LLM 機能（Ollama）：タグ→自然文・説明文から作る・プロンプト整理

- プリセット（モデル・温度・システムプロンプト）は機能ごとに複数持ち、userdata/llm.json に保存する
- LoRA・$辞書・__ワイルドカード__・{a|b}・コメントは LLM に触らせない（目印 ⟦n⟧ に置き換えて送り、戻す）
- 整理は LLM に「どのタグがどの分類か」だけを答えさせ、並べ替え・コメント付けはこちらで行う
  （LLM がタグを書き換えたり落としたりしても、元のタグはそのまま残る）
"""
from __future__ import annotations

import asyncio
import json
import re
import time
import uuid
from pathlib import Path
from typing import Callable

import httpx
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

import promptexpand as pexp
from util import atomic_write_json
import i18n
from i18n import tr

router = APIRouter()

_ctx: dict = {}


def setup(*, http: httpx.AsyncClient, ollama_url: Callable[[], str], userdata: Path, profile_kind: Callable[[str | None], str],
          keep_alive: Callable[[], str] = lambda: "", before_run=None):
    """keep_alive: Ollama にモデルを置いておく時間（"" は Ollama の既定）。
    before_run: 実行の前に呼ぶ async (model) -> None（自動 VRAM で画像側のメモリを空けるのに使う）"""
    _ctx.update(http=http, url=ollama_url, cfg_path=userdata / "llm.json",
                hist_path=userdata / "llm_history.json", profile_kind=profile_kind,
                keep_alive=keep_alive, before_run=before_run)


# 実行中の LLM 依頼。画面で「停止」されたときや、Ollama を解放するときに打ち切る
# （打ち切ると Ollama への接続が切れ、Ollama 側も文章を作るのをやめる）
_inflight: set[asyncio.Task] = set()


def cancel_inflight() -> int:
    n = 0
    for task in list(_inflight):
        if not task.done():
            task.cancel()
            n += 1
    return n


# 1回の返事の長さの上限（トークン）。繰り返しに入ったモデルが止まらなくなるのを防ぐ
NUM_PREDICT = 2048
NUM_PREDICT_THINK = 8192


FUNCS = ("convert", "ja", "organize")
# "ja" は「説明文から作る」（以前は日本語専用だった名残。保存済みのプリセット・画面の状態と合わせるため id は変えない）
FUNC_LABEL = {"convert": "server.llm.funcConvert", "ja": "server.llm.funcJa", "organize": "server.llm.funcOrganize"}
DEFAULT_CATEGORIES = [
    "server.llm.catQuality", "server.llm.catCharacter", "server.llm.catOutfit",
    "server.llm.catExpression", "server.llm.catComposition", "server.llm.catBackground", "server.llm.catStyle",
]
HIST_MAX = 100

DEFAULT_SYSTEM = {
    "convert": """You convert Danbooru-style tags into a natural English description for an anime image model ({{profile}}).

Rules:
- Write 1-3 sentences describing the subject, appearance, clothing, expression, pose, composition and background.
- Use only information present in the tags. Do not invent new details.
- Ignore quality tags such as masterpiece or best quality.
- Tokens like ⟦0⟧ ⟦1⟧ are protected placeholders. If you mention them, copy them exactly. Never translate or change them.
- Output only the description. No explanations, no quotes, no lists.""",
    "ja": """You turn a scene description (in any language) into a prompt for an anime image model ({{profile}}).

Rules:
- {{format}}
- Use common Danbooru tags in English, lowercase, separated by ", ".
- Start with the subject count tag (1girl, 1boy, 2girls, no humans ...).
- Do not add quality tags (masterpiece etc.). Do not add anything the description does not imply.
- Output only the prompt. No explanations, no quotes.""",
    "organize": """You classify image prompt tags into categories and name each group by its SPECIFIC content.

Categories: {{categories}}
Use "{{other}}" when nothing fits.

You get a numbered list of tags. Reply only with a JSON object with two keys:
- "tags": maps every number to one category name from the list, e.g. {"0": "<a category>", "1": "{{other}}"}.
- "names": maps each used category (excluding "{{other}}") to a short, concrete dictionary name (in {{lang}}) that identifies WHAT specifically those tags depict—never a generic rephrasing of the category name.
  - Base each name strictly on the actual tags in that group: e.g. a character name or distinct look ("Yato_Kukuru", "ピンク髪ロング"), a specific outfit ("メイド服", "制服", "黒ジャケット赤スカート"), a specific expression/pose ("無表情", "笑顔ピース"), or a specific setting ("夕暮れの教室", "夜の街").
  - NEVER output generic category descriptions like "キャラクターの特徴", "衣服とスタイル", "表情と動作", "character features", or "clothing style".
  - Omit a category from "names" if it only has generic/quality tags (e.g. masterpiece, best quality) with no distinct subject.
Tags like $name or __name__ are user-defined macros; guess the category from the name.""",
}
FORMAT_RULE = {
    "tags": "Output only comma-separated Danbooru tags.",
    "tags_nat": "Output comma-separated Danbooru tags first, then one blank line, then 1-3 natural English sentences describing the scene.",
}
# 過去の既定の文面。保存済みプリセットがこれらのままなら、今の既定に置き換える
_OLD_ORGANIZE_V2 = """You classify image prompt tags into categories.

Categories: {{categories}}
Use "{{other}}" when nothing fits.

You get a numbered list of tags. Reply only with a JSON object that maps every number to one category name from the list, e.g. {"0": "<a category>", "1": "{{other}}"}.
Tags like $name or __name__ are user-defined macros; guess the category from the name."""
_OLD_ORGANIZE_V3 = """You classify image prompt tags into categories and give each category a short descriptive label.

Categories: {{categories}}
Use "{{other}}" when nothing fits.

You get a numbered list of tags. Reply only with a JSON object with two keys:
- "tags": maps every number to one category name from the list, e.g. {"0": "<a category>", "1": "{{other}}"}.
- "labels": maps each used category (excluding "{{other}}") to a very short descriptive name (1-4 words, in {{lang}}) summarizing what the tags in that category depict (e.g. a specific outfit, character type, setting, or style). Omit a category if no meaningful summary applies.
Tags like $name or __name__ are user-defined macros; guess the category from the name."""
_OLD_SYSTEM = {
    "ja": [DEFAULT_SYSTEM["ja"].replace("a scene description (in any language)", "a Japanese scene description")],
    "organize": [
        # 「その他」を日本語で決め打ちしていた頃（英語の画面では分類名も英語になる）
        _OLD_ORGANIZE_V2.replace(
            'one category name from the list, e.g. {"0": "<a category>", "1": "{{other}}"}',
            'one category name, e.g. {"0": "品質", "1": "キャラ・外見"}').replace('"{{other}}"', '"その他"'),
        # ラベル（塊の要約名）を返す前の既定
        _OLD_ORGANIZE_V2,
        # 汎用的な分類の言い換えが出やすかった初版
        _OLD_ORGANIZE_V3,
    ],
}
_LANG_NAMES = {"ja": "Japanese", "en": "English"}


def _lang_name() -> str:
    """LLM へ渡す言語名（画面の言語に合わせる）"""
    code = i18n.lang()
    return _LANG_NAMES.get(code, code)


def _other() -> str:
    """どれにも当てはまらないタグの分類名（画面の言語で）"""
    return tr("server.llm.catOther")


def _default_cats() -> list[str]:
    return [tr(c) for c in DEFAULT_CATEGORIES]


def _is_default_cats(cats: list[str]) -> bool:
    """既定の分類のまま（どの言語の既定でもよい）。言語を切り替えたら、その言語の既定に置き換える"""
    return all(c in i18n.variants(d) for c, d in zip(cats, DEFAULT_CATEGORIES)) and len(cats) == len(DEFAULT_CATEGORIES)


def _default_preset(func: str) -> dict:
    return {"id": "default", "name": tr("server.llm.default"), "model": "", "temperature": 0.2 if func == "organize" else 0.5,
            "think": False, "style": "tags_nat" if func == "convert" else "", "system": DEFAULT_SYSTEM[func]}


def _defaults() -> dict:
    return {"funcs": {f: {"active": "default", "presets": [_default_preset(f)]} for f in FUNCS},
            "categories": _default_cats()}


def load_cfg() -> dict:
    d = _defaults()
    p: Path = _ctx["cfg_path"]
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return d
    for f in FUNCS:
        fr = (raw.get("funcs") or {}).get(f) or {}
        pres = [x for x in fr.get("presets") or [] if isinstance(x, dict) and x.get("id")]
        if pres:
            base = _default_preset(f)
            d["funcs"][f]["presets"] = [{**base, **x} for x in pres]
            for p in d["funcs"][f]["presets"]:
                cur_sys = p.get("system", "").strip()
                if any(cur_sys == old.strip() for old in _OLD_SYSTEM.get(f, ())):
                    p["system"] = DEFAULT_SYSTEM[f]
            ids = {x["id"] for x in pres}
            d["funcs"][f]["active"] = fr.get("active") if fr.get("active") in ids else pres[0]["id"]
    cats = [str(c).strip() for c in raw.get("categories") or [] if str(c).strip()]
    if cats and not _is_default_cats(cats):
        d["categories"] = cats
    return d


def save_cfg(d: dict):
    atomic_write_json(_ctx["cfg_path"], d)


def _load_hist() -> list:
    try:
        h = json.loads(_ctx["hist_path"].read_text(encoding="utf-8"))
        return h if isinstance(h, list) else []
    except (OSError, ValueError):
        return []


def _push_hist(item: dict):
    h = [item] + _load_hist()
    atomic_write_json(_ctx["hist_path"], h[:HIST_MAX], indent=1)


# ---------- 守るトークン（LoRA・辞書・ワイルドカード・選択肢・コメント） ----------
LORA_RE = re.compile(r"<lora:[^<>]+>", re.I)


def _brace_spans(text: str) -> list[tuple[int, int]]:
    spans, depth, start = [], 0, 0
    for i, ch in enumerate(text):
        if ch == "\\":
            continue
        if ch == "{" and (i == 0 or text[i - 1] != "\\"):
            if depth == 0:
                start = i
            depth += 1
        elif ch == "}" and depth and text[i - 1] != "\\":
            depth -= 1
            if depth == 0:
                spans.append((start, i + 1))
    return spans


def mask(text: str) -> tuple[str, list[str]]:
    """{..}・$辞書・__ワイルドカード__ を ⟦n⟧ に置き換える（LoRA とコメントは呼び出し側で先に外す）"""
    toks: list[str] = []
    out, last = [], 0
    for s, e in _brace_spans(text):
        out.append(text[last:s])
        out.append(f"⟦{len(toks)}⟧")
        toks.append(text[s:e])
        last = e
    out.append(text[last:])
    t = "".join(out)

    def rep(m):
        toks.append(m.group(0))
        return f"⟦{len(toks) - 1}⟧"
    t = pexp.WILD_RE.sub(rep, t)
    t = pexp.DICT_RE.sub(rep, t)
    return t, toks


PH_RE = re.compile(r"⟦\s*(\d+)\s*⟧|\[\[\s*(\d+)\s*\]\]")


def unmask(text: str, toks: list[str]) -> tuple[str, list[str]]:
    used = set()

    def rep(m):
        i = int(m.group(1) or m.group(2))
        if i < len(toks):
            used.add(i)
            return toks[i]
        return ""
    t = PH_RE.sub(rep, text)
    missing = [toks[i] for i in range(len(toks)) if i not in used]
    return t, missing


def _tidy(text: str) -> str:
    t = re.sub(r"[ \t]+", " ", text)
    t = re.sub(r"\s*,(\s*,)+", ",", t)
    t = re.sub(r"^[\s,]+|[\s,]+$", "", t)
    return re.sub(r" *\n *", "\n", t)


def _clean_reply(text: str) -> str:
    t = re.sub(r"<think>[\s\S]*?</think>", "", text or "", flags=re.I).strip()
    m = re.fullmatch(r"```[\w-]*\n?([\s\S]*?)\n?```", t)
    if m:
        t = m.group(1).strip()
    if len(t) > 1 and t[0] == t[-1] and t[0] in "\"'「":
        t = t[1:-1].strip()
    return t


# ---------- 整理：タグに分ける・組み立てる ----------
def split_items(text: str) -> list[dict]:
    """トップレベルのカンマ・改行でタグに分ける。// 行コメントは独立項目、/* */ はタグの一部として扱う"""
    items: list[dict] = []
    buf, depth, i, n = [], 0, 0, len(text)

    def flush():
        s = "".join(buf).strip()
        buf.clear()
        if s:
            items.append({"text": s, "kind": "tag"})
    while i < n:
        ch = text[i]
        if ch == "\\" and i + 1 < n:
            buf.append(text[i:i + 2]); i += 2; continue
        if text.startswith("/*", i):
            j = text.find("*/", i + 2)
            j = n if j == -1 else j + 2
            buf.append(text[i:j]); i = j; continue
        if depth == 0 and text.startswith("//", i):
            flush()
            j = text.find("\n", i)
            j = n if j == -1 else j
            items.append({"text": text[i:j].rstrip(), "kind": "comment"})
            i = j; continue
        if ch in "({[<":
            depth += 1
        elif ch in ")}]>" and depth:
            depth -= 1
        if depth == 0 and ch in ",\n":
            flush(); i += 1; continue
        buf.append(ch); i += 1
    flush()
    return items


def _norm(s: str) -> str:
    s = re.sub(r"/\*[\s\S]*?\*/", "", s).strip().lower().replace("_", " ")
    m = re.fullmatch(r"\((.+):[-\d.]+\)", s)
    if m:
        s = m.group(1)
    return re.sub(r"\s+", " ", s.strip("() "))


_KEY_BAD_RE = re.compile(rf"[^{pexp.NAME_CH}]+")


def _clean_label(raw, cat: str = "") -> str:
    """LLM が返した分類ラベル（塊の要約名）を整える。空や分類名そのものは捨てる"""
    if not isinstance(raw, str):
        return ""
    s = re.sub(r"[\r\n]+", " ", raw).strip().strip("\"'`「」『』$ ")
    s = re.sub(r"\s+", " ", s)[:32].strip()
    if not s or (cat and s.lower() == cat.strip().lower()):
        return ""
    return s


def _label_to_key(label: str) -> str:
    """ラベルを辞書キー（$名前）として使える文字へ整える"""
    s = re.sub(r"[\s/・,、]+", "_", label.strip())
    s = _KEY_BAD_RE.sub("", s)
    s = re.sub(r"_+", "_", s).strip("_-")
    if re.fullmatch(r"[A-Za-z0-9_-]+", s):
        s = s.lower()
    return s[:32]


def _is_auto_hdr(comment_text: str, hdr: set[str]) -> bool:
    """整理で自動挿入した見出しコメント（// 分類 または // 分類: ラベル）かどうか"""
    body = comment_text[2:].strip()
    if body in hdr:
        return True
    for sep in (":", "："):
        head, found, _ = body.partition(sep)
        if found and head.strip() in hdr:
            return True
    return False


def build_organized(items: list[dict], cats: list[str], mode: str,
                    labels: dict[str, str] | None = None) -> tuple[str, list[dict]]:
    order = cats + ["LoRA", _other()]
    labels = labels or {}
    lines: list[str] = []
    groups: dict[str, list[str]] = {}

    def emit(cat: str, tags: list[str], pre: list[str]):
        lines.extend(pre)
        if tags:
            lbl = labels.get(cat, "")
            lines.append(f"// {cat}: {lbl}" if lbl else f"// {cat}")
            lines.append(", ".join(tags) + ",")
            groups.setdefault(cat, []).extend(tags)
    if mode == "regroup":
        by: dict[str, list[str]] = {}
        extra: list[str] = []
        for it in items:
            if it["kind"] == "comment":
                extra.append(it["text"]); continue
            by.setdefault(it["cat"], []).append(it["text"])
        for c in order + [c for c in by if c not in order]:
            if by.get(c):
                emit(c, by[c], [])
        if extra:
            lines.append("")
            lines.extend(extra)
    else:
        cur, tags, pre = None, [], []
        for it in items:
            if it["kind"] == "comment":
                if tags:
                    emit(cur, tags, pre); tags, pre = [], []
                pre.append(it["text"]); continue
            if it["cat"] != cur and tags:
                emit(cur, tags, pre); tags, pre = [], []
            cur = it["cat"]
            tags.append(it["text"])
        emit(cur, tags, pre) if (tags or pre) else None
    out = "\n".join(lines).rstrip()
    if out.endswith(","):
        out = out[:-1]
    out_groups = []
    for c, v in groups.items():
        lbl = labels.get(c, "")
        out_groups.append({"category": c, "label": lbl, "key": _label_to_key(lbl) if lbl else "", "text": ", ".join(v)})
    return out, out_groups


# ---------- Ollama 呼び出し ----------
async def list_models() -> list[dict]:
    url = _ctx["url"]()
    if not url:
        raise HTTPException(400, tr("server.llm.ollamaURLNotSet"))
    try:
        r = await _ctx["http"].get(f"{url}/api/tags", timeout=8)
        r.raise_for_status()
    except httpx.HTTPError as e:
        raise HTTPException(502, tr("server.llm.cannotConnectOllama", e=e)) from e
    out = []
    for m in r.json().get("models", []):
        det = m.get("details") or {}
        out.append({"name": m.get("name"), "size": m.get("size"), "family": det.get("family"),
                    "params": det.get("parameter_size"), "quant": det.get("quantization_level")})
    out.sort(key=lambda x: x["name"] or "")
    return out


async def chat(model: str, system: str, user: str, *, temperature: float, think: bool, fmt: str | None = None) -> dict:
    url = _ctx["url"]()
    body = {"model": model, "stream": False, "think": bool(think),
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "options": {"temperature": float(temperature), "num_predict": NUM_PREDICT_THINK if think else NUM_PREDICT}}
    if ka := (_ctx["keep_alive"]() or "").strip():
        body["keep_alive"] = int(ka) if ka.isdigit() else ka
    if fmt:
        body["format"] = fmt
    t0 = time.perf_counter()
    try:
        r = await _ctx["http"].post(f"{url}/api/chat", json=body, timeout=600)
        if r.status_code == 400 and "think" in r.text.lower():
            body.pop("think")  # 考える機能のないモデル
            r = await _ctx["http"].post(f"{url}/api/chat", json=body, timeout=600)
    except httpx.HTTPError as e:
        raise HTTPException(502, tr("server.llm.cannotConnectOllama", e=e)) from e
    if r.status_code >= 400:
        try:
            msg = r.json().get("error") or r.text
        except ValueError:
            msg = r.text
        raise HTTPException(502, f"Ollama: {msg}")
    j = r.json()
    return {"text": (j.get("message") or {}).get("content", ""), "ms": int((time.perf_counter() - t0) * 1000),
            "tokens": j.get("eval_count"), "truncated": j.get("done_reason") == "length"}


def _render(tpl: str, **kw) -> str:
    # システムプロンプト内の // と /* */ はメモ・一時的な無効化として扱い、LLM には送らない。
    # 差し込む値（タグなど）の中身には触れないよう、差し込む前に取り除く
    tpl = pexp.strip_comments(tpl)
    return re.sub(r"\{\{\s*(\w+)\s*\}\}", lambda m: str(kw.get(m.group(1), m.group(0))), tpl)


# ---------- API ----------
class LlmCfgReq(BaseModel):
    funcs: dict
    categories: list[str]


class RunReq(BaseModel):
    func: str
    text: str
    profile: str | None = None
    preset_id: str | None = None
    preset: dict | None = None    # LLM タブの「試す」：保存前の内容で実行
    mode: str | None = None       # organize: keep / regroup


@router.get("/api/llm/models")
async def api_models():
    return {"models": await list_models()}


@router.get("/api/llm/config")
async def api_get_cfg():
    return {**load_cfg(), "defaults": {f: _default_preset(f) for f in FUNCS},
            "default_categories": _default_cats(), "labels": {k: tr(v) for k, v in FUNC_LABEL.items()}}


@router.put("/api/llm/config")
async def api_put_cfg(req: LlmCfgReq):
    d = _defaults()
    for f in FUNCS:
        fr = req.funcs.get(f) or {}
        pres = []
        for x in fr.get("presets") or []:
            if not isinstance(x, dict):
                continue
            p = {**_default_preset(f), **{k: x[k] for k in ("id", "name", "model", "temperature", "think", "style", "system") if k in x}}
            p["id"] = str(p["id"] or uuid.uuid4().hex[:8])
            p["name"] = str(p["name"] or tr("server.llm.untitled")).strip()[:40]
            try:
                p["temperature"] = max(0.0, min(2.0, float(p["temperature"])))
            except (TypeError, ValueError):
                p["temperature"] = 0.5
            pres.append(p)
        if pres:
            d["funcs"][f]["presets"] = pres
            ids = [p["id"] for p in pres]
            d["funcs"][f]["active"] = fr.get("active") if fr.get("active") in ids else ids[0]
    cats = [c.strip() for c in req.categories if c and c.strip()]
    d["categories"] = list(dict.fromkeys(cats)) or _default_cats()
    save_cfg(d)
    return {"ok": True}


@router.get("/api/llm/history")
async def api_hist():
    return {"items": _load_hist()}


@router.delete("/api/llm/history")
async def api_hist_clear():
    _ctx["hist_path"].write_text("[]", encoding="utf-8")
    return {"ok": True}


@router.post("/api/llm/run")
async def api_run(req: RunReq, request: Request):
    """画面の「停止」（接続の切断）に気づいたら、Ollama への依頼も打ち切る"""
    task = asyncio.create_task(_run(req))
    _inflight.add(task)
    try:
        while True:
            done, _ = await asyncio.wait({task}, timeout=0.5)
            if done:
                break
            if await request.is_disconnected():
                task.cancel()
                break
        try:
            return task.result()
        except asyncio.CancelledError:
            raise HTTPException(409, tr("server.llm.cancelled")) from None
    finally:
        _inflight.discard(task)


async def _run(req: RunReq) -> dict:
    if req.func not in FUNCS:
        raise HTTPException(400, "unknown func")
    cfg = load_cfg()
    fc = cfg["funcs"][req.func]
    if req.preset:
        preset = {**_default_preset(req.func), **req.preset}
    else:
        pid = req.preset_id or fc["active"]
        preset = next((p for p in fc["presets"] if p["id"] == pid), fc["presets"][0])
    model = preset.get("model") or ""
    if not model:
        ms = await list_models()
        if not ms:
            raise HTTPException(400, tr("server.llm.ollamaHasNoModelsInstalled"))
        model = ms[0]["name"]
    kind = _ctx["profile_kind"](req.profile)
    prof_name = "Anima" if kind == "anima" else "SDXL / Illustrious"
    text = req.text or ""
    if not text.strip():
        raise HTTPException(400, tr("server.llm.inputEmpty"))
    common = dict(temperature=preset.get("temperature", 0.5), think=preset.get("think", False))
    res: dict = {"func": req.func, "model": model, "preset": preset.get("name"), "warnings": []}
    if _ctx.get("before_run"):
        await _ctx["before_run"](model)

    if req.func == "convert":
        body = pexp.strip_comments(text)
        loras = LORA_RE.findall(body)
        body = _tidy(LORA_RE.sub("", body))
        masked, toks = mask(body)
        system = _render(preset["system"], profile=prof_name, tags=masked)
        r = await chat(model, system, masked, **common)
        sentence, missing = unmask(_clean_reply(r["text"]), toks)
        sentence = re.sub(r"\s+", " ", sentence).strip()
        res.update(sentence=sentence, keep=loras + missing, ms=r["ms"], tokens=r["tokens"])
        out_preview = sentence
    elif req.func == "ja":
        style = "tags_nat" if kind == "anima" else "tags"
        system = _render(preset["system"], profile=prof_name, format=FORMAT_RULE[style])
        r = await chat(model, system, text, **common)
        out = _clean_reply(r["text"])
        tags, _, nat = out.partition("\n\n")
        tags = _tidy(tags.replace("\n", ", "))
        out = tags + ("\n\n" + re.sub(r"\s+", " ", nat).strip() if nat.strip() else "")
        res.update(output=out, style=style, ms=r["ms"], tokens=r["tokens"])
        out_preview = out
    else:
        cats = cfg["categories"]
        items = split_items(text)
        other = _other()
        hdr = set(cats) | {"LoRA"} | i18n.variants("server.llm.catOther")
        items = [it for it in items if not (it["kind"] == "comment" and _is_auto_hdr(it["text"], hdr))]
        ask = []
        for it in items:
            if it["kind"] != "tag":
                continue
            if LORA_RE.fullmatch(it["text"]):
                it["cat"] = "LoRA"
            else:
                it["idx"] = len(ask)
                ask.append(re.sub(r"/\*[\s\S]*?\*/", "", it["text"]).strip() or it["text"])
        r = {"ms": 0, "tokens": 0}
        mapping: dict = {}
        raw_labels: dict = {}
        if ask:
            system = _render(preset["system"], categories=", ".join(cats), profile=prof_name, other=other, lang=_lang_name())
            user = "\n".join(f"{i}: {t}" for i, t in enumerate(ask))
            r = await chat(model, system, user, fmt="json", **common)
            try:
                parsed = json.loads(_clean_reply(r["text"]))
                if isinstance(parsed, dict):
                    if isinstance(parsed.get("tags"), dict):
                        mapping = parsed["tags"]
                        cand = parsed.get("names") if isinstance(parsed.get("names"), dict) else parsed.get("labels")
                        if isinstance(cand, dict):
                            raw_labels = cand
                    else:
                        # 旧形式 {"0": "服装", ...} にもそのまま対応
                        mapping = parsed
            except ValueError:
                res["warnings"].append(tr("server.llm.couldNotReadLLMS", other=other))
        valid = set(cats)
        labels = {c: lbl for c in cats if (lbl := _clean_label(raw_labels.get(c), c))}
        miss = 0
        for it in items:
            if "idx" in it:
                c = str(mapping.get(str(it["idx"]), "")).strip()
                if c not in valid:
                    miss += c == ""
                    c = other
                it["cat"] = c
        if miss and mapping:
            res["warnings"].append(tr("server.llm.tagsGotNoCategorySo", miss=miss, other=other))
        seen: dict[str, str] = {}
        dups = []
        for it in items:
            if it["kind"] == "tag":
                k = _norm(it["text"])
                if k in seen:
                    dups.append(it["text"])
                seen.setdefault(k, it["text"])
        mode = "regroup" if req.mode == "regroup" else "keep"
        out, groups = build_organized(items, cats, mode, labels)
        alt, _ = build_organized(items, cats, "keep" if mode == "regroup" else "regroup", labels)
        res.update(output=out, variants={mode: out, ("keep" if mode == "regroup" else "regroup"): alt},
                   groups=groups, labels=labels, duplicates=dups, ms=r["ms"], tokens=r["tokens"])
        out_preview = out

    if r.get("truncated"):
        res["warnings"].append(tr("server.llm.truncated"))
    _push_hist({"t": int(time.time()), "func": req.func, "preset": preset.get("name"), "model": model,
                "input": text[:4000], "output": out_preview[:4000], "ms": res.get("ms")})
    return res
