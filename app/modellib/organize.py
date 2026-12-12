r"""ダウンロード先フォルダの推測

- BaseModel: Civitai の表記 → {base, sub}（RULES の base_model_map）。未登録はその文字列をそのまま base に
- Category（LoRAのみ）: タグを小文字の完全一致で RULES の category_map と照合。上から順、1つだけ一致したら確定（2つ以上は曖昧＝候補）
- パターン: LoRA `{base_model}/{sub_type}/{category}`、Checkpoint `{base_model}/{sub_type}`。値が空の階層は省く

プロファイルのフォルダ（Lora\SDXL・Lora\Anima など）が {base_model} の階層にあたるので、
base に合うプロファイルを選び、パターンの {base_model} の階層はその中では省く。
フォルダ名は今あるものの綴りに寄せる（Character → Characters など）。
"""
import re
from core.i18n import tr

RULES = {
    "path_template": {
        "LoRA": "{base_model}/{sub_type}/{category}",
        "Checkpoint": "{base_model}/{sub_type}",
    },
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
_PH = re.compile(r"\{([a-z_]+)\}")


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


def suggest(kind: str, base_model: str | None, tags: list, profiles: dict, subdirs: dict, pid: str | None = None) -> dict:
    """kind: "lora" / "ckpt"。profiles: {pid: label}。subdirs: {pid: [相対フォルダ…]}。pid を渡すとそのプロファイルに入れる前提で
    → {profile, subdir, base, sub, category, candidates{カテゴリ: subdir}, notes, matched}"""
    r = RULES
    base, sub, registered = resolve_base(base_model, r["base_model_map"])
    cands = resolve_category(tags, r["category_map"]) if kind == "lora" else []
    category = cands[0] if len(cands) == 1 else None
    notes = []
    if not base:
        notes.append(tr("server.organize.unknownBaseModel"))
    elif not registered:
        notes.append(tr("server.organize.unlistedBaseModel", base_model=base_model))
    if kind == "lora" and len(cands) > 1:
        notes.append(tr("server.organize.categoryAmbiguousPickCandidates"))
    elif kind == "lora" and not cands:
        notes.append(tr("server.organize.couldNotDetermineCategory"))

    # base に合うプロファイル（SDXL → sdxl、Anima → anima）。合えばその中では {base_model} の階層を省く
    is_base = lambda k: bool(base) and base.lower() in (k.lower(), str(profiles[k]).lower())
    matched = next((k for k in profiles if is_base(k)), None)
    pid = pid if pid in profiles else (matched or next(iter(profiles)))
    if base and not is_base(pid):
        notes.append(tr("server.organize.baseModelNotProfile", base=base, profile=profiles[pid]))
    tpl = r["path_template"]["LoRA" if kind == "lora" else "Checkpoint"]
    skip = {"base_model"} if is_base(pid) else set()
    have = subdirs.get(pid) or []
    values = {"base_model": base, "sub_type": sub, "category": category}
    subdir = "/".join(_existing(expand(tpl, values, skip), have))
    cand_dirs = {c: "/".join(_existing(expand(tpl, {**values, "category": c}, skip), have)) for c in cands}
    return {"profile": pid, "subdir": subdir, "base": base, "sub": sub, "category": category,
            "candidates": cand_dirs, "notes": notes, "matched": matched}
