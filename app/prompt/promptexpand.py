"""プロンプトの展開: 辞書（$名前）・ワイルドカード（__名前__）・候補（{a|b}）・コメント（// と /* */）

書き方（ワイルドカードと候補は A1111 の Dynamic Prompts と同じ）
  // ...              行末まで無効（コメント）
  /* ... */           範囲を無効（複数行も可）
  $name               辞書の中身に置き換える（この画面独自）
  $親/子              辞書の親子（3 段まで）。祖先の中身も入り、祖先は 1 つのプロンプトに 1 回だけ（docs/dict-hierarchy.md）
  $親/*               すぐ下の子のどれか 1 つ（* のあとに空白だけを挟んで , | } : ) ] // /* か行末が来るときだけ。
                      それ以外は今までどおり /* … */ のコメント）
  %name               LoRA シート（%名前 / %名前:0.8/衣装 / %名前/衣装(ボブ, +マスク, -靴下) / %名前/*）。
                      前の書き方の @名前 は、シート名と一致するときだけ %名前 として読む（legacy_sheet）
  __name__            ワイルドカード（txt は1行1候補 / yaml は入れ子のキーを / でつなぐ）
  __chara/*__         フォルダ指定（* ? が使える）
  {a|b|c}             1つ選ぶ
  {2$$a|b|c}          2つ選ぶ（{1-3$$…} で1〜3個、{2$$ and $$a|b|c} で区切りを指定）
  {0.5::a|2::b}       候補ごとの出やすさ
お互いの中に書いてもよい（展開して出てきたものをさらに展開する）。
"""
import fnmatch
import json
import random
import re
from pathlib import Path

from core.util import atomic_write_json
from core.i18n import tr

# 辞書の名前の 1 段ぶんに使える文字。親子は段を / でつなぐ（DICT_NAME）。/ をここに入れないのは、
# $ミク//メモ や $ミク/*メモ*/ のコメントを名前に取り込まないため（画面側 highlight.js の DNAME・DICT_NAME と揃える）
NAME_CH = r"\w\-぀-ヿ㐀-鿿＀-￯"
DICT_NAME = rf"[{NAME_CH}]+(?:/[{NAME_CH}]+)*"
DICT_RE = re.compile(rf"(?<![\$\w])\$({DICT_NAME})")
DICT_MAX_DEPTH = 3
# $親/* （すぐ下の子のどれか 1 つ）。* のあとに空白・タブだけを挟んで、決まった記号・次のコメントの書き始め・
# 行末・終わりが来るときだけこう読む。それ以外の /* はコメントの始まり（画面側 highlight.js の DICT_PICK と揃える）
# PICK_SEP: $親/* の直後のコメントを取り除いたあとに、カンマのない語が続くときに置く印（私用領域の文字）。
# 取り除いたあとも $親/* と読めるようにするため（$ミク/* /* メモ */ 1girl → $ミク/*<印> 1girl）。展開の最後に消す
PICK_SEP = "\ue002"
_PICK_END_CH = rf"[ \t]*(?:[,|}}:)\]]|//|/\*|\r|\n|\Z|{PICK_SEP})"
_PICK_END = rf"(?={_PICK_END_CH})"
DICT_PICK_RE = re.compile(rf"(?<![\$\w])\$({DICT_NAME})/\*{_PICK_END}")
_PICK_END_AT = re.compile(_PICK_END_CH)
# $親/* の形で、後ろに決まった記号などが来ていないもの（LLM の返事に戻したあとで区切りを足すのに使う）
DICT_PICK_UNSEP_RE = re.compile(rf"((?<![\$\w])\$(?:{DICT_NAME})/\*)(?!{_PICK_END_CH})")
# LoRA シート（%名前[:重み[:TE重み]][/衣装][(ボブ, +マスク, -靴下)] / %名前[:重み]/*）。
# 前は @ だったが、Anima の絵師タグ（@絵師名）とぶつかるので % にした（前の @名前 は legacy_sheet で読み替える）
_SHEET_SEG = rf"[{NAME_CH}]+"
_SHEET_W = r"(?::(-?\d+(?:\.\d+)?)(?::(-?\d+(?:\.\d+)?))?)?"
SHEET_RE = re.compile(rf"(?<![%\w])%({_SHEET_SEG}){_SHEET_W}((?:/{_SHEET_SEG})*)(?:\(([^()\r\n]*)\))?")
SHEET_PICK_RE = re.compile(rf"(?<![%\w])%({_SHEET_SEG}){_SHEET_W}((?:/{_SHEET_SEG})*)/\*{_PICK_END}")
SHEET_PICK_UNSEP_RE = re.compile(rf"((?<![%\w])%(?:{_SHEET_SEG}){_SHEET_W}(?:/{_SHEET_SEG})*/\*)(?!{_PICK_END_CH})")
# 前の書き方（@名前）。名前がシートと一致するときだけシートとして扱う（legacy_sheet・LLM の記法の保護）
_LEGACY_SHEET_HEAD = re.compile(rf"(?<![@\w])@({_SHEET_SEG})")
LEGACY_SHEET_RE = re.compile(rf"(?<![@\w])@({_SHEET_SEG}){_SHEET_W}((?:/{_SHEET_SEG})*)(?:\(([^()\r\n]*)\))?")
LEGACY_SHEET_PICK_RE = re.compile(rf"(?<![@\w])@({_SHEET_SEG}){_SHEET_W}((?:/{_SHEET_SEG})*)/\*{_PICK_END}")
LEGACY_SHEET_PICK_UNSEP_RE = re.compile(rf"((?<![@\w])@({_SHEET_SEG}){_SHEET_W}(?:/{_SHEET_SEG})*/\*)(?!{_PICK_END_CH})")
# コメントの直前が $親/* または %親/*（あいだは空白・タブだけ）か
_PICK_TAIL_RE = re.compile(rf"(?:(?<![\$\w])\$(?:{DICT_NAME})|(?<![%\w])%(?:{_SHEET_SEG}){_SHEET_W}(?:/{_SHEET_SEG})*)/\*[ \t]*\Z")
_DICT_PICK_TAIL_RE = re.compile(rf"(?<![\$\w])\$(?:{DICT_NAME})/\*[ \t]*\Z")
_SHEET_LORA_TAG_RE = re.compile(r"<lora:([^:<>]+)(?::\s*([-\d.]+))?(?::\s*([-\d.]+))?\s*>", re.I)
# 親の中身を入れる場所の印（私用領域の文字で囲んだ番号）。展開が全部終わってから、左から 1 回だけ中身に置き換える
_MARK_RE = re.compile("\ue000(\\d+)\ue001")
# ワイルドカード名。/ で始まらず、// と、/* … */ の形（ブロックコメント）を含まない（コメントを名前に取り込まないため）。
# __chara/*__ や __chara*/*__ のような * の使い方はできる。画面側（static/js/prompt/highlight.js の WILD_NAME）と揃える
_WILD_CH = r"[\w\-/\*\?\.぀-ヿ㐀-鿿]"
WILD_RE = re.compile(rf"__((?!/)(?:(?!//|/\*{_WILD_CH}*?\*/){_WILD_CH})+?)__")
BRACE_RE = re.compile(r"\{([^{}]*)\}")
# コメントを探す。__chara/*__・$親/*・%親/* の /* をコメントの始まりと取り違えないよう先に読んで飛ばす
_COMMENT_SCAN = re.compile(
    WILD_RE.pattern + "|" + DICT_PICK_RE.pattern + "|" + SHEET_PICK_RE.pattern + r"|/\*[\s\S]*?(?:\*/|$)|//[^\r\n]*"
)
_COMMENT_SCAN_NO_SHEET = re.compile(WILD_RE.pattern + "|" + DICT_PICK_RE.pattern + r"|/\*[\s\S]*?(?:\*/|$)|//[^\r\n]*")
MAX_ROUNDS = 30

