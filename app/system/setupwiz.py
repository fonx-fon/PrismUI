"""かんたん設定（ウィザード）：StabilityMatrix のデータフォルダから設定を推測する

- データフォルダ（settings.json と Models がある所）を見つけ、プロファイルごとのモデルフォルダを推測する
- settings.json の InstalledPackages から ComfyUI / Forge Neo を探し、接続先 URL と起動引数の不足を調べる
- 画面に出す文言は持たない。問題は code で返し、画面側で訳す
"""
import json
import os
import string
from pathlib import Path

from core.settings import MODEL_KINDS, PROFILE_DEFS, profile_dir_keys

DEFAULT_PORT = {"comfy": 8188, "forge": 7860}


def _child_ci(parent: Path, name: str) -> Path | None:
    """parent の下の name フォルダを大文字小文字を区別せずに探す"""
    if not parent.is_dir():
        return None
    p = parent / name
    if p.is_dir():
        return p
    low = name.lower()
    try:
        for c in parent.iterdir():
            if c.is_dir() and c.name.lower() == low:
                return c
    except OSError:
        pass
    return None


def locate_data_dir(raw: str) -> Path | None:
    """入力されたパス（Matrix 本体・Data・Models のどれでもよい）からデータフォルダを返す"""
    s = (raw or "").strip().strip('"')
    if not s:
        return None
    p = Path(os.path.expandvars(s))
    if p.is_file():
        p = p.parent
    if not p.is_dir():
        return None
    for cand in (p, p / "Data", p.parent):
        if (cand / "Models").is_dir() and ((cand / "settings.json").is_file() or (cand / "Packages").is_dir()):
            return cand
    if (p / "Models").is_dir():
        return p
    if p.name.lower() == "models":
        return p.parent
    return None


def candidates() -> list[str]:
    """よくある場所から StabilityMatrix のデータフォルダを探す"""
    seen, out = set(), []

    def add(path: str | Path | None):
        if not path:
            return
        d = locate_data_dir(str(path))
        if d:
            key = str(d).lower()
            if key not in seen:
                seen.add(key)
                out.append(str(d))

    appdata = os.environ.get("APPDATA")
    if appdata:
        g = Path(appdata) / "StabilityMatrix"
        try:
            gj = json.loads((g / "global.json").read_text(encoding="utf-8-sig"))
            add(gj.get("LibraryDir"))
        except Exception:
            pass
        add(g)
    for letter in string.ascii_uppercase:
        root = f"{letter}:\\"
        try:
            if not os.path.isdir(root):
                continue
        except OSError:
            continue
        add(Path(root) / "StabilityMatrix")
    return out


def _first_dir(models: Path, *paths: tuple[str, ...]) -> str:
    """候補（Models からの相対の並び）のうち、最初に見つかったフォルダ"""
    for parts in paths:
        cur: Path | None = models
        for name in parts:
            cur = _child_ci(cur, name) if cur else None
        if cur:
            return str(cur)
    return ""


def suggest_folders(data: Path) -> tuple[dict, list[str]]:
    """プロファイルごとのフォルダを推測する。見つからなかった項目は code で返す"""
    m = data / "Models"
    out, missing = {}, []
    for pid, d in PROFILE_DEFS.items():
        kind, own = MODEL_KINDS[d["model_kind"]], d["folder"]
        found = {
            # その系統だけのフォルダがあればそれ、なければ種類ごとの置き場所
            "checkpoint_dir": _first_dir(m, *((top, own) for top in kind["search_sub"]), *((top,) for top in kind["search"])),
            "lora_dir": _first_dir(m, ("Lora", own), ("Lora",)),
            "vae_dir": _first_dir(m, ("VAE",)),
            "text_encoder_dir": _first_dir(m, ("TextEncoders",), ("text_encoders",)),
        }
        out[pid] = {k: found[k] for k in profile_dir_keys(pid)}
        missing += [f"{pid}.{k}" for k, v in out[pid].items() if not v]
    return out, missing


def _arg_tokens(launch_args: list) -> list[str]:
    """Matrix の LaunchArgs を、実際にコマンドラインに付く形の並びにする"""
    toks: list[str] = []
    for a in launch_args or []:
        if not isinstance(a, dict):
            continue
        name = str(a.get("Name") or "").strip()
        val = a.get("OptionValue")
        typ = str(a.get("Type") or "")
        if not name:
            # 名前のない欄は「追加の引数」。中身をそのまま並べる
            if isinstance(val, str):
                toks += val.split()
            continue
        if typ == "Bool":
            if val is True:
                toks += name.split()
        elif val not in (None, "", False):
            toks += name.split() + str(val).split()
    return toks


