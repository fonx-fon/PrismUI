r"""ダウンロード先フォルダの推測

- BaseModel: Civitai の表記 → {base, sub}（RULES の base_model_map）。未登録はその文字列をそのまま base に
- Category（LoRAのみ）: タグを小文字の完全一致で RULES の category_map と照合。上から順、1つだけ一致したら確定（2つ以上は曖昧＝候補）
- パターン: 設定の civitai_dl_template（初期値は LoRA `{base_model}/{sub_type}/{category}`、Checkpoint `{base_model}/{sub_type}`）。値が空の階層は省く

プロファイルのフォルダ（Lora\SDXL・Lora\Anima など）が {base_model} の階層にあたるので、
base に合うプロファイルを選び、パターンの {base_model} の階層はその中では省く。
フォルダ名は今あるものの綴りに寄せる（Character → Characters など）。
"""
import re
from core.i18n import tr

from core.settings import DL_TEMPLATE_DEFAULT

PLACEHOLDERS = ("base_model", "sub_type", "category")

RULES = {
    "base_model_map": [
        {"name": "SD 1.5", "base": "SD1.5", "sub": ""},
        {"name": "SD 1.4", "base": "SD1.5", "sub": ""},
        {"name": "SD 2.1", "base": "SD2", "sub": ""},
        {"name": "SDXL 1.0", "base": "SDXL", "sub": ""},
        {"name": "SDXL 0.9", "base": "SDXL", "sub": ""},
        {"name": "SDXL Turbo", "base": "SDXL", "sub": ""},
        {"name": "SDXL Lightning", "base": "SDXL", "sub": ""},
        {"name": "Pony", "base": "SDXL", "sub": "Pony"},
        {"name": "Illustrious", "base": "SDXL", "sub": "Illustrious"},
        {"name": "NoobAI", "base": "SDXL", "sub": "NoobAI"},
        {"name": "Flux.1 D", "base": "Flux.1", "sub": ""},
        {"name": "Flux.1 S", "base": "Flux.1", "sub": ""},
        {"name": "SD 3", "base": "SD3", "sub": ""},
        {"name": "SD 3.5", "base": "SD3", "sub": ""},
        {"name": "Anima", "base": "Anima", "sub": ""},
    ],
    "category_map": [
        {"category": "Character", "tags": ["character", "oc"]},
        {"category": "Style", "tags": ["style", "artstyle", "art style"]},
        {"category": "Concept", "tags": ["concept"]},
        {"category": "Pose", "tags": ["pose", "poses"]},
        {"category": "Clothing", "tags": ["clothing", "outfit"]},
    ],
}

_INVALID = re.compile(r'[\\/:*?"<>|\x00-\x1f]')
_RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}
# {…} はすべて語として拾う（{BaseModel} のような書き間違いも、使えない名前として注意し、その階層を省く）
_PH = re.compile(r"\{([^{}\\/]+)\}")


def sanitize(name: str) -> str:
    s = _INVALID.sub("", name or "").strip(" .")
    if not s:
        return "Unknown"
    return s + "_" if s.upper() in _RESERVED else s


def resolve_base(base_model, base_model_map):
    """→ (base, sub, registered)"""
    if not base_model:
        return None, None, False
    key = base_model.strip().lower()
    for e in base_model_map:
        if str(e.get("name", "")).strip().lower() == key:
            return e.get("base") or None, e.get("sub") or None, True
    return base_model.strip(), None, False


def resolve_category(tags, category_map) -> list[str]:
    """一致したカテゴリを表の順で（0件=不明、2件以上=曖昧）"""
    tagset = {t.strip().lower() for t in tags or [] if isinstance(t, str)}
    return [e["category"] for e in category_map
            if e.get("category") and any(str(t).strip().lower() in tagset for t in e.get("tags") or [])]


def expand(template: str, values: dict, skip: set[str] = frozenset()) -> list[str]:
    """パターンを階層ごとに展開。値が空の項目・skip の項目を含む階層は丸ごと省く"""
    parts = []
    for seg in re.split(r"[\\/]+", template):
        if not seg.strip():
            continue
        names = _PH.findall(seg)
        if any(n in skip for n in names) or any(not values.get(n) for n in names):
            continue
        parts.append(sanitize(_PH.sub(lambda m: values.get(m.group(1)) or "", seg)))
    return parts


def _existing(parts: list[str], subdirs: list[str]) -> list[str]:
    """今あるフォルダの綴りに寄せる（大文字小文字・単数/複数: Character ↔ Characters）"""
    have = {s.lower(): s for s in subdirs}
    out = []
    for p in parts:
        prefix = "/".join(out)
        for cand in (p, p + "s", p[:-1] if p.lower().endswith("s") else None):
            if not cand:
                continue
            key = (f"{prefix}/{cand}" if prefix else cand).lower()
            if key in have:
                p = have[key].split("/")[-1]
                break
        out.append(p)
    return out