# ---- LoRA シートを使っているか ----
# シートが 1 つもないときの % はただの文字として扱い、%名前 も %親/* も記法として読まない
# （コメントの判定・has_dynamic・保存名・LLM の記法の保護も今までどおりにする）。ファイルは core/settings.py が use_sheet_file で教える
_sheet_file: Path | None = None
_sheet_seen: tuple = (None, frozenset())   # ((更新時刻, 大きさ), 全プロファイルのシート名)


def use_sheet_file(path: Path | None):
    global _sheet_file, _sheet_seen
    _sheet_file, _sheet_seen = path, (None, frozenset())


def sheet_names() -> frozenset:
    """全プロファイルのシート名（ファイルが変わったときだけ読み直す）"""
    global _sheet_seen
    p = _sheet_file
    if not p:
        return frozenset()
    try:
        st = p.stat()
        mt = (st.st_mtime_ns, st.st_size)
    except OSError:
        return frozenset()
    if _sheet_seen[0] != mt:
        _sheet_seen = (mt, frozenset(s["name"] for s in Store(Path(), None, p).load_sheets()))
    return _sheet_seen[1]


def sheets_on() -> bool:
    return bool(sheet_names())


def legacy_sheet_n(text: str, names=None) -> tuple[str, int]:
    """前の書き方の @名前 を %名前 に読み替える → (読み替えたテキスト, 読み替えた数)。
    names（シート名の集合）にある名前だけ。省くと全プロファイルのシート名。それ以外の @（Anima の絵師タグなど）はそのまま。
    1 文字を 1 文字に置き換えるので、文字の位置は変わらない"""
    if not text or "@" not in text:
        return text, 0
    names = sheet_names() if names is None else names
    if not names:
        return text, 0
    n = 0

    def rep(m):
        nonlocal n
        if m.group(1) in names:
            n += 1
            return "%" + m.group(1)
        return m.group(0)
    return _LEGACY_SHEET_HEAD.sub(rep, text), n


def legacy_sheet(text: str, names=None) -> str:
    """legacy_sheet_n のテキストだけ。展開では、そのプロファイルのシート名を names に渡す
    （別プロファイルにだけある名前の @ は、そのプロファイルの絵師タグなどかもしれないので触らない）"""
    return legacy_sheet_n(text, names)[0]


def _pick_tail_re() -> re.Pattern:
    return _PICK_TAIL_RE if sheets_on() else _DICT_PICK_TAIL_RE


def _comments(text: str, names=None) -> list[re.Match]:
    # ワイルドカード（__…__）と $親/*・%親/* は飛ばし、/ で始まるもの（コメント）だけを返す
    # （前の書き方の @親/* も、読み替えたテキストで探す。文字の位置は変わらないので、位置は元のテキストにそのまま使える）
    scan = _COMMENT_SCAN if sheets_on() else _COMMENT_SCAN_NO_SHEET
    return [m for m in scan.finditer(legacy_sheet(text or "", names)) if m.group(0).startswith("/")]


def has_comments(text: str) -> bool:
    return bool(_comments(text))


def strip_comments(text: str, names=None) -> str:
    """// 行コメント と /* ... */ 範囲コメントを取り除く。本文の @ は書き換えない
    （前の書き方の @シート名/* の /* をコメントと取り違えないことだけ。names は legacy_sheet と同じ）"""
    if not text:
        return ""
    comments = _comments(text, names)
    if not comments:
        return text
    out: list[str] = []
    pos = 0
    n = len(text)
    for m in comments:
        s, e = m.start(), m.end()
        out.append(text[pos:s])
        # 行頭から空白だけでこのコメントが始まる場合:
        # 直後も空白だけで改行・末尾なら行ごと落とし、後続テキストがあれば間の空白も詰める
        line_start = text.rfind("\n", 0, s) + 1
        if text[line_start:s].strip(" \t") == "":
            j = e
            while j < n and text[j] in " \t":
                j += 1
            cut = s - line_start
            if cut > 0 and out and len(out[-1]) >= cut:
                out[-1] = out[-1][:-cut]
            if j < n and text[j] in "\r\n":
                j += 2 if (text[j] == "\r" and j + 1 < n and text[j + 1] == "\n") else 1
            pos = j
            continue
        # $親/* のすぐ後ろのコメントを取り除いて、あとにカンマのない語が続くなら印を置く
        # （置かないと $親/* と読めなくなり、/* から後ろがコメントになる）
        # （前の書き方の @シート名/* も。本文は書き換えないので、ここだけ読み替えて見る）
        if not _PICK_END_AT.match(text, e) and _pick_tail_re().search(legacy_sheet("".join(out)[-512:], names)):
            out.append(PICK_SEP)
        pos = e
    out.append(text[pos:])
    res = "".join(out)
    return re.sub(r"[ \t]+(\r?\n)", r"\1", res)


