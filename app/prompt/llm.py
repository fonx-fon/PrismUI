"""LLM 機能（Ollama）：タグ→自然文・説明文から作る・プロンプト整理

- プリセット（モデル・温度・システムプロンプト）は機能ごとに複数持ち、userdata/llm.json に保存する
- LoRA・$辞書・__ワイルドカード__・{a|b}・コメントは LLM に触らせない（目印 ⟦n⟧ に置き換えて送り、戻す）
- 整理は LLM に「どのタグがどの分類か」だけを答えさせ、並べ替え・コメント付けはこちらで行う
  （LLM がタグを書き換えたり落としたりしても、元のタグはそのまま残る）
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from typing import Awaitable, Callable

import httpx
from fastapi import HTTPException

from prompt import promptexpand as pexp
from core.util import atomic_write_json
from core import i18n
from core.i18n import tr

_ctx: dict = {}


def setup(*, http: httpx.AsyncClient, ollama_url: Callable[[], str], userdata: Path, profile_def: Callable[[str | None], dict],
          keep_alive: Callable[[], str] = lambda: "", before_run=None, advanced: Callable[[], bool] = lambda: False):
    """profile_def: プロファイルの定義（PROFILE_DEFS の 1 件。llm_name と prompt_style を使う）を返す。
    keep_alive: Ollama にモデルを置いておく時間（"" は Ollama の既定）。
    before_run: 実行の前に呼ぶ async (model) -> None（自動 VRAM で画像側のメモリを空けるのに使う）。
    advanced: 詳細設定（機能ごとのプリセット）を使うか。オフなら既定のプリセットに共通のモデル・考える設定を載せて使う"""
    _ctx.update(http=http, url=ollama_url, cfg_path=userdata / "llm.json",
                hist_path=userdata / "llm_history.json", sheet_path=userdata / "sheet_llm.txt", profile_def=profile_def,
                keep_alive=keep_alive, before_run=before_run, advanced=advanced)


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
NUM_PREDICT_SHEET = 16384  # キャラシートの答え。考える分も含む（衣装の多い LoRA は 2048 では途中で切れる）


FUNCS = ("convert", "ja", "organize", "sheet")
# "ja" は「説明文から作る」（以前は日本語専用だった名残。保存済みのプリセット・画面の状態と合わせるため id は変えない）
FUNC_LABEL = {"convert": "server.llm.funcConvert", "ja": "server.llm.funcJa", "organize": "server.llm.funcOrganize",
              "sheet": "server.llm.funcSheet"}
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
    # LoRA キャラシート（docs/lora-sheet.md）。材料（版・トリガーワード・説明文・選択されたサンプル）をまとめて渡し、分け方を答えさせる
    "sheet": """You turn the materials of a character LoRA into a structured character sheet: the characters it can draw, each character's outfits, and any per-outfit variations (exclusive choices and on/off optional parts).

You get these materials:
- VERSION: the name of this LoRA file's version, and the other versions of the same model (if any).
- TRIGGER WORDS: as the author lists them for this version. Often one line per outfit, like "trigger, hair, eyes, clothes...".
- DESCRIPTION: text of the model page (may be empty, may mix languages, may contain changelogs and ads).
  It is shared by all versions, so it may describe outfits or triggers of other versions. Use the VERSION names to tell which parts belong to this version.
- LINKED MODELS (optional, only present when the user selected linked pages): descriptions and trigger words of linked individual character LoRAs referenced by a pack/multi-character LoRA. Use them for the characters included in this LoRA.
- SAMPLE PROMPTS (optional, only present when the user selected samples): sample image prompts. Do NOT invent outfits from generic dress-up clothes in samples that are not supported by TRIGGER WORDS or DESCRIPTION.

Reply only with a JSON object:
{"characters": [{"name": "...", "triggers": ["..."], "features": ["..."],
                 "outfits": [{"name": "...", "triggers": ["..."], "tags": ["..."],
                              "choices": [{"name": "...", "options": [{"name": "...", "tags": ["..."]}]}],
                              "toggles": [{"name": "...", "tags": ["..."], "default": true}]}]}],
 "common_triggers": ["..."], "strength": null}