def suggest(kind: str, base_model: str | None, tags: list, profiles: dict, subdirs: dict, pid: str | None = None,
            template: str | None = None) -> dict:
    """kind: "lora" / "ckpt"。profiles: {pid: label}。subdirs: {pid: [相対フォルダ…]}。pid を渡すとそのプロファイルに入れる前提で。
    template: フォルダの並び（None は初期値）
    → {profile, subdir, base, sub, category, candidates{カテゴリ: subdir}, notes, matched}"""
    r = RULES
    tpl = DL_TEMPLATE_DEFAULT[kind] if template is None else template
    base, sub, registered = resolve_base(base_model, r["base_model_map"])
    notes = []
    if not base:
        notes.append(tr("server.organize.unknownBaseModel"))
    elif not registered:
        notes.append(tr("server.organize.unlistedBaseModel", base_model=base_model))

    # base に合うプロファイル（SDXL → sdxl、Anima → anima）。合えばその中では {base_model} の階層を省く
    is_base = lambda k: bool(base) and base.lower() in (k.lower(), str(profiles[k]).lower())
    matched = next((k for k in profiles if is_base(k)), None)
    pid = pid if pid in profiles else (matched or next(iter(profiles)))
    skip = {"base_model"} if is_base(pid) else set()
    have = subdirs.get(pid) or []
    values = {"base_model": base, "sub_type": sub, "category": None}

    # カテゴリが保存先に効くとき（{category} の階層が省かれずに残るとき）だけ判定する。効かないなら候補のボタン・注意も出さない
    uses_cat = kind == "lora" and expand(tpl, {**values, "category": "x"}, skip) != expand(tpl, values, skip)
    cands = resolve_category(tags, r["category_map"]) if uses_cat else []
    category = cands[0] if len(cands) == 1 else None
    values["category"] = category
    if uses_cat and len(cands) > 1:
        notes.append(tr("server.organize.categoryAmbiguousPickCandidates"))
    elif uses_cat and not cands:
        notes.append(tr("server.organize.couldNotDetermineCategory"))
    if base and not is_base(pid):
        notes.append(tr("server.organize.baseModelNotProfile", base=base, profile=profiles[pid]))
    subdir = "/".join(_existing(expand(tpl, values, skip), have))
    cand_dirs = {c: "/".join(_existing(expand(tpl, {**values, "category": c}, skip), have)) for c in cands}
    return {"profile": pid, "subdir": subdir, "base": base, "sub": sub, "category": category,
            "candidates": cand_dirs, "notes": notes, "matched": matched}


def unknown_placeholders(template: str, kind: str) -> list[str]:
    """並びに書かれた {…} のうち、使えない名前（{category} は LoRA だけ）"""
    ok = PLACEHOLDERS if kind == "lora" else tuple(n for n in PLACEHOLDERS if n != "category")
    return [n for n in dict.fromkeys(_PH.findall(template or "")) if n not in ok]


# 設定画面の見本に使う例（Civitai の表記・タグ）
_EXAMPLES = {
    "lora": [("Illustrious", ["character"]), ("Pony", ["style"]), ("SDXL 1.0", ["concept"]), ("Anima", ["clothing"])],
    "ckpt": [("Illustrious", []), ("Pony", []), ("SDXL 1.0", []), ("Anima", [])],
}


def preview(kind: str, template: str, profiles: dict) -> dict:
    """並びの見本。今あるフォルダには寄せない（並びそのものを見せる）"""
    out = []
    for bm, tags in _EXAMPLES[kind]:
        r = suggest(kind, bm, tags, profiles, {}, template=template)
        out.append({"base_model": bm, "category": r["category"], "profile": profiles[r["profile"]], "subdir": r["subdir"]})
    return {"examples": out, "unknown": unknown_placeholders(template, kind)}


def layout(entries: list[dict], kind: str, profiles: dict, limit: int = 30) -> dict:
    """台帳から、今どのフォルダに何が入っているか（参考に見せるだけ。案には使わない）
    → {pid: [{folder, count, groups: [{base, sub, category, count}]}]}"""
    r = RULES
    out = {}
    for pid in profiles:
        folders: dict[str, dict] = {}
        for e in entries:
            if e.get("kind") != kind or pid not in (e.get("profiles") or []):
                continue
            info = e.get("info") or {}
            # モデル管理で手で直したベースモデルは、サイドカーより優先する
            manual = e.get("base_source") == "manual" and e.get("base_model")
            base, sub, _ = resolve_base(e["base_model"] if manual else (info.get("base_model") or e.get("base_model")), r["base_model_map"])
            cands = resolve_category(info.get("tags"), r["category_map"]) if kind == "lora" else []
            key = (base or "", sub or "", cands[0] if len(cands) == 1 else "")
            f = folders.setdefault(e.get("folder") or "", {"count": 0, "groups": {}})
            f["count"] += 1
            f["groups"][key] = f["groups"].get(key, 0) + 1
        rows = [{"folder": k, "count": v["count"],
                 "groups": [{"base": b, "sub": s, "category": c, "count": n}
                            for (b, s, c), n in sorted(v["groups"].items(), key=lambda x: -x[1])]}
                for k, v in folders.items()]
        rows.sort(key=lambda x: (-x["count"], x["folder"].lower()))
        out[pid] = rows[:limit]
    return out