class Store:
    """辞書（JSON 1ファイル）・ワイルドカード（フォルダ）・キャラシート（JSON 1ファイル）"""

    def __init__(self, dict_path: Path, wildcard_dir: Path | None, sheet_path: Path | None = None, profile: str | None = None):
        self.dict_path = dict_path
        self.wildcard_dir = wildcard_dir
        self.sheet_path = sheet_path
        self.profile = profile
        self._wc_cache = None

    # ---- 辞書 ----
    def load_dict(self) -> list[dict]:
        if not self.dict_path.exists():
            return []
        try:
            data = json.loads(self.dict_path.read_text(encoding="utf-8"))
        except Exception:
            return []
        return data.get("entries", []) if isinstance(data, dict) else data

    def save_dict(self, entries: list[dict]):
        entries = sorted(entries, key=lambda e: (e.get("category") or "~", e["name"].lower()))
        atomic_write_json(self.dict_path, {"entries": entries})

    def dict_map(self):
        return {e["name"]: e for e in self.load_dict()}

    # ---- LoRA シート（%名前。プロファイルごとに管理。profile なしの旧データは sdxl 扱い） ----
    def load_sheets(self, profile: str | None = None) -> list[dict]:
        if not self.sheet_path or not self.sheet_path.exists():
            return []
        try:
            data = json.loads(self.sheet_path.read_text(encoding="utf-8"))
        except Exception:
            return []
        sheets = data.get("sheets", []) if isinstance(data, dict) else data
        out = []
        for s in sheets:
            if not isinstance(s, dict) or not s.get("name"):
                continue
            prof = str(s.get("profile") or "sdxl")
            if profile is not None and prof != profile:
                continue
            out.append({**s, "profile": prof} if "profile" not in s else s)
        return out

    def save_sheets(self, sheets: list[dict]):
        if not self.sheet_path:
            return
        sheets = sorted(sheets, key=lambda s: (str(s.get("profile") or "sdxl"), str(s.get("name") or "").lower()))
        atomic_write_json(self.sheet_path, {"sheets": sheets})

    def sheet_map(self) -> dict[str, dict]:
        # 展開用マップはプロファイル単位で分離する（未指定時は既定の sdxl）
        return {s["name"]: s for s in self.load_sheets(self.profile or "sdxl")}

    # ---- ワイルドカード ----
    def invalidate(self):
        self._wc_cache = None

    def wildcards(self) -> dict[str, dict]:
        """{name: {"lines": [...], "file": 相対パス, "editable": bool}}"""
        if self._wc_cache is not None:
            return self._wc_cache
        out = {}
        root = self.wildcard_dir
        if root and root.is_dir():
            for p in sorted(root.rglob("*")):
                if not p.is_file():
                    continue
                rel = p.relative_to(root)
                suf = p.suffix.lower()
                if suf == ".txt":
                    name = rel.with_suffix("").as_posix()
                    out[name] = {"lines": _txt_lines(p), "file": rel.as_posix(), "editable": True}
                elif suf in (".yaml", ".yml"):
                    try:
                        import yaml
                        data = yaml.safe_load(p.read_text(encoding="utf-8"))
                    except Exception:
                        continue
                    base = rel.parent.as_posix()
                    for name, lines in _yaml_walk(data, []):
                        full = "/".join([x for x in (base if base != "." else "", name) if x])
                        out[full] = {"lines": lines, "file": rel.as_posix(), "editable": False}
        self._wc_cache = out
        return out

    def wildcard_path(self, name: str) -> Path:
        if not self.wildcard_dir:
            raise ValueError(tr("server.expand.wildcardFolderNotSet"))
        if not re.fullmatch(r"[\w\-/\.぀-ヿ㐀-鿿]+", name) or ".." in name or name.startswith("/"):
            raise ValueError(tr("server.expand.wildcardNameHasCharactersCan"))
        path = self.wildcard_dir / (name + ".txt")
        # 念のため、ワイルドカードのフォルダの外を指していないか確かめる
        if not path.resolve().is_relative_to(self.wildcard_dir.resolve()):
            raise ValueError(tr("server.expand.wildcardNameHasCharactersCan"))
        return path


    def wildcard_raw(self, name: str) -> str | None:
        try:
            p = self.wildcard_path(name)
        except ValueError:
            return None
        if not p.is_file():
            return None
        try:
            return p.read_text(encoding="utf-8-sig")
        except UnicodeDecodeError:
            return p.read_text(encoding="cp932", errors="replace")


def _txt_lines(p: Path):
    try:
        text = p.read_text(encoding="utf-8-sig")
    except UnicodeDecodeError:
        text = p.read_text(encoding="cp932", errors="replace")
    text = strip_comments(text)
    return [ln.strip() for ln in text.splitlines() if ln.strip() and not ln.strip().startswith("#")]


def _yaml_walk(node, path):
    if isinstance(node, dict):
        for k, v in node.items():
            yield from _yaml_walk(v, path + [str(k)])
    elif isinstance(node, list):
        if all(not isinstance(x, (dict, list)) for x in node):
            yield "/".join(path), [str(x) for x in node if str(x).strip()]
        else:
            for x in node:
                yield from _yaml_walk(x, path)


# ---------- 展開 ----------
def dict_ancestors(name: str) -> list[str]:
    """$a/b/c の祖先（["a", "a/b"]）"""
    parts = name.split("/")
    return ["/".join(parts[:i]) for i in range(1, len(parts))]


def dict_parents(names) -> set[str]:
    """子を持つ辞書の名前（どれかの名前の祖先になっているもの）"""
    return {a for n in names for a in dict_ancestors(n)}


def dict_children(names, parent: str) -> list[str]:
    """parent のすぐ下の子（孫は入れない）。名前の順"""
    pre = parent + "/"
    return sorted(n for n in names if n.startswith(pre) and "/" not in n[len(pre):])


def _fmt_sheet_w(w: float) -> str:
    return f"{float(w):g}"


def sheet_lora_parts(sheet: dict) -> tuple[str, float, float | None, str]:
    """キャラシートの LoRA 特別枠（stem, 既定重み, TE 重み, 共通タグ）を返す。
    旧形式（lora 文字列に <lora:...:w>, 共通タグ が混ざっていたもの）も後方互換で解釈する"""
    stem = str(sheet.get("lora_stem") or "").strip()
    raw_lora = str(sheet.get("lora") or "").strip()
    w = sheet.get("weight")
    wc = sheet.get("clip_weight")
    common = sheet.get("common")
    if w is not None:
        try:
            wf = float(w)
        except (TypeError, ValueError):
            wf = 1.0
        wcf = None
        if wc is not None and wc != "":
            try:
                wcf = float(wc)
            except (TypeError, ValueError):
                wcf = None
        return stem, wf, wcf, str(common or "").strip()
    # 旧形式: lora 文字列から最初の <lora:stem:w[:wc]> だけを分離し、2 つ目以降の LoRA や残りは共通タグに残す
    m = _SHEET_LORA_TAG_RE.search(raw_lora)
    wf, wcf = 1.0, None
    if m:
        stem = m.group(1).strip() or stem
        try:
            wf = float(m.group(2)) if m.group(2) else 1.0
        except ValueError:
            wf = 1.0
        if m.group(3):
            try:
                wcf = float(m.group(3))
            except ValueError:
                wcf = None
        rest = _SHEET_LORA_TAG_RE.sub("", raw_lora, count=1)
    else:
        # 旧形式で <lora:...> が書かれていないシートは LoRA タグを勝手に足さない
        stem = ""
        rest = raw_lora
    rest = re.sub(r"\s*,\s*(,\s*)+", ", ", rest).strip(" ,")
    return stem, wf, wcf, str(common if common is not None else rest).strip()