How to split:
- Most LoRAs draw ONE character. Make several characters only when the materials name different people (different character names, or clearly different hair and eye colors).
- Several trigger lines for the same person are OUTFITS of that one character, even when each line has its own trigger word.
- Character triggers & features: ONLY put tags that are explicitly shared by ALL outfits (or listed as a shared base appearance). If each outfit has its own trigger word and its own hairstyle/appearance tags (common in multi-outfit LoRAs), leave character triggers and features empty [] rather than pulling outfit-specific tags up to the character.
- outfits: one per distinct set of clothes of THIS version: the outfits in TRIGGER WORDS, plus the outfits the DESCRIPTION gives for this version (authors often list only some outfits in TRIGGER WORDS; if the version name says how many outfits it has, use that as a guide). Do not add outfits that only other versions have. Scenes, places, poses and actions are not outfits.
- outfit tags: the base clothes/accessories/hair tags that always apply to that outfit (do not repeat tags placed in choices or toggles).
- choices (exclusive options, e.g. "A or B"): when DESCRIPTION lists alternative variants within one outfit (such as two hairstyles "long hair, ... or bob cut, ...", or two alternative tops/dresses), put the shared tags in outfit tags and put only the differing tags in choices. Put the default/first variant first. Leave choices [] if the outfit has no alternatives.
- toggles (optional on/off parts): when DESCRIPTION lists removable/optional parts for an outfit (such as coat/haori, mask, glasses, hat, pantyhose, footwear, weapon/katana, hood), put each part in toggles. Set "default": true for standard parts of the outfit (e.g. footwear, pantyhose, standard jacket/haori) and "default": false for extra accessories/props (e.g. mask, weapon, hat). Also if two variants only differ by adding/removing one piece (like with/without haori), prefer a toggle over a choice. Leave toggles [] if not listed.
- triggers: trigger words from TRIGGER WORDS, or trigger words the DESCRIPTION gives for this version. A trigger used for one outfit goes to that outfit. A trigger that calls the character in any outfit goes to the character.
- common_triggers: trigger words shared by every character (only with several characters).
- Leave out poses, expressions, emotions, actions, backgrounds, places, composition, camera, lighting, people counts (1girl, solo), quality and rating tags, and other LoRAs.

Example. DESCRIPTION lists outfit "Ninja" with trigger "EmaNinja", Hairstyle "long hair, streaked hair or bob cut, streaked hair", Clothing "ninja dress, haori or ninja dress", Mask "ninja mask", Footwear "high heel boots". Answer:
{"characters": [{"name": "Ema", "triggers": [], "features": [],
  "outfits": [{"name": "忍者", "triggers": ["EmaNinja"], "tags": ["streaked hair", "ninja dress"],
               "choices": [{"name": "髪型", "options": [{"name": "ロング", "tags": ["long hair"]}, {"name": "ボブ", "tags": ["bob cut"]}]}],
               "toggles": [{"name": "羽織", "tags": ["haori"], "default": true}, {"name": "靴", "tags": ["high heel boots"], "default": true}, {"name": "マスク", "tags": ["ninja mask"], "default": false}]}]}],
 "common_triggers": [], "strength": null}

