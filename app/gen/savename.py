"""保存する画像のフォルダ名・ファイル名を、設定の書き方（A1111 / Forge と同じ [seed] などの語）から作る

- フォルダ名は / で区切って入れ子にできる。ファイル名に / は使えない（_ に置き換える）
- [number] は、同じフォルダの中で同じ書き方の名前についている番号の続き
- ファイル名に使えない文字は _ に置き換え、長すぎる部分は切り詰める
"""
import datetime
import re
from pathlib import Path

from prompt import promptexpand

DEFAULT_DIR = "[date]"
DEFAULT_NAME = "[number]-[seed]"

# 画面の「使える語」の並び順もこれ
TOKENS = (
    "number", "seed", "date", "datetime", "time",
    "model_name", "prompt_words", "width", "height",
    "sampler", "steps", "cfg", "profile", "backend",
)
TOKEN_RE = re.compile(r"\[(" + "|".join(TOKENS) + r")\]", re.I)

PROMPT_WORDS = 8          # [prompt_words] に使う語の数
PART_MAX = 80             # フォルダ名・ファイル名の1つあたりの長さの上限（拡張子を除く）
# Windows で使えない文字と、画像の URL で困る # %
BAD_CHARS = re.compile(r'[<>:"/\\|?*#%\x00-\x1f]')
RESERVED = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}
# 出力フォルダの中で PrismUI が使っているフォルダ（ボツ箱・一時保存）と重ならないようにする
RESERVED_TOP = {"_trash", "_temp"}


def _model_name(p: dict) -> str:
    m = (p.get("checkpoint") or p.get("model") or "").replace("\\", "/").split("/")[-1]
    return re.sub(r"\.(safetensors|ckpt|pt|gguf)$", "", m, flags=re.I)


def _prompt_words(text: str) -> str:
    # コメントはプロンプト展開と同じ判定で除く（__chara/*__ の /* をコメントと取り違えない）
    # 前の書き方の @シート名 は %シート名 として除く（名前がどれかのシートと一致するものだけ。@絵師名 などは残す）
    s = promptexpand.legacy_sheet(promptexpand.strip_comments(text or ""))
    s = re.sub(r"<[^>]*>", " ", s)          # <lora:…>
    s = promptexpand.WILD_RE.sub(" ", s)     # __ワイルドカード__ は名前なので除く
    s = promptexpand.DICT_PICK_RE.sub(" ", s)  # $親/* は /* まで除く
    if promptexpand.sheets_on():   # LoRA シートを使っていないときの % はただの文字なので残す
        s = promptexpand.SHEET_PICK_RE.sub(" ", s)  # %親/* は /* まで除く
        s = promptexpand.SHEET_RE.sub(" ", s)  # %シートを除く
    s = s.replace(promptexpand.PICK_SEP, " ")
    s = re.sub(r"\$[\w.\-/]+|__[^_\s][^\s]*?__", " ", s)  # $辞書と、残った __…__ も除く
    s = re.sub(r"[()\[\]{}|$_:\\]", " ", s)  # 重み・ワイルドカード・辞書の記号
    words = [w for w in re.split(r"[\s,]+", s) if w and not re.fullmatch(r"[\d.]+", w)]
    return " ".join(words[:PROMPT_WORDS])


def _num(v) -> str:
    if v is None or v == "":
        return ""
    try:
        f = float(v)
        return str(int(f)) if f.is_integer() else f"{f:g}"
    except (TypeError, ValueError):
        return str(v)


def values(params: dict, *, profile: str = "", backend: str = "", now: datetime.datetime | None = None) -> dict:
    """[number] 以外の語の値"""
    now = now or datetime.datetime.now()
    p = params or {}
    return {
        "seed": _num(p.get("seed")),
        "date": now.strftime("%Y-%m-%d"),
        "datetime": now.strftime("%Y%m%d%H%M%S"),
        "time": now.strftime("%H%M%S"),
        "model_name": _model_name(p),
        "prompt_words": _prompt_words(p.get("positive") or ""),
        "width": _num(p.get("width")),
        "height": _num(p.get("height")),
        "sampler": str(p.get("sampler_name") or p.get("sampler") or ""),
        "steps": _num(p.get("steps")),
        "cfg": _num(p.get("cfg")),
        "profile": profile or "",
        "backend": backend or "",
    }