def format_sheet_lora(sheet: dict, w_override: float | None = None, wc_override: float | None = None) -> str:
    """シートの LoRA タグ＋共通タグを組み立てる（w_override / wc_override があれば既定の重みを上書き。TE 未指定時は既定の clip_weight を引き継ぐ）"""
    stem, def_w, def_wc, common = sheet_lora_parts(sheet)
    parts: list[str] = []
    if stem:
        w = def_w if w_override is None else w_override
        wc = def_wc if wc_override is None else wc_override
        if wc is not None and abs(wc - w) > 1e-6:
            parts.append(f"<lora:{stem}:{_fmt_sheet_w(w)}:{_fmt_sheet_w(wc)}>")
        else:
            parts.append(f"<lora:{stem}:{_fmt_sheet_w(w)}>")
    if common:
        parts.append(common)
    return ", ".join(parts)


def sheet_pick_targets(smap: dict[str, dict], path: str) -> list[str]:
    """%親/* で選べるすぐ下の候補（1人シートは衣装、複数キャラはキャラ→衣装）"""
    parts = path.split("/")
    s = smap.get(parts[0])
    if not s:
        return []
    chars = s.get("chars") or []
    if len(parts) == 1:
        if len(chars) == 1:
            return [f"{parts[0]}/{o['name']}" for o in chars[0].get("outfits") or [] if o.get("name")]
        return [f"{parts[0]}/{c['name']}" for c in chars if c.get("name")]
    if len(parts) == 2 and len(chars) > 1:
        ch = next((c for c in chars if c.get("name") == parts[1]), None)
        if ch:
            return [f"{parts[0]}/{parts[1]}/{o['name']}" for o in ch.get("outfits") or [] if o.get("name")]
    return []


def resolve_sheet(smap: dict[str, dict], path: str) -> tuple[dict | None, dict | None, dict | None]:
    """%パスの解決 → (sheet, char, outfit)。見つからなければ (None, None, None)"""
    parts = path.split("/")
    s = smap.get(parts[0])
    if not s:
        return None, None, None
    chars = s.get("chars") or []
    if len(parts) == 1:
        return (s, chars[0] if len(chars) == 1 else None, None)
    if len(parts) == 2:
        if len(chars) == 1:
            out = next((o for o in chars[0].get("outfits") or [] if o.get("name") == parts[1]), None)
            return (s, chars[0], out) if out else (None, None, None)
        ch = next((c for c in chars if c.get("name") == parts[1]), None)
        return (s, ch, None) if ch else (None, None, None)
    if len(parts) == 3 and len(chars) > 1:
        ch = next((c for c in chars if c.get("name") == parts[1]), None)
        if not ch:
            return None, None, None
        out = next((o for o in ch.get("outfits") or [] if o.get("name") == parts[2]), None)
        return (s, ch, out) if out else (None, None, None)
    return None, None, None


def _pick(rng, items: list, labels: list[str] | None = None):
    """「1 つ選ぶ」ところ。全パターン生成の係（PatternPicker）なら順に選び、ふだんはランダムに選ぶ"""
    pick = getattr(rng, "pick", None)
    if pick is not None:
        return pick(items, labels)
    return rng.choice(items)


def _sheet_choices(obj: dict | None) -> list[dict]:
    if not isinstance(obj, dict):
        return []
    return [c for c in (obj.get("choices") or []) if isinstance(c, dict) and (c.get("options") or [])]


def _sheet_toggles(obj: dict | None) -> list[dict]:
    if not isinstance(obj, dict):
        return []
    return [t for t in (obj.get("toggles") or []) if isinstance(t, dict) and t.get("name")]


def _has_sheet_parts(obj: dict | None) -> bool:
    return bool(_sheet_choices(obj) or _sheet_toggles(obj))


def _parse_sheet_opts(layers: list[tuple[str, dict]], raw_opts: str | None, path: str, warn) -> dict[str, list[tuple]]:
    """括弧内の差分指定（切替・ON/OFF）を近い階層（パターン → グループ → シート親）から順に割り振る"""
    overrides: dict[str, list[tuple]] = {kind: [] for kind, _ in layers}
    if not raw_opts or not raw_opts.strip():
        return overrides
    layer_parts = [(kind, _sheet_choices(obj), _sheet_toggles(obj)) for kind, obj in layers]
    has_any_choice = any(chs for _, chs, _ in layer_parts)
    has_outfit = any(kind == "outfit" for kind, _ in layers)
    for raw in raw_opts.split(","):
        tok = raw.strip()
        if not tok:
            continue
        if tok == "*":
            if has_any_choice or has_outfit:
                for kind, chs, _ in layer_parts:
                    for i in range(len(chs)):
                        overrides[kind].append(("choice", i, "*"))
            else:
                warn(tr("server.expand.unknownSheetOption", name=path, opt=tok))
            continue
        if tok[0] in "+-?":
            op, nm = tok[0], tok[1:].strip()
            hit = False
            for kind, _, tgs in layer_parts:
                ti = next((i for i, t in enumerate(tgs) if t.get("name") == nm), None)
                if ti is not None:
                    overrides[kind].append(("toggle", ti, op))
                    hit = True
                    break
            if not hit:
                warn(tr("server.expand.unknownSheetOption", name=path, opt=tok))
            continue
        if ":" in tok:
            gn, _, on = tok.partition(":")
            gn, on = gn.strip(), on.strip()
            hit = False
            for kind, chs, _ in layer_parts:
                ci = next((i for i, ch in enumerate(chs) if ch.get("name") == gn), None)
                if ci is None:
                    continue
                opts = chs[ci]["options"]
                if on == "*":
                    overrides[kind].append(("choice", ci, "*"))
                    hit = True
                else:
                    oi = next((j for j, o in enumerate(opts) if o.get("name") == on), None)
                    if oi is not None:
                        overrides[kind].append(("choice", ci, oi))
                        hit = True
                break
            if not hit:
                warn(tr("server.expand.unknownSheetOption", name=path, opt=tok))
            continue
        # 記号なし: まず択一の選択肢名、次に ON/OFF トグル名（+ の省略）を近い階層から探す
        hit = False
        for kind, chs, _ in layer_parts:
            for i, ch in enumerate(chs):
                oi = next((j for j, o in enumerate(ch["options"]) if o.get("name") == tok), None)
                if oi is not None:
                    overrides[kind].append(("choice", i, oi))
                    hit = True
                    break
            if hit:
                break
        if hit:
            continue
        for kind, _, tgs in layer_parts:
            ti = next((i for i, t in enumerate(tgs) if t.get("name") == tok), None)
            if ti is not None:
                overrides[kind].append(("toggle", ti, "+"))
                hit = True
                break
        if not hit:
            warn(tr("server.expand.unknownSheetOption", name=path, opt=tok))
    return overrides