def _opt(toks: list[str], name: str) -> str | None:
    """--name value / --name=value の value（無ければ None、値なしの指定は空文字）"""
    for i, t in enumerate(toks):
        if t == name:
            nxt = toks[i + 1] if i + 1 < len(toks) else ""
            return "" if nxt.startswith("--") else nxt
        if t.startswith(name + "="):
            return t.split("=", 1)[1]
    return None


def _kind(pkg_name: str) -> str | None:
    n = (pkg_name or "").lower()
    if n.startswith("comfyui"):
        return "comfy"
    if "forge" in n:
        return "forge"
    return None


def detect_packages(data: Path) -> list[dict]:
    """InstalledPackages から ComfyUI / Forge を拾い、接続先と問題点を返す"""
    try:
        s = json.loads((data / "settings.json").read_text(encoding="utf-8-sig"))
    except Exception:
        return []
    out = []
    for p in s.get("InstalledPackages") or []:
        if not isinstance(p, dict):
            continue
        kind = _kind(p.get("PackageName") or "")
        if not kind:
            continue
        toks = _arg_tokens(p.get("LaunchArgs") or [])
        issues: list[str] = []
        port = _opt(toks, "--port")
        nowebui = "--nowebui" in toks
        if kind == "comfy":
            pm = _opt(toks, "--preview-method")
            if pm is None or pm in ("", "none"):
                issues.append("comfy_no_preview")
        else:
            if (p.get("PackageName") or "").lower() != "forge-neo":
                issues.append("forge_not_neo")
            if "--api" not in toks and not nowebui:
                issues.append("forge_no_api")
        if not port or not port.isdigit():
            port = str(7861 if (kind == "forge" and nowebui) else DEFAULT_PORT[kind])
        if (p.get("PreferredSharedFolderMethod") or "") == "None":
            issues.append("not_shared")
        out.append({
            "kind": kind,
            "name": p.get("DisplayName") or p.get("PackageName") or "",
            "package": p.get("PackageName") or "",
            "path": str(data / (p.get("LibraryPath") or "")),
            "url": f"http://127.0.0.1:{port}",
            "issues": issues,
        })
    return out


WILDCARD_EXTS = (".txt", ".yaml", ".yml")
WILDCARD_COUNT_MAX = 1000   # 数えるのはここまで（巨大なフォルダで待たせない）


def count_wildcards(d: Path) -> int:
    """フォルダの中のワイルドカードのファイル（txt / yaml）の数。下のフォルダも数える"""
    n = 0
    try:
        for _root, _dirs, files in os.walk(d):
            n += sum(1 for f in files if f.lower().endswith(WILDCARD_EXTS))
            if n >= WILDCARD_COUNT_MAX:
                break
    except OSError:
        pass
    return n


def find_wildcard_dirs(data: Path) -> list[dict]:
    """各パッケージにある、すでに使っているワイルドカードのフォルダを探す。
    A1111 / Forge の拡張（sd-dynamic-prompts など）は extensions/*/wildcards、
    ComfyUI の Impact Pack などは custom_nodes/*/wildcards に置く。ファイルが入っているものだけ返す"""
    out = []
    pkgs = _child_ci(data, "Packages")
    if not pkgs:
        return out
    try:
        packages = [p for p in pkgs.iterdir() if p.is_dir()]
    except OSError:
        return out
    for pkg in packages:
        places = [pkg]
        for sub in ("extensions", "custom_nodes"):
            d = _child_ci(pkg, sub)
            if d:
                try:
                    places += [c for c in d.iterdir() if c.is_dir()]
                except OSError:
                    pass
        for place in places:
            w = _child_ci(place, "wildcards")
            if not w:
                continue
            n = count_wildcards(w)
            if n:
                where = pkg.name if place == pkg else f"{pkg.name} / {place.name}"
                out.append({"path": str(w), "count": n, "where": where})
    out.sort(key=lambda x: -x["count"])
    return out


def output_candidates(data: Path) -> list[dict]:
    """画像の保存先の候補（StabilityMatrix の Images）"""
    img = _child_ci(data, "Images")
    return [{"path": str(img / "PrismUI"), "where": "matrix"}] if img else []


def detect(raw: str) -> dict:
    data = locate_data_dir(raw)
    if not data:
        return {"ok": False, "error": "not_found"}
    profiles, missing = suggest_folders(data)
    return {
        "ok": True,
        "data_dir": str(data),
        "has_settings": (data / "settings.json").is_file(),
        "profiles": profiles,
        "missing": missing,
        "packages": detect_packages(data),
        "wildcard_dirs": find_wildcard_dirs(data),
        "output_dirs": output_candidates(data),
    }
