"""サーバーが画面へ返す文言の翻訳（ID キー方式）

- 辞書は画面と同じ static/i18n/<言語>.json を使う（ネストした JSON をドット区切りキーへ展開）
- フォールバック順: 選択言語 → ja → キー名そのまま
- 文の中の値は {name} で書き、tr("server.foo.bar", name=値) のように渡す（f-string で文を組み立てない）
- 言語は画面の設定（userdata/ui_state.json の lang）に従う。1人で使うアプリなので、サーバー全体で1つ
"""
import json
import re
from pathlib import Path

BASE = Path(__file__).parent
_UI_STATE = BASE / "userdata" / "ui_state.json"
_DIR = BASE / "static" / "i18n"
_LANG_RE = re.compile(r"^[a-z]{2}$")
_PH_RE = re.compile(r"\{(\w+)\}")

_lang: str | None = None
_dicts: dict[str, dict[str, str]] = {}


def _flatten(obj: dict, prefix: str = "", out: dict[str, str] | None = None) -> dict[str, str]:
    """ネストした辞書をドット区切りキーのフラットな辞書へ展開する"""
    if out is None:
        out = {}
    for k, v in obj.items():
        full = f"{prefix}.{k}" if prefix else k
        if isinstance(v, dict):
            _flatten(v, full, out)
        elif isinstance(v, str):
            out[full] = v
    return out


def set_lang(v) -> None:
    """画面の状態が保存されたときに呼ぶ（ui_state.json を毎回読み直さないため）"""
    global _lang
    _lang = v if isinstance(v, str) and _LANG_RE.match(v) else "ja"


def lang() -> str:
    if _lang is None:
        try:
            st = json.loads(_UI_STATE.read_text(encoding="utf-8")).get("state") or {}
            set_lang(st.get("lang"))
        except (OSError, ValueError, AttributeError):
            set_lang(None)
    return _lang


def _dict(code: str) -> dict[str, str]:
    if code not in _dicts:
        try:
            d = json.loads((_DIR / f"{code}.json").read_text(encoding="utf-8"))
            _dicts[code] = _flatten(d) if isinstance(d, dict) else {}
        except (OSError, ValueError):
            _dicts[code] = {}
    return _dicts[code]


def variants(key: str) -> set[str]:
    """key の全言語の訳（言語を切り替える前に保存された値を見分けるため）"""
    out: set[str] = set()
    for f in _DIR.glob("*.json"):
        v = _dict(f.stem).get(key)
        if isinstance(v, str):
            out.add(v)
    return out or {key}


def tr(key: str, **params) -> str:
    """ID キーを今の言語に訳し、{name} を params で埋める（無ければ ja → キー名へフォールバック）"""
    code = lang()
    d = _dict(code)
    if key in d:
        s = d[key]
    elif code != "ja" and key in _dict("ja"):
        s = _dict("ja")[key]
    else:
        s = key
    if not params:
        return s
    return _PH_RE.sub(lambda m: str(params[m.group(1)]) if m.group(1) in params else m.group(0), s)