def _render_sheet_parts(obj: dict | None, overrides: list[tuple] | None, rng: random.Random, names=None) -> list[str]:
    """1 階層分の差分パーツ（切替・ON/OFF）をオーバーライド込みで展開する"""
    choices = _sheet_choices(obj)
    toggles = _sheet_toggles(obj)
    if not choices and not toggles:
        return []
    # 同一パーツへの重複指定は最後の指定だけを有効にしてから適用する（* を複数回 _pick しないため）
    last_choice: dict[int, int | str] = {}
    last_toggle: dict[int, str] = {}
    for kind, idx, val in overrides or []:
        if kind == "choice" and 0 <= idx < len(choices):
            last_choice[idx] = val
        elif kind == "toggle" and 0 <= idx < len(toggles):
            last_toggle[idx] = val
    chosen = {i: 0 for i in range(len(choices))}
    for idx, val in last_choice.items():
        opts = choices[idx]["options"]
        if val == "*":
            chosen[idx] = _pick(rng, list(range(len(opts))), [str(o.get("name") or "") for o in opts])
        elif isinstance(val, int) and 0 <= val < len(opts):
            chosen[idx] = val
    tog_on = {i: bool(t.get("default")) for i, t in enumerate(toggles)}
    for idx, val in last_toggle.items():
        if val == "+":
            tog_on[idx] = True
        elif val == "-":
            tog_on[idx] = False
        elif val == "?":
            tog_on[idx] = rng.choice([True, False])
    pieces: list[str] = []
    for i, ch in enumerate(choices):
        c = strip_comments(legacy_sheet(ch["options"][chosen[i]].get("content") or "", names), names).strip()
        if c:
            pieces.append(c)
    for i, t in enumerate(toggles):
        raw_c = t.get("content") if tog_on[i] else t.get("off_content")
        c = strip_comments(legacy_sheet(raw_c or "", names), names).strip()
        if c:
            pieces.append(c)
    return pieces


def _expand_sheet_outfit(outfit: dict, overrides: list[tuple] | None, rng: random.Random, names=None) -> list[str]:
    """衣装の基本タグと、括弧内の差分（択一・ON/OFF）を展開する"""
    pieces: list[str] = []
    base = strip_comments(legacy_sheet(outfit.get("content") or "", names), names).strip()
    if base:
        pieces.append(base)
    pieces.extend(_render_sheet_parts(outfit, overrides, rng, names))
    return pieces


def _split_top(body: str) -> list[str]:
    """| で分ける（{ } の中の | では分けない。ふだんは一番内側の {…} から選ぶので中に { } はない）"""
    out, depth, start = [], 0, 0
    for i, ch in enumerate(body):
        if ch == "{":
            depth += 1
        elif ch == "}" and depth:
            depth -= 1
        elif ch == "|" and depth == 0:
            out.append(body[start:i])
            start = i + 1
    out.append(body[start:])
    return out


def _brace_spans(text: str) -> list[tuple[int, int]]:
    """対になった {…} のうち、ほかの {…} の中にない一番外側のもの（始まり, 終わりの次）"""
    pairs, stack = [], []
    for i, ch in enumerate(text):
        if ch == "{":
            stack.append(i)
        elif ch == "}" and stack:
            pairs.append((stack.pop(), i + 1))
    pairs.sort()
    top, end = [], -1
    for a, b in pairs:
        if a >= end:
            top.append((a, b))
            end = b
    return top


def _static_label(s: str) -> str:
    """全パターンのラベル用: 選ぶ書き方（{…}・__名前__・$親/*・%…/*）を除いた、そのまま入る文字だけ
    （中で選ぶものは、選んだところで別にラベルになる）"""
    s = strip_comments(s or "")
    for _ in range(MAX_ROUNDS):
        t = BRACE_RE.sub("", s)
        if t == s:
            break
        s = t
    s = SHEET_PICK_RE.sub("", DICT_PICK_RE.sub("", WILD_RE.sub("", s))).replace(PICK_SEP, "")
    s = _MARK_RE.sub("", s)   # 親の印（念のため。{…} の中の親を持つ辞書は {…} を選んでから展開する）
    s = re.sub(r"\s*,\s*(,\s*)+", ", ", s)
    s = re.sub(r"^[\s,]+|[\s,]+$", "", s)
    return " ".join(s.split())


def _pick_variant(body: str, rng: random.Random) -> str:
    count = (1, 1)
    sep = ", "
    m = re.match(r"^\s*(\d+)(?:-(\d+))?\$\$(?:(.*?)\$\$)?", body, re.S)
    if m:
        lo = int(m.group(1))
        hi = int(m.group(2)) if m.group(2) else lo
        count = (min(lo, hi), max(lo, hi))
        if m.group(3) is not None:
            sep = m.group(3)
        body = body[m.end():]
    opts = []
    for o in _split_top(body):
        wm = re.match(r"^\s*([\d.]+)::(.*)$", o, re.S)
        w, t = (float(wm.group(1)), wm.group(2)) if wm else (1.0, o)
        opts.append((max(w, 0.0), t.strip()))
    if not opts:
        return ""
    if count == (1, 1) and hasattr(rng, "pick"):
        # 全パターン生成: 1 つ選ぶ {a|b} は、出る見込みのある候補（重みが 0 より大きい）を順に選ぶ
        live = [t for w, t in opts if w > 0] or [t for _, t in opts]
        return _pick(rng, live)   # ラベルは PatternPicker.pick が _static_label で作る
    k = min(rng.randint(*count), len(opts))
    chosen, pool = [], list(opts)
    for _ in range(k):
        total = sum(w for w, _ in pool)
        idx = len(pool) - 1
        if total <= 0:
            idx = rng.randrange(len(pool))
        else:
            r, acc = rng.uniform(0, total), 0.0
            # 重み 0 の候補は選ばない（r が 0 ちょうどのときも）。小数の誤差で抜けたら最後の重みのある候補
            idx = max(i for i, (w, _) in enumerate(pool) if w > 0)
            for i, (w, _) in enumerate(pool):
                if w <= 0:
                    continue
                acc += w
                if r <= acc:
                    idx = i
                    break
        chosen.append(pool.pop(idx)[1])
    return sep.join(c for c in chosen if c)


