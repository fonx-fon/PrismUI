"""プロンプトの展開: 辞書（$名前）・ワイルドカード（__名前__）・候補（{a|b}）・コメント（// と /* */）

書き方（ワイルドカードと候補は A1111 の Dynamic Prompts と同じ）
  // ...              行末まで無効（コメント）
  /* ... */           範囲を無効（複数行も可）
  $name               辞書の中身に置き換える（この画面独自）
  $親/子              辞書の親子（3 段まで）。祖先の中身も入り、祖先は 1 つのプロンプトに 1 回だけ（docs/dict-hierarchy.md）
  $親/*               すぐ下の子のどれか 1 つ（* のあとに空白だけを挟んで , | } : ) ] // /* か行末が来るときだけ。
                      それ以外は今までどおり /* … */ のコメント）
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
# コメントの直前が $親/*（あいだは空白・タブだけ）か
_PICK_TAIL_RE = re.compile(rf"(?<![\$\w])\$(?:{DICT_NAME})/\*[ \t]*\Z")
# 親の中身を入れる場所の印（私用領域の文字で囲んだ番号）。展開が全部終わってから、左から 1 回だけ中身に置き換える
_MARK_RE = re.compile("\ue000(\\d+)\ue001")
# ワイルドカード名。/ で始まらず、// と、/* … */ の形（ブロックコメント）を含まない（コメントを名前に取り込まないため）。
# __chara/*__ や __chara*/*__ のような * の使い方はできる。画面側（static/js/prompt/highlight.js の WILD_NAME）と揃える
_WILD_CH = r"[\w\-/\*\?\.぀-ヿ㐀-鿿]"
WILD_RE = re.compile(rf"__((?!/)(?:(?!//|/\*{_WILD_CH}*?\*/){_WILD_CH})+?)__")
BRACE_RE = re.compile(r"\{([^{}]*)\}")
# コメントを探す。__chara/*__ や $親/* の /* をコメントの始まりと取り違えないよう、ワイルドカードと $親/* は先に読んで飛ばす
_COMMENT_SCAN = re.compile(WILD_RE.pattern + "|" + DICT_PICK_RE.pattern + r"|/\*[\s\S]*?(?:\*/|$)|//[^\r\n]*")
MAX_ROUNDS = 30


def _comments(text: str) -> list[re.Match]:
    # ワイルドカード（__…__）と $親/* は飛ばし、/ で始まるもの（コメント）だけを返す
    return [m for m in _COMMENT_SCAN.finditer(text or "") if m.group(0).startswith("/")]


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
        # $親/* のすぐ後ろのコメントを取り除いて、あとにカンマのない語が続くなら印を置く
        # （置かないと $親/* と読めなくなり、/* から後ろがコメントになる）
        if not _PICK_END_AT.match(text, e) and _PICK_TAIL_RE.search("".join(out)[-512:]):
            out.append(PICK_SEP)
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
    """展開したテキストと警告の一覧を返す

    辞書の親子: $a/b は祖先 $a の中身と $a/b の中身に展開する。子を持つ辞書（親）の中身は、
    1 つのプロンプトの中で、展開し終わった結果の並びで最初に出てきたところに 1 回だけ入れる。
    {a|b} で選ばれなかった側の子が親を使ってしまわないよう、親はその場では入れずに印を置き、
    {a|b}・ワイルドカード・ほかの辞書の展開が全部終わってから、印を左から見て置き換える。
    """
    rng = rng or random.Random()
    dmap = store.dict_map()
    parents = dict_parents(dmap)
    marks: list[str] = []   # 印の番号 → 親の名前
    placed: set[str] = set()  # もう中身を入れた親
    wc = None
    warnings: list[str] = []

    def warn(w):
        if w not in warnings:
            warnings.append(w)

    def mark(name):
        marks.append(name)
        return f"\ue000{len(marks) - 1}\ue001"

    def seal(s):
        # 入れるもの（辞書の中身・ワイルドカードの行・{a|b} で選んだもの）が $親/* で終わるなら印を添える
        # （後ろにカンマのない語が続いても $親/* と読めるように。印は展開の最後に消す）
        return s + PICK_SEP if _PICK_TAIL_RE.search(s) else s

    def body(e):
        # 辞書の中身はコメントを除いてから入れる（末尾の // が、後ろに続く子や語を巻き込まないように）
        return seal(strip_comments(e.get("content", "")).strip())

    def place_marks(text):
        """親の印を左から 1 つずつ中身に置き換える。中身にまだ展開が要る親を入れたら、そこで止める
        （その中身から出てくる親が、右にある印より先に入るように。残りの印は次の周で置き換える）"""
        out, pos = [], 0
        for m in _MARK_RE.finditer(text):
            out.append(text[pos:m.start()])
            pos = m.end()
            name = marks[int(m.group(1))]
            if name in placed:
                continue
            placed.add(name)
            e = dmap.get(name)
            if e is None:
                warn(tr("server.expand.notDictionary", name=name))
                continue
            content = body(e)
            out.append(content)
            if has_dynamic(content):
                break
        out.append(text[pos:])
        return "".join(out)

    # 入力に印と同じ形の文字（私用領域）が紛れていても、親の印と取り違えないよう先に除く
    text = _MARK_RE.sub("", text or "").replace(PICK_SEP, "")

    for _ in range(MAX_ROUNDS):
        before = text
        text = strip_comments(text)

        def rep_pick(m):
            # $親/* はすぐ下の子のどれか 1 つの $親/子 に書き換え、続く DICT_RE で祖先ごと展開する
            kids = dict_children(dmap, m.group(1))
            if not kids:
                warn(tr("server.expand.notDictionary", name=m.group(1) + "/*"))
                return m.group(0)
            return "$" + rng.choice(kids)

        text = DICT_PICK_RE.sub(rep_pick, text)

        def rep_dict(m):
            # 子のない $親/* は書いたまま残す（$親 だけを展開して /* を残さないように）
            if DICT_PICK_RE.match(m.string, m.start()):
                return m.group(0)
            name = m.group(1)
            e = dmap.get(name)
            if e is None:
                warn(tr("server.expand.notDictionary", name=name))
                return m.group(0)
            pieces = [mark(a) for a in dict_ancestors(name)]
            pieces.append(mark(name) if name in parents else body(e))
            return ", ".join(pieces)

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
            return seal(rng.choice(lines))

        text = WILD_RE.sub(rep_wild, text)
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
    text = strip_comments(text).replace(PICK_SEP, "")
    text = re.sub(r"\s*,\s*(,\s*)+", ", ", text)
    # 中身が空の親を入れたあとに残る、括弧のすぐ内側のカンマ（($ミク/服装1:1.2) で親が空のとき など）
    text = re.sub(r"([(\[])\s*,\s*", r"\1", text)
    text = re.sub(r"\s*,\s*([)\]])", r"\1", text)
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