Other rules:
- Copy every tag exactly as written in the materials. Never invent, translate, merge or rephrase tags.
- name: a short name for each character, outfit, choice group, option, and toggle, in {{lang}}, from DESCRIPTION or trigger words. Letters, digits, "_", "-" or Japanese only, no spaces.
- strength: the recommended LoRA weight only if the DESCRIPTION states a number for it; otherwise null.
- When the materials don't tell, leave it out rather than guess.""",
}
# {{format}} に入る。タグの書き方はタグを使う形式だけに付ける（文だけの形式に残すと、タグで返してくる）
_TAG_RULES = """
- Use common Danbooru tags in English, lowercase, separated by ", ".
- Start with the subject count tag (1girl, 1boy, 2girls, no humans ...)."""
FORMAT_RULE = {
    "tags": "Output only comma-separated Danbooru tags." + _TAG_RULES,
    "tags_nat": "Output comma-separated Danbooru tags first, then one blank line, then 1-3 natural English sentences describing the scene." + _TAG_RULES,
    "nat": "Output only 1-4 natural English sentences describing the scene. Do not output tags or lists.",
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
_OLD_SHEET_V1 = """You turn the materials of a character LoRA into a reusable prompt dictionary: the characters it can draw and each character's outfits.

You get these materials:
- VERSION: the name of this LoRA file's version, and the other versions of the same model (if any).
- TRIGGER WORDS: as the author lists them for this version. Often one line per outfit, like "trigger, hair, eyes, clothes...".
- DESCRIPTION: text of the model page (may be empty, may mix languages, may contain changelogs and ads).
  It is shared by all versions, so it may describe outfits or triggers of other versions. Use the VERSION names to tell which parts belong to this version.
- SAMPLE PROMPTS: prompts of the author's sample images for this version.

Reply only with a JSON object:
{"characters": [{"name": "...", "triggers": ["..."], "features": ["..."],
                 "outfits": [{"name": "...", "triggers": ["..."], "tags": ["..."]}]}],
 "common_triggers": ["..."], "strength": null}

How to split:
- Most LoRAs draw ONE character. Make several characters only when the materials name different people (different character names, or clearly different hair and eye colors).
- Several trigger lines for the same person are OUTFITS of that one character, even when each line has its own trigger word.
- features: what stays the same in every outfit (hair color, eye color, ears, tail, body, the character's name tag). Never clothes or accessories.
- outfits: one per distinct set of clothes of THIS version: the outfits in TRIGGER WORDS, plus the outfits the DESCRIPTION gives for this version (authors often list only some outfits in TRIGGER WORDS; if the version name says how many outfits it has, use that as a guide). Do not add outfits that only other versions have. Scenes, places, poses and actions are not outfits.
- outfit tags: the clothes and accessories of that outfit (and the hairstyle, if it changes with the outfit).
- triggers: trigger words from TRIGGER WORDS, or trigger words the DESCRIPTION gives for this version. A trigger used for one outfit goes to that outfit. A trigger that calls the character in any outfit goes to the character.
- common_triggers: trigger words shared by every character (only with several characters).
- Leave out poses, expressions, emotions, actions, held objects, backgrounds, places, composition, camera, lighting, people counts (1girl, solo), quality and rating tags, and other LoRAs.

Example. TRIGGER WORDS: "mika, pink hair, yellow eyes, halo, school uniform, blue necktie" and "mika_swim, pink hair, yellow eyes, halo, white bikini". Answer:
{"characters": [{"name": "Mika", "triggers": ["mika"], "features": ["pink hair", "yellow eyes", "halo"],
  "outfits": [{"name": "制服", "triggers": [], "tags": ["school uniform", "blue necktie"]},
              {"name": "水着", "triggers": ["mika_swim"], "tags": ["white bikini"]}]}],
 "common_triggers": [], "strength": null}

Other rules:
- Copy every tag exactly as written in TRIGGER WORDS, DESCRIPTION or SAMPLE PROMPTS. Never invent, translate, merge or rephrase tags.
- The DESCRIPTION often lists more tags for an outfit than TRIGGER WORDS (hair ornaments, shoes, glasses). Add them to that outfit when they belong to this version.
- name: a short name for each character and outfit, in {{lang}}, from the DESCRIPTION or the trigger words. Letters, digits, "_", "-" or Japanese only, no spaces.
- strength: the recommended LoRA weight only if the DESCRIPTION states a number for it; otherwise null.
- When the materials don't tell, leave it out rather than guess."""
_OLD_SHEET_V2 = DEFAULT_SYSTEM["sheet"].replace(
    "- LINKED MODELS (optional, only present when the user selected linked pages): descriptions and trigger words of linked individual character LoRAs referenced by a pack/multi-character LoRA. Use them for the characters included in this LoRA.\n",
    "",
)
# タグの書き方を {{format}} に移す前の既定
_OLD_JA_V2 = DEFAULT_SYSTEM["ja"].replace("- {{format}}", "- {{format}}" + _TAG_RULES)
_OLD_SYSTEM = {
    "ja": [_OLD_JA_V2, _OLD_JA_V2.replace("a scene description (in any language)", "a Japanese scene description")],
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
    "sheet": [_OLD_SHEET_V1, _OLD_SHEET_V2],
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
    return {"id": "default", "name": tr("server.llm.default"), "model": "", "temperature": 0.2 if func in ("organize", "sheet") else 0.5,
            "think": False,   # キャラシートで考える ON にすると qwen3:8b は考え続けて答えまで届かなかった
            "style": "tags_nat" if func == "convert" else "", "system": DEFAULT_SYSTEM[func]}


def _defaults() -> dict:
    # model / think: どの機能でも使う共通の設定（スタジオの ✦ LLM メニューで選ぶ）。model の "" は先頭のモデル
    return {"funcs": {f: {"active": "default", "presets": [_default_preset(f)]} for f in FUNCS},
            "categories": _default_cats(), "model": "", "think": False}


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
    if "model" in raw:
        d["model"] = str(raw.get("model") or "")
    else:
        # 共通のモデルがまだない（前の版の設定）: 機能ごとに選んでいたモデルを引き継ぐ
        act = [next((x for x in d["funcs"][f]["presets"] if x["id"] == d["funcs"][f]["active"]), {}) for f in ("convert", "ja", "organize")]
        d["model"] = next((str(x["model"]) for x in act if x.get("model")), "")
    d["think"] = bool(raw.get("think", False))
    return d


def _advanced() -> bool:
    return bool(_ctx.get("advanced", lambda: False)())


def _preset_for(cfg: dict, func: str, preset_id: str | None = None, preset: dict | None = None) -> dict:
    """func で使うプリセット。model が "" なら先頭のモデル。
    詳細設定がオフなら、保存したプリセットは使わず既定（温度・システムプロンプト）に共通のモデル・考える設定を載せる。
    システムプロンプトは中の処理が答えの形に頼っているので、普段は既定から変えさせない"""
    if not _advanced():
        p = {**_default_preset(func), "model": cfg["model"]}
        if func != "sheet":   # キャラシートは考える ON だと答えまで届かないことがあるので既定のまま
            p["think"] = cfg["think"]
        return p
    if preset:   # LLM タブの「試す」：保存前の内容
        p = {**_default_preset(func), **preset}
    else:
        fc = cfg["funcs"][func]
        pid = preset_id or fc["active"]
        p = next((x for x in fc["presets"] if x["id"] == pid), fc["presets"][0])
    # モデルを選んでいないプリセットは共通のモデル（キャラシートは先に「整理する」のモデル：タグを分ける点が近い）
    base = _preset_for(cfg, "organize")["model"] if func == "sheet" else cfg["model"]
    return {**p, "model": p.get("model") or base}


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
    """{..}・$辞書・__ワイルドカード__・%シート を ⟦n⟧ に置き換える（LoRA とコメントは呼び出し側で先に外す）"""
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
    # $親/*・%親/* は /* まで、%名前/衣装(パーツ) は括弧まで 1 つにまとめる
    t = pexp.DICT_PICK_RE.sub(rep, t)
    t = pexp.DICT_RE.sub(rep, t)
    if pexp.sheets_on():   # LoRA シートを使っていないときの % はただの文字
        t = pexp.SHEET_PICK_RE.sub(rep, t)
        t = pexp.SHEET_RE.sub(rep, t)
        # 前の書き方の @シート名 も、名前がシートと一致するものだけ書いたまま守る（@絵師名 などはふつうの語）
        names = pexp.sheet_names()

        def rep_legacy(m):
            return rep(m) if m.group(1) in names else m.group(0)
        t = pexp.LEGACY_SHEET_PICK_RE.sub(rep_legacy, t)
        t = pexp.LEGACY_SHEET_RE.sub(rep_legacy, t)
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
    # $親/*・%親/* の後ろにカンマのない語が来ると /* がコメントの始まりになるので、区切りを足す
    t = pexp.DICT_PICK_UNSEP_RE.sub(r"\1, ", t)
    if pexp.sheets_on():
        t = pexp.SHEET_PICK_UNSEP_RE.sub(r"\1, ", t)
        names = pexp.sheet_names()
        t = pexp.LEGACY_SHEET_PICK_UNSEP_RE.sub(lambda m: m.group(1) + ", " if m.group(2) in names else m.group(0), t)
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
    sheets = pexp.sheets_on()   # LoRA シートを使っていないときの % はただの文字
    names = pexp.sheet_names() if sheets else frozenset()

    def flush():
        s = "".join(buf).strip()
        buf.clear()
        if s:
            items.append({"text": s, "kind": "tag"})
    while i < n:
        ch = text[i]
        if ch == "\\" and i + 1 < n:
            buf.append(text[i:i + 2]); i += 2; continue
        if ch == "$" or (ch == "%" and sheets) or (ch == "@" and names):
            # $親/*・%親/*（前の書き方の @シート名/* も）の /* をコメントの始まりと取り違えない
            pm = {"$": pexp.DICT_PICK_RE, "%": pexp.SHEET_PICK_RE, "@": pexp.LEGACY_SHEET_PICK_RE}[ch].match(text, i)
            if pm and ch == "@" and pm.group(1) not in names:
                pm = None
            if pm:
                buf.append(pm.group(0)); i = pm.end(); continue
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


def _drop_comments(s: str) -> str:
    """項目の中のコメントを除く（$親/* の /* はコメントにしない）"""
    return pexp.strip_comments(s).replace(pexp.PICK_SEP, " ")


def _norm(s: str) -> str:
    s = _drop_comments(s).strip().lower().replace("_", " ")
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


async def chat(model: str, system: str, user: str, *, temperature: float, think: bool, fmt: str | None = None,
               num_predict: int | None = None) -> dict:
    url = _ctx["url"]()
    body = {"model": model, "stream": False, "think": bool(think),
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "options": {"temperature": float(temperature),
                        "num_predict": num_predict or (NUM_PREDICT_THINK if think else NUM_PREDICT)}}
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


# ---------- 画面から呼ぶ処理（ルートは routes/llm.py） ----------
def config_view() -> dict:
    """設定画面に出す内容（保存済みの設定・既定・分類の既定・機能名）"""
    return {**load_cfg(), "advanced": _advanced(), "defaults": {f: _default_preset(f) for f in FUNCS},
            "default_categories": _default_cats(), "labels": {k: tr(v) for k, v in FUNC_LABEL.items()}}


def update_config(funcs: dict, categories: list[str]):
    """画面から送られた設定（LLM タブ）を整えて保存する。共通のモデル・考える設定は今のまま"""
    cur = load_cfg()
    d = _defaults()
    d["model"], d["think"] = cur["model"], cur["think"]
    for f in FUNCS:
        fr = funcs.get(f) or {}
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
    cats = [c.strip() for c in categories if c and c.strip()]
    d["categories"] = list(dict.fromkeys(cats)) or _default_cats()
    save_cfg(d)


def update_common(model: str, think: bool):
    """共通のモデル・考える設定を保存する（スタジオの ✦ LLM メニューから）"""
    d = load_cfg()
    d["model"], d["think"] = str(model or "").strip(), bool(think)
    save_cfg(d)


def history() -> list:
    return _load_hist()


def clear_history():
    _ctx["hist_path"].write_text("[]", encoding="utf-8")


async def run_watching(is_disconnected: Callable[[], Awaitable[bool]], **kw) -> dict:
    """run を実行し、画面の「停止」（接続の切断。is_disconnected で調べる）に気づいたら Ollama への依頼も打ち切る"""
    task = asyncio.create_task(run(**kw))
    _inflight.add(task)
    try:
        while True:
            done, _ = await asyncio.wait({task}, timeout=0.5)
            if done:
                break
            if await is_disconnected():
                task.cancel()
                break
        try:
            return task.result()
        except asyncio.CancelledError:
            raise HTTPException(409, tr("server.llm.cancelled")) from None
    finally:
        _inflight.discard(task)


# キャラシートの答えの形（Claude Code / Antigravity CLI に渡す）
_SHEET_SCHEMA = {
    "type": "object",
    "properties": {
        "characters": {"type": "array", "items": {"type": "object", "properties": {
            "name": {"type": "string"},
            "triggers": {"type": "array", "items": {"type": "string"}},
            "features": {"type": "array", "items": {"type": "string"}},
            "outfits": {"type": "array", "items": {"type": "object", "properties": {
                "name": {"type": "string"},
                "triggers": {"type": "array", "items": {"type": "string"}},
                "tags": {"type": "array", "items": {"type": "string"}},
                "choices": {"type": "array", "items": {"type": "object", "properties": {
                    "name": {"type": "string"},
                    "options": {"type": "array", "items": {"type": "object", "properties": {
                        "name": {"type": "string"},
                        "tags": {"type": "array", "items": {"type": "string"}}},
                        "required": ["name", "tags"]}}},
                    "required": ["name", "options"]}},
                "toggles": {"type": "array", "items": {"type": "object", "properties": {
                    "name": {"type": "string"},
                    "tags": {"type": "array", "items": {"type": "string"}},
                    "default": {"type": "boolean"}},
                    "required": ["name", "tags", "default"]}}},
                "required": ["name", "triggers", "tags", "choices", "toggles"]}}},
            "required": ["name", "triggers", "features", "outfits"]}},
        "common_triggers": {"type": "array", "items": {"type": "string"}},
        "strength": {"type": ["number", "null"]},
    },
    "required": ["characters", "common_triggers", "strength"],
}


def _sheet_settings() -> list[tuple[str, str]]:
    """キャラシートの問い合わせ先の候補（種類, モデル）を書いた順に。userdata/sheet_llm.txt（環境変数 PRISMUI_SHEET_LLM があればそちら）の
    行かカンマで区切った claude[:モデル] / agy[:モデル] / ollama[:モデル]。毎回読むので、書き換えれば起動し直さずに切り替わる"""
    val = os.environ.get("PRISMUI_SHEET_LLM", "").strip()
    if not val and _ctx.get("sheet_path"):
        try:
            val = _ctx["sheet_path"].read_text(encoding="utf-8-sig")
        except OSError:
            val = ""
    out = []
    for item in re.split(r"[,\r\n]+", val):
        kind, _, model = item.strip().partition(":")
        x = (kind.strip().lower(), model.strip())
        if x[0] in ("claude", "agy", "ollama") and x not in out:
            out.append(x)
    return out


def _choice_name(kind: str, model: str) -> str:
    return f"{kind}:{model}" if model else kind


def sheet_choices() -> list[str]:
    """使える候補の名前（CLI が見つからないものは除く）。空ならキャラシートは出さない"""
    return [_choice_name(k, m) for k, m in _sheet_settings() if k == "ollama" or shutil.which(k)]


def sheet_enabled() -> bool:
    return bool(sheet_choices())


def _hidden_console() -> dict:
    """Windows で、隠したコンソールを 1 つ持たせて起動する。CREATE_NO_WINDOW だとコンソールがないので、
    CLI がさらに起動するコンソールのプログラムが自分の黒い画面を開いてしまう（隠したコンソールなら子もそれを受け継ぐ）"""
    if os.name != "nt":
        return {}
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0  # SW_HIDE
    return {"startupinfo": si, "creationflags": subprocess.CREATE_NEW_CONSOLE}


def _run_cli(args: list[str], *, input: str | None, cwd: str, label: str) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(args, input=input, capture_output=True, text=True, encoding="utf-8", timeout=600, cwd=cwd,
                              **_hidden_console())
    except (OSError, subprocess.TimeoutExpired) as e:
        raise HTTPException(502, f"{label}: {e}") from e


def _parse_answer(obj, text: str) -> dict:
    if not isinstance(obj, dict):
        try:
            obj = json.loads(_clean_reply(text or ""))
        except ValueError:
            obj = {}
    return obj if isinstance(obj, dict) else {}


async def _sheet_by_cli(kind: str, model: str, system: str, materials: str) -> dict:
    exe = shutil.which(kind)
    if not exe:
        raise HTTPException(400, f"{kind}: not found")
    schema = json.dumps(_SHEET_SCHEMA)
    t0 = time.perf_counter()
    if kind == "claude":
        # 道具・MCP・設定を読み込まない素の問い合わせにする（作業フォルダの CLAUDE.md も読ませない）
        args = [exe, "-p", "--system-prompt", system, "--output-format", "json", "--json-schema", schema,
                "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--setting-sources", ""]
        args += ["--model", model or "opus", "--effort", "high"]   # 速さより正確さ
        r = await asyncio.to_thread(_run_cli, args, input=materials, cwd=tempfile.gettempdir(), label="Claude Code")
        try:
            j = json.loads(r.stdout)
        except ValueError:
            j = {}
        if r.returncode != 0 or j.get("is_error"):
            raise HTTPException(502, f"Claude Code: {(j.get('result') or r.stderr or r.stdout or '').strip()[:300]}")
        answer = _parse_answer(j.get("structured_output"), j.get("result"))
        # modelUsage には裏の小さな用事のモデルも入るので、いちばん多く書いたモデルを出す
        mu = j.get("modelUsage") or {}
        used = max(mu, key=lambda k: (mu[k] or {}).get("outputTokens") or 0) if mu else (model or "opus")
        return {"answer": answer, "model": f"Claude Code ({used})",
                "ms": j.get("duration_ms") or int((time.perf_counter() - t0) * 1000),
                "tokens": (j.get("usage") or {}).get("output_tokens"), "warnings": []}
    # agy は標準入力を読まないため、通常は -p で直渡しし、長文（Windows コマンドライン上限 32,767 文字対策）は
    # 空の一時フォルダに materials.txt を書いて読ませる
    prompt = f"{system}\n\n=== MATERIALS ===\n{materials}"
    args = [exe, "--output-format", "json", "--json-schema", schema, "--disable-slash-commands", "--print-timeout", "10m",
            "--effort", "high"]   # 速さより正確さ
    args += ["--model", model] if model else []
    with tempfile.TemporaryDirectory(prefix="prism-sheet-") as work:
        if len(prompt) > 20000:
            (Path(work) / "materials.txt").write_text(materials, encoding="utf-8")
            prompt = f"{system}\n\nRead the full materials from ./materials.txt in the current working directory, then reply only with the JSON object."
        r = await asyncio.to_thread(_run_cli, args + ["-p", prompt], input=None, cwd=work, label="Antigravity")
    try:
        j = json.loads(r.stdout)
    except ValueError:
        j = {}
    if r.returncode != 0 or j.get("status") not in (None, "SUCCESS"):
        raise HTTPException(502, f"Antigravity: {(j.get('response') or r.stderr or r.stdout or '').strip()[:300]}")
    return {"answer": _parse_answer(j.get("structured_output"), j.get("response")),
            "model": f"Antigravity ({model or 'default'})",
            "ms": int((j.get("duration_seconds") or time.perf_counter() - t0) * 1000),
            "tokens": (j.get("usage") or {}).get("output_tokens"), "warnings": []}


async def sheet(materials: str | Callable[[str], str], use: str | None = None) -> dict:
    """LoRA キャラシート: 材料をまとめて渡し、分け方の JSON を受け取る。
    materials に関数 (kind -> str) を渡すと、問い合わせ先（claude / agy / ollama）ごとに長さを変えられる。
    use: 先に使う候補の名前（sheet_choices の 1 つ）。候補を順に試し、失敗したり答えにキャラがなかったりしたら次へ回す。
    返す形: {answer: dict（読めなければ {}）, model, ms, tokens, warnings}"""
    cands = [(k, m) for k, m in _sheet_settings() if k == "ollama" or shutil.which(k)]
    cands.sort(key=lambda x: _choice_name(*x) != use)   # 選ばれたものを先に（ほかは書いた順のまま）
    if not cands:
        raise HTTPException(404)
    notes: list[str] = []
    res = None
    for i, (kind, model) in enumerate(cands):
        last = i == len(cands) - 1
        mat = materials(kind) if callable(materials) else materials
        try:
            res = await _sheet_one(kind, model, mat)
        except HTTPException as e:
            if last:
                e.detail = "\n".join(notes + [str(e.detail)])
                raise
            notes.append(tr("server.llm.sheetTryNext", name=_choice_name(kind, model), reason=str(e.detail)))
            continue
        if res["answer"].get("characters") or last:
            break
        notes.append(tr("server.llm.sheetTryNext", name=_choice_name(kind, model), reason=tr("server.prompts.sheetLlmNoAnswer")))
    res["warnings"] = notes + res["warnings"]
    return res


async def _sheet_one(kind: str, model: str, materials: str) -> dict:
    preset = _preset_for(load_cfg(), "sheet")
    if kind in ("claude", "agy"):
        return await _sheet_by_cli(kind, model, _render(preset["system"], lang=_lang_name()), materials)
    model = model or preset.get("model") or ""
    if not model:
        ms = await list_models()
        if not ms:
            raise HTTPException(400, tr("server.llm.ollamaHasNoModelsInstalled"))
        model = ms[0]["name"]
    if _ctx.get("before_run"):
        await _ctx["before_run"](model)
    system = _render(preset["system"], lang=_lang_name())
    r = await chat(model, system, materials, fmt="json", temperature=preset.get("temperature", 0.2),
                   think=preset.get("think", False), num_predict=NUM_PREDICT_SHEET)
    warnings = []
    try:
        answer = json.loads(_clean_reply(r["text"]))
        if not isinstance(answer, dict):
            answer = {}
    except ValueError:
        answer = {}
    if r.get("truncated"):
        warnings.append(tr("server.llm.truncated"))
    return {"answer": answer, "model": model, "ms": r["ms"], "tokens": r["tokens"], "warnings": warnings}


async def run(*, func: str, text: str, profile: str | None = None, preset_id: str | None = None,
              preset: dict | None = None, mode: str | None = None) -> dict:
    """func の処理を 1 回実行する。preset: 保存前の内容で試すとき。mode: organize の keep / regroup"""
    if func not in FUNCS or func == "sheet":
        raise HTTPException(400, "unknown func")
    cfg = load_cfg()
    preset = _preset_for(cfg, func, preset_id, preset)
    model = preset.get("model") or ""
    if not model:
        ms = await list_models()
        if not ms:
            raise HTTPException(400, tr("server.llm.ollamaHasNoModelsInstalled"))
        model = ms[0]["name"]
    pdef = _ctx["profile_def"](profile)
    prof_name = pdef["llm_name"]
    text = text or ""
    if not text.strip():
        raise HTTPException(400, tr("server.llm.inputEmpty"))
    common = dict(temperature=preset.get("temperature", 0.5), think=preset.get("think", False))
    res: dict = {"func": func, "model": model, "preset": preset.get("name"), "warnings": []}
    if _ctx.get("before_run"):
        await _ctx["before_run"](model)

    if func == "convert":
        # $親/* の後ろに置かれる印は、LLM に渡す前に区切りへ
        body = pexp.strip_comments(text).replace(pexp.PICK_SEP, ", ")
        loras = LORA_RE.findall(body)
        body = _tidy(LORA_RE.sub("", body))
        masked, toks = mask(body)
        system = _render(preset["system"], profile=prof_name, tags=masked)
        r = await chat(model, system, masked, **common)
        sentence, missing = unmask(_clean_reply(r["text"]), toks)
        sentence = re.sub(r"\s+", " ", sentence).strip()
        res.update(sentence=sentence, keep=loras + missing, ms=r["ms"], tokens=r["tokens"])
        out_preview = sentence
    elif func == "ja":
        style = pdef["prompt_style"]
        system = _render(preset["system"], profile=prof_name, format=FORMAT_RULE[style])
        r = await chat(model, system, text, **common)
        out = _clean_reply(r["text"])
        # 文だけのときは、段落に分かれていてもタグとして扱わない
        tags, nat = ("", out) if style == "nat" else out.partition("\n\n")[::2]
        tags = _tidy(tags.replace("\n", ", "))
        out = "\n\n".join(x for x in (tags, re.sub(r"\s+", " ", nat).strip()) if x)
        res.update(output=out, style=style, ms=r["ms"], tokens=r["tokens"])
        out_preview = out
    else:
        cats = cfg["categories"] if _advanced() else _default_cats()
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
                ask.append(_drop_comments(it["text"]).strip() or it["text"])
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
        mode = "regroup" if mode == "regroup" else "keep"
        out, groups = build_organized(items, cats, mode, labels)
        alt, _ = build_organized(items, cats, "keep" if mode == "regroup" else "regroup", labels)
        res.update(output=out, variants={mode: out, ("keep" if mode == "regroup" else "regroup"): alt},
                   groups=groups, labels=labels, duplicates=dups, ms=r["ms"], tokens=r["tokens"])
        out_preview = out

    if r.get("truncated"):
        res["warnings"].append(tr("server.llm.truncated"))
    _push_hist({"t": int(time.time()), "func": func, "preset": preset.get("name"), "model": model,
                "input": text[:4000], "output": out_preview[:4000], "ms": res.get("ms")})
    return res