def expand(text: str, store: Store, rng: random.Random | None = None):
    """展開したテキストと警告の一覧を返す

    辞書の親子: $a/b は祖先 $a の中身と $a/b の中身に展開する。子を持つ辞書（親）の中身は、
    1 つのプロンプトの中で、展開し終わった結果の並びで最初に出てきたところに 1 回だけ入れる。
    {a|b} で選ばれなかった側の子が親を使ってしまわないよう、親はその場では入れずに印を置き、
    {a|b}・ワイルドカード・ほかの辞書の展開が全部終わってから、印を左から見て置き換える。
    """
    rng = rng or random.Random()
    # 全パターン生成では {…} を外側から選び、{…} の中の「1 つ選ぶ」ものは、その {…} を選んだあとに展開する
    # （選ばれなかった側の中まで総当たりにしない・ラベルを選んだものだけにするため。ふだんは今までどおり内側から）
    enum = hasattr(rng, "pick")
    spans: list[tuple[int, int]] = []

    def in_brace(m) -> bool:
        return enum and any(a < m.start() < b for a, b in spans)

    dmap = store.dict_map()
    smap = store.sheet_map()
    # 前の書き方の @シート名 は、このプロファイルのシート名と一致するものだけ %シート名 にする。
    # 入力・辞書の中身・ワイルドカードの行・シートの中身が入るところで読み替える
    snames = frozenset(smap)

    def lg(s: str) -> str:
        return legacy_sheet(s, snames)
    parents = dict_parents(dmap)
    marks: list[tuple[str, str, list | None]] = []   # 印の番号 → (種類, 名前, 差分指定)
    placed: set[tuple[str, str]] = set()  # もう中身を入れた親
    sheet_weights: dict[str, tuple[float | None, float | None]] = {}  # シート名 → 最初に指定された重み上書き
    wc = None
    warnings: list[str] = []

    def warn(w):
        if w not in warnings:
            warnings.append(w)

    def mark(kind: str, name: str, overrides: list | None = None):
        marks.append((kind, name, overrides))
        return f"\ue000{len(marks) - 1}\ue001"

    def seal(s):
        # 入れるもの（辞書の中身・ワイルドカードの行・{a|b} で選んだもの）が $親/* や %親/* で終わるなら印を添える
        # （後ろにカンマのない語が続いても /* までと読めるように。印は展開の最後に消す）
        return s + PICK_SEP if _pick_tail_re().search(s) else s

    def body_text(s: str) -> str:
        return seal(strip_comments(lg(s or ""), snames).strip())

    def body(e):
        # 辞書の中身はコメントを除いてから入れる（末尾の // が、後ろに続く子や語を巻き込まないように）
        return body_text(e.get("content", ""))

    def place_marks(text):
        """親の印を左から 1 つずつ中身に置き換える。中身にまだ展開が要る親を入れたら、そこで止める
        （その中身から出てくる親が、右にある印より先に入るように。残りの印は次の周で置き換える）"""
        # 同じ親の印が複数残っている場合（例: %エマ/A, %エマ/B(-アクセ)）、残っている印の差分指定を左から順に合成する
        # （{...} で選ばれなかった枝の印はテキストに残っていないため影響しない）
        remaining_ov: dict[tuple[str, str], list] = {}
        for m in _MARK_RE.finditer(text):
            k_kind, k_name, ov = marks[int(m.group(1))]
            if ov:
                remaining_ov.setdefault((k_kind, k_name), []).extend(ov)
        out, pos = [], 0
        for m in _MARK_RE.finditer(text):
            out.append(text[pos:m.start()])
            pos = m.end()
            kind, name, _ = marks[int(m.group(1))]
            key = (kind, name)
            if key in placed:
                continue
            placed.add(key)
            if kind == "dict":
                e = dmap.get(name)
                if e is None:
                    warn(tr("server.expand.notDictionary", name=name))
                    continue
                content = body(e)
            elif kind == "sheet":
                s = smap.get(name)
                if s:
                    w_ov, wc_ov = sheet_weights.get(name, (None, None))
                    base_s = format_sheet_lora(s, w_ov, wc_ov)
                    parts = ([base_s] if base_s else []) + _render_sheet_parts(s, remaining_ov.get(key), rng, snames)
                    content = ", ".join(x for x in (body_text(p) for p in parts) if x)
                else:
                    content = ""
            else:
                sname, _, cname = name.partition("/")
                s = smap.get(sname)
                chars = (s.get("chars") or []) if s else []
                ch = chars[0] if len(chars) == 1 and not cname else next((c for c in chars if c.get("name") == cname), None)
                if ch:
                    base_c = ch.get("content", "")
                    parts = ([base_c] if base_c.strip() else []) + _render_sheet_parts(ch, remaining_ov.get(key), rng, snames)
                    content = ", ".join(x for x in (body_text(p) for p in parts) if x)
                else:
                    content = ""
            out.append(content)
            if has_dynamic(content):
                break
        out.append(text[pos:])
        return "".join(out)

    # 入力に印と同じ形の文字（私用領域）が紛れていても、親の印と取り違えないよう先に除く
    text = lg(_MARK_RE.sub("", text or "").replace(PICK_SEP, ""))

    for _ in range(MAX_ROUNDS):
        before = text
        text = strip_comments(text, snames)

        def rep_pick(m):
            # $親/* はすぐ下の子のどれか 1 つの $親/子 に書き換え、続く DICT_RE で祖先ごと展開する
            if in_brace(m):
                return m.group(0)
            kids = dict_children(dmap, m.group(1))
            if not kids:
                warn(tr("server.expand.notDictionary", name=m.group(1) + "/*"))
                return m.group(0)
            return "$" + _pick(rng, kids)

        spans = _brace_spans(text) if enum else []
        text = DICT_PICK_RE.sub(rep_pick, text)

        def rep_sheet_pick(m):
            if in_brace(m):
                return m.group(0)
            base, w1, w2, rest = m.group(1), m.group(2), m.group(3), m.group(4) or ""
            path = base + rest
            w_part = f":{w1}" + (f":{w2}" if w2 else "") if w1 is not None else ""
            kids = sheet_pick_targets(smap, path)
            if not kids:
                warn(tr("server.expand.notSheet", name=path + "/*"))
                return m.group(0)
            chosen = _pick(rng, kids)
            c_base, _, c_tail = chosen.partition("/")
            return f"%{c_base}{w_part}" + (f"/{c_tail}" if c_tail else "")

        if smap:   # シートがないときの % はただの文字（下の rep_sheet と同じ）
            spans = _brace_spans(text) if enum else []
            text = SHEET_PICK_RE.sub(rep_sheet_pick, text)

        def rep_dict(m):
            # 子のない $親/* は書いたまま残す（$親 だけを展開して /* を残さないように）
            if DICT_PICK_RE.match(m.string, m.start()):
                return m.group(0)
            name = m.group(1)
            e = dmap.get(name)
            # 全パターン生成: {…} の中の辞書は、その {…} を選んでから展開する（選ばれなかった側は警告もしない・
            # ラベルに親の印が入らないように）。ただし中身に { } の外の | がある辞書（{$色} で 色 = red|blue）は、
            # その | で候補を分ける今までの書き方なので、先に展開する
            if in_brace(m) and (e is None or name in parents or len(_split_top(body(e))) < 2):
                return m.group(0)
            if e is None:
                warn(tr("server.expand.notDictionary", name=name))
                return m.group(0)
            pieces = [mark("dict", a) for a in dict_ancestors(name)]
            pieces.append(mark("dict", name) if name in parents else body(e))
            return ", ".join(pieces)

        spans = _brace_spans(text) if enum else []
        text = DICT_RE.sub(rep_dict, text)

        def rep_sheet(m):
            if SHEET_PICK_RE.match(m.string, m.start()) or in_brace(m):
                return m.group(0)
            base, w1, w2, rest, raw_opts = m.group(1), m.group(2), m.group(3), m.group(4) or "", m.group(5)
            path = base + rest
            s, ch, out = resolve_sheet(smap, path)
            if s is None:
                warn(tr("server.expand.notSheet", name=path))
                return m.group(0)
            if w1 is not None and s["name"] not in sheet_weights:
                try:
                    sheet_weights[s["name"]] = (float(w1), float(w2) if w2 is not None else None)
                except ValueError:
                    pass
            layers: list[tuple[str, dict]] = []
            if out is not None:
                layers.append(("outfit", out))
            if ch is not None:
                layers.append(("sheet_char", ch))
            layers.append(("sheet", s))
            overrides = _parse_sheet_opts(layers, raw_opts, path, warn)
            pieces = []
            if format_sheet_lora(s) or _has_sheet_parts(s):
                pieces.append(mark("sheet", s["name"], overrides.get("sheet") or None))
            if ch is not None and ((ch.get("content") or "").strip() or _has_sheet_parts(ch)):
                ck = f"{s['name']}/" if len(s.get("chars") or []) == 1 else f"{s['name']}/{ch.get('name', '')}"
                pieces.append(mark("sheet_char", ck, overrides.get("sheet_char") or None))
            if out is not None:
                pieces += [seal(lg(x)) for x in _expand_sheet_outfit(out, overrides.get("outfit"), rng, snames)]
            return ", ".join(pieces)

        # シートが 1 つもないとき（LoRA シートを使っていない）は % をただの文字として残す（警告も出さない）
        if smap:
            spans = _brace_spans(text) if enum else []
            text = SHEET_RE.sub(rep_sheet, text)

        def rep_wild(m):
            nonlocal wc
            if in_brace(m):
                return m.group(0)
            name = m.group(1)
            # XYZ Plot のワイルドカード軸: 名前を指定した行に決める（辞書・シート・ほかの行の中から出てきたものも）
            pins = getattr(rng, "pins", None)
            if pins and name in pins:
                rng.hits.add(name)
                # 画面で書き換えた行の // コメントが、後ろに続く語を巻き込まないように（辞書の中身と同じ扱い）
                return body_text(pins[name])
            wc = wc if wc is not None else store.wildcards()
            if any(c in name for c in "*?"):
                lines = [ln for k, v in wc.items() if fnmatch.fnmatch(k, name) for ln in v["lines"]]
            else:
                lines = wc.get(name, {}).get("lines", [])
            if not lines:
                w = tr("server.expand.wildcardMissingEmpty", name=name)
                if w not in warnings:
                    warnings.append(w)
                return m.group(0)
            return seal(lg(_pick(rng, lines)))

        spans = _brace_spans(text) if enum else []
        text = WILD_RE.sub(rep_wild, text)
        if enum:
            # 一番外側の {…} から選ぶ（中の {…} や __名前__ は次の周で展開する）
            parts, pos = [], 0
            for a, b in _brace_spans(text):
                parts += [text[pos:a], seal(_pick_variant(text[a + 1:b - 1], rng))]
                pos = b
            text = "".join(parts) + text[pos:]
        else:
            text = BRACE_RE.sub(lambda m: seal(_pick_variant(m.group(1), rng)), text)
        if text == before:
            # ほかに展開するものがなくなったら、親の印を中身に置き換える（中身にまだ展開が要れば、もう一度回る）
            text = place_marks(text)
            if text == before:
                break
    else:
        warnings.append(tr("server.expand.expansionWentTooDeepStopped"))
        text = _MARK_RE.sub("", text)
    # $親/* の後ろに置いた印は、展開が終わったら要らない
    text = strip_comments(text, snames).replace(PICK_SEP, "")
    text = re.sub(r"\s*,\s*(,\s*)+", ", ", text)
    # 中身が空の親を入れたあとに残る、括弧のすぐ内側のカンマ（($ミク/服装1:1.2) で親が空のとき など）
    text = re.sub(r"([(\[])\s*,\s*", r"\1", text)
    text = re.sub(r"\s*,\s*([)\]])", r"\1", text)
    text = re.sub(r"[ \t]{2,}", " ", text)
    text = re.sub(r"^[\s,]+|[\s,]+$", "", text)
    return text, warnings


