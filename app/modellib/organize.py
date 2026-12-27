r"""ダウンロード先フォルダの推測

- BaseModel: Civitai の表記 → {base, sub}（base_model_map()）。未登録はその文字列をそのまま base に
- Category（LoRAのみ）: タグを小文字の完全一致で RULES の category_map と照合。上から順、1つだけ一致したら確定（2つ以上は曖昧＝候補）
- パターン: プロファイルごとの dl_template（初期値は SDXL が LoRA `{base_model}/{sub_type}/{category}`・Checkpoint `{base_model}/{sub_type}`、Anima が LoRA `{base_model}/{category}`・モデル本体 `{base_model}`）。値が空の階層は省く

プロファイルのフォルダ（Lora\SDXL・Lora\Anima など）が {base_model} の階層にあたるので、
base に合うプロファイルを選び、パターンの {base_model} の階層はその中では省く。
フォルダ名は今あるものの綴りに寄せる（Character → Characters など）。
"""
import re
from itertools import permutations
from core.i18n import tr

from core.settings import DL_TEMPLATE_DEFAULT, PROFILE_DEFS, base_model_hints, dl_placeholders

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


def base_model_map() -> list[dict]:
    """Civitai の表記 → {base, sub} の表。プロファイルの定義に書いてある系統（Anima など）を、固定の表より先に見る"""
    own = [{"name": n, "base": b["name"], "sub": ""} for b in base_model_hints() for n in b["civitai"]]
    return own + RULES["base_model_map"]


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


def _is_profile_base(base: str | None, pid: str, label: str) -> bool:
    """プロファイル自身がそのベースモデル専用か（例: SDXL プロファイルと SDXL）"""
    own = (PROFILE_DEFS.get(pid) or {}).get("base_model") or {}
    return bool(base) and base.lower() in (pid.lower(), str(label).lower(), str(own.get("name") or "").lower())


def _seg_match(a: str, b: str) -> bool:
    """フォルダ名1段の一致（大文字小文字と単数/複数: Character ↔ Characters）"""
    al, bl = a.lower(), b.lower()
    return al == bl or al + "s" == bl or bl + "s" == al


def suggest(kind: str, base_model: str | None, tags: list, profiles: dict, subdirs: dict, pid: str | None = None,
            template: str | None = None) -> dict:
    """kind: "lora" / "ckpt"。profiles: {pid: label}。subdirs: {pid: [相対フォルダ…]}。pid を渡すとそのプロファイルに入れる前提で。
    template: フォルダの並び（None は初期値）
    → {profile, subdir, base, sub, category, candidates{カテゴリ: subdir}, notes, matched}"""
    r = RULES
    tpl = DL_TEMPLATE_DEFAULT[kind] if template is None else template
    base, sub, registered = resolve_base(base_model, base_model_map())
    notes = []
    if not base:
        notes.append(tr("server.organize.unknownBaseModel"))
    elif not registered:
        notes.append(tr("server.organize.unlistedBaseModel", base_model=base_model))

    # base に合うプロファイル（SDXL → sdxl、Anima → anima）。合えばその中では {base_model} の階層を省く
    is_base = lambda k: _is_profile_base(base, k, profiles[k])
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


def unknown_placeholders(template: str, kind: str, pid: str | None = None) -> list[str]:
    """並びに書かれた {…} のうち、そのプロファイル・種別で使えない名前"""
    ok = dl_placeholders(pid, kind)
    return [n for n in dict.fromkeys(_PH.findall(template or "")) if n not in ok]


# 設定画面の見本に使う共通の代表例（プロファイル別は PROFILE_DEFS の dl_examples）
_EXAMPLES = {
    "lora": [("Illustrious", ["character"]), ("Anima", ["clothing"])],
    "ckpt": [("Illustrious", []), ("SDXL 1.0", [])],
}


def preview(kind: str, template: str, profiles: dict, pid: str | None = None) -> dict:
    """並びの見本。今あるフォルダには寄せない（並びそのものを見せる）"""
    cur_pid = pid if pid in profiles else None
    cases = (PROFILE_DEFS[cur_pid]["dl_examples"] if cur_pid in PROFILE_DEFS else _EXAMPLES)[kind]
    out = []
    for bm, tags in cases:
        r = suggest(kind, bm, tags, profiles, {}, pid=cur_pid, template=template)
        out.append({"base_model": bm, "category": r["category"], "profile": profiles[r["profile"]], "subdir": r["subdir"]})
    return {"examples": out, "unknown": unknown_placeholders(template, kind, pid=cur_pid)}


