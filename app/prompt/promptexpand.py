"""プロンプトの展開: 辞書（$名前）・ワイルドカード（__名前__）・候補（{a|b}）・コメント（// と /* */）

書き方（ワイルドカードと候補は A1111 の Dynamic Prompts と同じ）
  // ...              行末まで無効（コメント）
  /* ... */           範囲を無効（複数行も可）
  $name               辞書の中身に置き換える（この画面独自）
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

NAME_CH = r"\w\-぀-ヿ㐀-鿿＀-￯"
DICT_RE = re.compile(rf"(?<![\$\w])\$([{NAME_CH}]+)")
# ワイルドカード名。/ で始まらず、// と、/* … */ の形（ブロックコメント）を含まない（コメントを名前に取り込まないため）。
# __chara/*__ や __chara*/*__ のような * の使い方はできる。画面側（static/js/prompt/highlight.js の WILD_NAME）と揃える
_WILD_CH = r"[\w\-/\*\?\.぀-ヿ㐀-鿿]"
WILD_RE = re.compile(rf"__((?!/)(?:(?!//|/\*{_WILD_CH}*?\*/){_WILD_CH})+?)__")
BRACE_RE = re.compile(r"\{([^{}]*)\}")
# コメントを探す。__chara/*__ の /* をコメントの始まりと取り違えないよう、ワイルドカードは先に読んで飛ばす
_COMMENT_SCAN = re.compile(WILD_RE.pattern + r"|/\*[\s\S]*?(?:\*/|$)|//[^\r\n]*")
MAX_ROUNDS = 30


def _comments(text: str) -> list[re.Match]:
    return [m for m in _COMMENT_SCAN.finditer(text or "") if m.group(1) is None]


def has_comments(text: str) -> bool:
    return bool(_comments(text))


def strip_comments(text: str) -> str:
    """// 行コメント と /* ... */ 範囲コメントを取り除く"""
    if not text:
        return ""
    comments = _comments(text)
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
        pos = e
    out.append(text[pos:])
    res = "".join(out)
    return re.sub(r"[ \t]+(\r?\n)", r"\1", res)


class Store:
    """辞書（JSON 1ファイル）とワイルドカード（フォルダ）"""

    def __init__(self, dict_path: Path, wildcard_dir: Path | None):
        self.dict_path = dict_path
        self.wildcard_dir = wildcard_dir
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
    for o in body.split("|"):
        wm = re.match(r"^\s*([\d.]+)::(.*)$", o, re.S)
        w, t = (float(wm.group(1)), wm.group(2)) if wm else (1.0, o)
        opts.append((max(w, 0.0), t.strip()))
    if not opts:
        return ""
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
    """展開したテキストと警告の一覧を返す"""
    rng = rng or random.Random()
    dmap = store.dict_map()
    wc = None
    warnings: list[str] = []
    for _ in range(MAX_ROUNDS):
        before = text
        text = strip_comments(text)

        def rep_dict(m):
            e = dmap.get(m.group(1))
            if e is None:
                w = tr("server.expand.notDictionary", name=m.group(1))
                if w not in warnings:
                    warnings.append(w)
                return m.group(0)
            return e.get("content", "")

        text = DICT_RE.sub(rep_dict, text)

        def rep_wild(m):
            nonlocal wc
            wc = wc if wc is not None else store.wildcards()
            name = m.group(1)
            if any(c in name for c in "*?"):
                lines = [ln for k, v in wc.items() if fnmatch.fnmatch(k, name) for ln in v["lines"]]
            else:
                lines = wc.get(name, {}).get("lines", [])
            if not lines:
                w = tr("server.expand.wildcardMissingEmpty", name=name)
                if w not in warnings:
                    warnings.append(w)
                return m.group(0)
            return rng.choice(lines)

        text = WILD_RE.sub(rep_wild, text)
        text = BRACE_RE.sub(lambda m: _pick_variant(m.group(1), rng), text)
        if text == before:
            break
    else:
        warnings.append(tr("server.expand.expansionWentTooDeepStopped"))
    text = strip_comments(text)
    text = re.sub(r"\s*,\s*(,\s*)+", ", ", text)
    text = re.sub(r"[ \t]{2,}", " ", text)
    text = re.sub(r"^[\s,]+|[\s,]+$", "", text)
    return text, warnings


def has_dynamic(text: str) -> bool:
    return bool(
        has_comments(text)
        or DICT_RE.search(text or "")
        or WILD_RE.search(text or "")
        or BRACE_RE.search(text or "")
    )


def refs_of(text: str):
    """テキストが参照している辞書名とワイルドカード名（コメント内は除く）"""
    clean = strip_comments(text or "")
    return ([m.group(1) for m in DICT_RE.finditer(clean)],
            [m.group(1) for m in WILD_RE.finditer(clean)])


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