class WildcardPins:
    """XYZ Plot のワイルドカード軸で expand() に渡す乱数。pins の名前の __名前__ は決めた行にし
    （当たった名前を hits に残す）、それ以外はふつうの乱数で選ぶ。seed を同じにすれば、
    軸のワイルドカード以外の選び方はセルどうしでそろう"""

    def __init__(self, pins: dict[str, str] | None, seed: int | None = None):
        self._rng = random.Random(seed)
        self.pins = dict(pins or {})
        self.hits: set[str] = set()

    def __getattr__(self, name):
        return getattr(self._rng, name)


class PatternPicker:
    """全パターン生成で expand() に渡す「選ぶ係」。1 つ選ぶところ（_pick）を前回の続きの順に選び、
    選んだ位置と候補の数を trace に残す。それ以外（{2$$…} の複数選び・重み・%シートの ?トグル）は
    ふつうの乱数で選ぶ（同じ種なので、同じ選び方なら同じ結果になる）"""

    def __init__(self, prefix: list[int], seed: int):
        self._rng = random.Random(seed)
        self._prefix = prefix
        self.trace: list[tuple[int, int]] = []   # (選んだ位置, 候補の数)
        self.labels: list[str] = []

    def pick(self, items: list, labels: list[str] | None = None):
        n, k = len(items), len(self.trace)
        i = min(self._prefix[k], n - 1) if k < len(self._prefix) else 0
        self.trace.append((i, n))
        if n > 1:
            # 空の候補（{|a}）や、中にまだ選ぶものがある候補（{__髪__|bald} の __髪__）はラベルにしない
            lab = _static_label(labels[i] if labels else str(items[i]))
            if lab:
                self.labels.append(lab)
        return items[i]

    def __getattr__(self, name):
        return getattr(self._rng, name)