def _entry_meta(e: dict, kind: str) -> tuple[str | None, str | None, str | None]:
    """台帳エントリから (base, sub, category) を解決する"""
    r = RULES
    info = e.get("info") or {}
    # モデル管理で手で直したベースモデルは、サイドカーより優先する
    manual = e.get("base_source") == "manual" and e.get("base_model")
    base, sub, _ = resolve_base(e["base_model"] if manual else (info.get("base_model") or e.get("base_model")), base_model_map())
    cands = resolve_category(info.get("tags"), r["category_map"]) if kind == "lora" else []
    category = cands[0] if len(cands) == 1 else None
    return base, sub, category


def infer(entries: list[dict], kind: str, profiles: dict, pid: str | None = None) -> dict:
    """台帳の既存フォルダ構成から、最も一致する並びを推測する（pid 指定時はそのプロファイルのみ）。
    → {template: str | None, matched: int, partial: int, total: int}"""
    target = {pid: profiles[pid]} if pid in profiles else profiles
    samples = []
    for cur_pid, label in target.items():
        for e in entries:
            if e.get("kind") != kind or cur_pid not in (e.get("profiles") or []):
                continue
            base, sub, category = _entry_meta(e, kind)
            folder = e.get("folder") or ""
            actual = [s for s in re.split(r"[\\/]+", folder) if s.strip()]
            skip = frozenset({"base_model"}) if _is_profile_base(base, cur_pid, label) else frozenset()
            samples.append(({"base_model": base, "sub_type": sub, "category": category}, skip, actual))

    total = len(samples)
    if not total:
        return {"template": None, "matched": 0, "partial": 0, "total": 0}

    toks = dl_placeholders(pid if pid in profiles else None, kind)
    cands: list[tuple[str, int]] = [("", 0)]
    for n in range(1, len(toks) + 1):
        for perm in permutations(toks, n):
            cands.append(("/".join(f"{{{k}}}" for k in perm), n))

    best = None
    best_key = None
    for idx, (tpl, tok_n) in enumerate(cands):
        exact = 0
        partial = 0
        score = 0.0
        for values, skip, actual in samples:
            pred = expand(tpl, values, skip)
            if len(pred) == len(actual) and all(_seg_match(a, b) for a, b in zip(pred, actual)):
                exact += 1
                # 値が欠けて直下になっただけの消極的一致は、具体的なフォルダ一致より重みを下げる
                score += 0.5 if (not actual and tpl) else 1.0
            elif pred and len(actual) > len(pred) and all(_seg_match(a, b) for a, b in zip(pred, actual)):
                partial += 1
                score += len(pred) / len(actual)
        # 一致スコア最優先 → 完全一致数 → 実際にフォルダに現れた要素だけの短い並び → 候補順
        key = (round(score, 6), exact, -tok_n, -idx)
        if best_key is None or key > best_key:
            best_key = key
            best = (tpl, exact, partial, score)

    if not best or best[3] <= 0:
        return {"template": None, "matched": 0, "partial": 0, "total": total}
    return {"template": best[0], "matched": best[1], "partial": best[2], "total": total}


def layout(entries: list[dict], kind: str, profiles: dict, limit: int = 30, pid: str | None = None) -> dict:
    """台帳から、今どのフォルダに何が入っているか（pid 指定時はそのプロファイルのみ）
    → {pid: [{folder, count, groups: [{base, sub, category, count}]}]}"""
    target = {pid: profiles[pid]} if pid in profiles else profiles
    out = {}
    for cur_pid in target:
        folders: dict[str, dict] = {}
        for e in entries:
            if e.get("kind") != kind or cur_pid not in (e.get("profiles") or []):
                continue
            base, sub, category = _entry_meta(e, kind)
            key = (base or "", sub or "", category or "")
            f = folders.setdefault(e.get("folder") or "", {"count": 0, "groups": {}})
            f["count"] += 1
            f["groups"][key] = f["groups"].get(key, 0) + 1
        rows = [{"folder": k, "count": v["count"],
                 "groups": [{"base": b, "sub": s, "category": c, "count": n}
                            for (b, s, c), n in sorted(v["groups"].items(), key=lambda x: -x[1])]}
                for k, v in folders.items()]
        rows.sort(key=lambda x: (-x["count"], x["folder"].lower()))
        out[cur_pid] = rows[:limit]
    return out