def _clean(part: str) -> str:
    s = BAD_CHARS.sub("_", part)
    s = re.sub(r"\s+", " ", s)
    s = re.sub(r"([-_])\1+", r"\1", s)       # 空の語の跡（-- や __）をまとめる
    s = s.strip(" .-_")
    if len(s) > PART_MAX:
        s = s[:PART_MAX].rstrip(" .-_")
    if s.lower() in RESERVED:
        s += "_"
    return s


def _fill(pattern: str, vals: dict, number: str) -> str:
    def rep(m):
        k = m.group(1).lower()
        return number if k == "number" else vals.get(k, "")
    return TOKEN_RE.sub(rep, pattern)


def dir_parts(pattern: str, vals: dict) -> list[str]:
    """フォルダ名（入れ子）。空ならフォルダを作らず出力フォルダの直下"""
    raw = _fill((pattern or "").replace("\\", "/"), vals, "")
    parts = [c for c in (_clean(x) for x in raw.split("/")) if c and c not in (".", "..")]
    if parts and parts[0].lower() in RESERVED_TOP:
        parts[0] = parts[0].lstrip("_") or "images"
    return parts


def _number_re(pattern: str, vals: dict) -> re.Pattern | None:
    """この書き方で作った名前から [number] の番号を読むための正規表現。[number] が無ければ None。
    番号以外の語は画像ごとに違う（シードなど）ので、何にでも合うようにする"""
    if not re.search(r"\[number\]", pattern, re.I):
        return None
    out, pos = [], 0
    for m in TOKEN_RE.finditer(pattern):
        out.append(re.escape(_clean_keep(pattern[pos:m.start()])))
        # 番号は5桁（00012）。シードなど長い数字を番号と取り違えないように前後に数字が続かないこと
        out.append(r"(?<!\d)(\d{5})(?!\d)" if m.group(1).lower() == "number" else ".*?")
        pos = m.end()
    out.append(re.escape(_clean_keep(pattern[pos:])))
    try:
        return re.compile("^" + "".join(out) + r"(?:_\d+)?$", re.I)
    except re.error:
        return None


def _clean_keep(s: str) -> str:
    """語の間の文字を、ファイル名にするときと同じように置き換える（端は削らない）"""
    return BAD_CHARS.sub("_", s)


def next_number(folder: Path, pattern: str, vals: dict) -> int:
    rx = _number_re(pattern, vals)
    if rx is None:
        return 0
    best = -1
    try:
        for f in folder.iterdir():
            m = rx.match(f.stem)
            if m:
                best = max(best, int(m.group(1)))
    except OSError:
        pass
    return best + 1


def file_stem(pattern: str, vals: dict, number: int) -> str:
    stem = _clean(_fill((pattern or "").replace("/", "_").replace("\\", "_"), vals, f"{number:05d}"))
    return stem or f"{number:05d}"


def unique(folder: Path, stem: str, ext: str) -> Path:
    """同じ名前があれば _1, _2 … を付ける"""
    dst = folder / f"{stem}{ext}"
    n = 1
    while dst.exists():
        dst = folder / f"{stem}_{n}{ext}"
        n += 1
    return dst


def target(root: Path, dir_pattern: str, name_pattern: str, vals: dict, ext: str = ".png") -> Path:
    """保存先のファイルのパス（フォルダは作る）。同じフォルダへの保存は呼び出し側でロックすること"""
    folder = root.joinpath(*dir_parts(dir_pattern, vals))
    folder.mkdir(parents=True, exist_ok=True)
    num = next_number(folder, name_pattern or DEFAULT_NAME, vals)
    return unique(folder, file_stem(name_pattern or DEFAULT_NAME, vals, num), ext)


def preview(dir_pattern: str, name_pattern: str, vals: dict, number: int = 0, ext: str = ".png") -> str:
    parts = dir_parts(dir_pattern, vals)
    return "/".join([*parts, file_stem(name_pattern or DEFAULT_NAME, vals, number) + ext])