def expand_all(text: str, store: Store, limit: int, seed: int | None = None):
    """「1 つ選ぶ」ところの組み合わせを全部展開する → (パターンの一覧, 警告, 上限を超えたか)。
    パターンは {"text": 展開したテキスト, "label": 選んだもの（" / " でつなぐ）}。同じテキストになる組は 1 つにまとめる。
    入れ子（選んだ行の中の __色__ など）も、出てきたところで続けて総当たりにする（桁上がりのように選び直していく）"""
    seed = random.randrange(2**32) if seed is None else seed
    out: list[dict] = []
    seen: set[str] = set()
    warnings: list[str] = []
    prefix: list[int] = []
    # 同じテキストになる組が多くても止まるように、回す回数にも上限を置く
    for _ in range(max(1, limit) * 20 + 100):
        picker = PatternPicker(prefix, seed)
        t, w = expand(text, store, picker)
        warnings += [x for x in w if x not in warnings]
        if t not in seen:
            seen.add(t)
            out.append({"text": t, "label": " / ".join(picker.labels)})
            if len(out) > limit:
                return out[:limit], warnings, True
        trace = picker.trace
        # いちばん後ろの、まだ次の候補がある所を 1 つ進める（その後ろは次の周で 0 から選び直す）
        while trace and trace[-1][0] + 1 >= trace[-1][1]:
            trace.pop()
        if not trace:
            return out, warnings, False
        prefix = [i for i, _ in trace[:-1]] + [trace[-1][0] + 1]
    return out, warnings, True


def has_dynamic(text: str) -> bool:
    text = legacy_sheet(text or "")
    return bool(
        has_comments(text)
        or DICT_RE.search(text or "")
        or (sheets_on() and SHEET_RE.search(text or ""))
        or WILD_RE.search(text or "")
        or BRACE_RE.search(text or "")
    )


def refs_of(text: str):
    """テキストが参照している辞書名とワイルドカード名（コメント内は除く）"""
    clean = strip_comments(text or "")
    return ([m.group(1) for m in DICT_RE.finditer(clean)],
            [m.group(1) for m in WILD_RE.finditer(clean)])


def pick_refs_of(text: str) -> list[str]:
    """テキストの $親/* の親の名前（コメント内は除く）。refs_of では $親/* は親の名前で数える"""
    return [m.group(1) for m in DICT_PICK_RE.finditer(strip_comments(text or ""))]


# ---------- お試し用 ----------
STARTER = {
    "hair_color": "black hair\nbrown hair\nblonde hair\nsilver hair\nwhite hair\npink hair\nred hair\nblue hair\npurple hair\ngreen hair\naqua hair\norange hair\nmulticolored hair\ngradient hair\nstreaked hair",
    "hairstyle": "long hair\nshort hair\nmedium hair\nvery long hair\nponytail\ntwintails\nside ponytail\nbraid\ntwin braids\nhair bun\ndouble bun\nbob cut\nhime cut\nwavy hair\nmessy hair",
    "expression": "smile\nlight smile\nopen mouth, smile\ngrin\nclosed eyes, smile\nblush\nembarrassed\npout\nexpressionless\nsurprised\nsad\nangry\nsmug\none eye closed\ncrying",
    "outfit": "school uniform, serafuku\nblazer, pleated skirt\nmaid, maid headdress, apron\nkimono\nyukata\nhoodie\nsweater, long sleeves\ndress\nsundress\ncasual, t-shirt, denim shorts\nsuit\nchina dress\ngothic lolita\nsailor dress\nwitch, witch hat",
    "pose": "standing\nsitting\nlooking at viewer\nlooking back\nhand on hip\npeace sign\narms up\nleaning forward\nhands together\nwaving\nlying\nsquatting\nfrom side\nfrom above\nfrom below",
    "background": "simple background, white background\noutdoors, park\nclassroom\nbedroom\ncafe\ncity, street\nbeach, ocean\nforest\nflower field\nlibrary\nrooftop\nshrine\nnight sky, stars\nrain, umbrella\nsnow",
    "time_weather": "day, blue sky\nsunset, orange sky\nnight\ntwilight\nmorning\ncloudy\nrain\nsnowing\ncherry blossoms\nautumn leaves",
}
STARTER_DICT = [
    {"name": "quality", "category": "品質", "content": "masterpiece, best quality, very aesthetic, absurdres",
     "memo": "お試し用。使っているモデルに合わせて書き換えてください"},
    {"name": "maid", "category": "服装", "content": "maid, maid headdress, {white|black} apron, frills",
     "memo": "お試し用。{white|black} で生成のたびにエプロンの色が変わります"},
    {"name": "random_girl", "category": "キャラ",
     "content": "1girl, __hair_color__, __hairstyle__, __expression__",
     "memo": "お試し用。ワイルドカードを組み合わせた例"},
]


def ensure_starter(store: Store):
    root = store.wildcard_dir
    if root and not root.exists():
        try:
            root.mkdir(parents=True, exist_ok=True)
            for name, text in STARTER.items():
                (root / f"{name}.txt").write_text(text + "\n", encoding="utf-8")
        except Exception:
            pass
    if not store.dict_path.exists():
        store.save_dict(STARTER_DICT)
