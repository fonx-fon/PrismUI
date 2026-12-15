"""LoRA キャラシート: サンプルのプロンプトから、LoRA / キャラ / 衣装に分けた辞書の下書きを作る

設計は docs/lora-sheet.md。LLM の答えを材料と照らして下書きにする（from_llm）と、LLM が使えないときの代わりの道（make_draft。5 章）。
割合の目安や除くタグの一覧は「初めの案」で、実際の LoRA で使ってみて合わせていく。
"""
import os
import re
from collections import Counter

from prompt.promptexpand import NAME_CH, strip_comments

# 出てくる割合の目安（初めの案）
ALWAYS = 0.8        # これ以上の割合で出てくれば「ほぼ毎回」
RARE = 0.2          # 束の衣装と決めるとき、ほかの束ではこれ以下
KEEP_MIN = 0.3      # どこにもこれ未満でしか出なければ、ポーズ・背景など（残さない）
MIN_SAMPLES = 3     # これより少なければ割合を当てにせず、全部保留にする

# 品質・評価のタグ（下書きには出さない）
_QUALITY = {
    "masterpiece", "best quality", "high quality", "good quality", "normal quality", "amazing quality",
    "very aesthetic", "aesthetic", "absurdres", "highres", "lowres", "ultra detailed", "ultra-detailed",
    "extremely detailed", "very detailed", "detailed", "8k", "4k", "hdr", "newest", "recent", "official art",
    "worst quality", "low quality", "bad quality", "very awa", "highly detailed", "masterpiece quality",
    "hires", "insanely detailed", "beautiful", "perfect lighting", "best aesthetic", "great quality",
    # 年齢区分のタグ
    "general", "sensitive", "questionable", "explicit", "nsfw", "safe",
}
# tag_key でそろえたあとの形（_ は空白）で比べる
_QUALITY_RE = re.compile(r"^(score \d+( up)?|rating[ :].*|source[ :].*|year \d{4}|\d{4}s \(style\))$")
# 人数・構図・よくある表情のように、多くのサンプルに出るがキャラの特徴ではないタグ（残さないに入れる。初めの案）
_COMMON = {"1girl", "1boy", "2girls", "2boys", "3girls", "solo", "solo focus", "multiple girls", "multiple boys",
           "looking at viewer", "looking at another", "looking away", "cowboy shot", "upper body", "full body", "portrait",
           "close-up", "simple background", "white background", "smile", "open mouth", "closed mouth",
           "standing", "sitting", "outdoors", "indoors"}

_ANGLE_RE = re.compile(r"<[^<>]*>")
_LORA_RE = re.compile(r"<lora:([^:<>]+)(?::\s*([-\d.]+))?[^<>]*>", re.I)
_WEIGHT_RE = re.compile(r":\s*-?[\d.]+\s*$")


def tag_key(tag: str) -> str:
    """表記をそろえた比べるための形（小文字・_ と空白・括弧のエスケープをそろえる）"""
    s = tag.replace("\\(", "(").replace("\\)", ")").replace("_", " ").lower()
    return re.sub(r"\s+", " ", s).strip()


def _unweight(piece: str) -> str:
    """重みの括弧を外す: (tag:1.2) / ((tag)) / [tag] → tag。エスケープした \\( \\) は残す"""
    s = piece.strip()
    for _ in range(8):
        before = s
        if s[:1] in "([" :
            s = s[1:].strip()
        if s[-1:] in ")]" and not s.endswith("\\)"):
            s = s[:-1].strip()
        s = _WEIGHT_RE.sub("", s).strip()
        if s == before:
            break
    return s


def split_tags(prompt: str) -> list[str]:
    """プロンプトをタグに分ける（LoRA タグなど <…>・BREAK・品質タグは除く）"""
    text = _ANGLE_RE.sub(",", strip_comments(prompt or ""))
    out = []
    for piece in re.split(r"[,\n]|\bBREAK\b", text):
        tg = _unweight(piece)
        if not tg:
            continue
        k = tag_key(tg)
        if not k or k in _QUALITY or _QUALITY_RE.match(k):
            continue
        out.append(tg)
    return out


def trigger_words(trained_words) -> list[str]:
    """トリガーワードを 1 語ずつに（"a, b" のような塊も分ける。重みの括弧も外す）"""
    out = []
    for w in trained_words or []:
        for x in str(w).split(","):
            x = _unweight(x)
            if x and tag_key(x) not in {tag_key(y) for y in out}:
                out.append(x)
    return out


def safe_name(s: str) -> str:
    """辞書の名前に使えない文字を _ にする"""
    return re.sub(rf"[^{NAME_CH}]", "_", (s or "").strip()).strip("_")


def _num(v):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if 0 < f <= 2 else None


def lora_strength(images: list[dict], version_id, lora_names: list[str]) -> float:
    """サンプルから LoRA の強さを決める（docs/lora-sheet.md 3 章の 6。説明文の数字は from_llm で見る）"""
    vals = []
    for im in images:
        m = im.get("meta") or {}
        for r in (m.get("civitaiResources") or []) + (m.get("resources") or []):
            if not isinstance(r, dict):
                continue
            if version_id and str(r.get("modelVersionId") or "") == str(version_id):
                if (w := _num(r.get("weight", r.get("strength")))) is not None:
                    vals.append(w)
    if not vals:
        keys = {tag_key(n) for n in lora_names if n}
        for im in images:
            for name, w in _LORA_RE.findall((im.get("meta") or {}).get("prompt") or ""):
                if tag_key(name.split("/")[-1].split("\\")[-1]) in keys and (w := _num(w)) is not None:
                    vals.append(w)
    if not vals:
        return 1.0
    vals.sort()
    return vals[len(vals) // 2]


def _fmt(w: float) -> str:
    return f"{w:g}"


def _chunks(trained_words) -> list[list[str]]:
    """trainedWords の要素ごとに、タグに分けたもの（品質タグなどは除く）"""
    out = []
    for w in trained_words or []:
        tags = split_tags(str(w))
        if tags:
            out.append(tags)
    return out


def make_draft(prompts: list[str], trained_words, *, lora_stem: str, strength: float = 1.0) -> dict:
    """下書きを作る。名前は仮のもの（空ならば画面で決める）。

    trainedWords が「トリガー, 特徴, 衣装のタグ…」の塊（衣装ごとに 1 つ）になっていれば、塊を衣装の手本にする。
    全部の塊に共通のタグはキャラの特徴、残りはその衣装。サンプルは、いちばん近い塊の束に入れる。
    1 語ずつのトリガーなら、どのトリガーを含むかでサンプルを束ねる（docs/lora-sheet.md 5 章）。

    返す形: {lora: {content}, chars: [{name, content, outfits: [{name, content, samples}]}], pending: [...], dropped: [...],
            stats: {samples, bundles}}
    """
    # 1. 集める: 同じプロンプトのサンプルは 1 つに数える
    seen, samples = set(), []
    for p in prompts:
        p = (p or "").strip()
        if p and p not in seen:
            seen.add(p)
            samples.append(split_tags(p))
    n = len(samples)

    # 書き方はいちばん多いものにそろえる（トリガーワードに書いてある形も数に入れる）
    forms: dict[str, Counter] = {}
    first: dict[str, int] = {}   # 最初に出てきた順（同じ割合なら、出てきた順に並べる）

    def see(tg):
        k = tag_key(tg)
        forms.setdefault(k, Counter())[tg] += 1
        first.setdefault(k, len(first))
        return k

    chunks = [[see(tg) for tg in c] for c in _chunks(trained_words)]
    sets = [{see(tg) for tg in tags} for tags in samples]
    disp = {k: c.most_common(1)[0][0] for k, c in forms.items()}

    # 3. 束を決める。groups: [{name, keys（その衣装の手本のタグ）, idx（入ったサンプル）}]
    common: list[str] = []        # キャラの段に入るトリガー・特徴
    groups: list[dict] = []
    multi = [c for c in chunks if len(c) > 1]
    placed = set()                # 塊やトリガーに出てくるタグ（割合で振り分けない）
    if multi:
        # 塊の形: 1 語だけの塊はトリガー、全部の塊に共通のタグは特徴（塊が 1 つならその全部）
        for c in chunks:
            if len(c) == 1:
                common.append(c[0])
        shared = set(multi[0]).intersection(*map(set, multi[1:])) if len(multi) > 1 else set(multi[0])
        common += [k for k in multi[0] if k in shared and k not in common]
        if len(multi) > 1:
            for c in multi:
                keys = [k for k in c if k not in shared]
                head = c[0]
                uniq = head not in shared and all(head not in o for o in multi if o is not c)
                groups.append({"name": safe_name(disp[head]) if uniq else "", "keys": keys,
                               "trig": head if uniq else None, "idx": []})
        placed = {k for c in chunks for k in c}
        for i, s in enumerate(sets):
            best, score = None, 0.0
            for g in groups:
                sc = len(s & set(g["keys"])) / max(1, len(g["keys"])) + (1 if g["trig"] and g["trig"] in s else 0)
                if sc > score:
                    best, score = g, sc
            if best is not None and score >= 0.5:
                best["idx"].append(i)
        if not groups:
            groups.append({"name": "", "keys": [], "trig": None, "idx": list(range(n))})
    else:
        # 1 語ずつのトリガー: 全部のサンプルに出るトリガーは共通、それ以外の組み合わせで束を分ける
        trig = [see(t) for t in trigger_words(trained_words)]
        disp = {k: c.most_common(1)[0][0] for k, c in forms.items()}
        in_all = [k for k in trig if not n or all(k in s for s in sets)]
        common += in_all
        bundles: dict[tuple, list[int]] = {}
        for i, s in enumerate(sets):
            bundles.setdefault(tuple(k for k in trig if k in s and k not in in_all), []).append(i)
        for b in sorted(bundles, key=lambda b: (-len(bundles[b]), b)) or [()]:
            groups.append({"name": safe_name(disp[b[0]]) if b else "", "keys": list(b), "trig": None,
                           "idx": bundles.get(b, [])})
        placed = set(trig)

    def freq(k, idx):
        return sum(1 for i in idx if k in sets[i]) / len(idx) if idx else 0.0

    # 4. 塊にもトリガーにもないタグを、出てくる割合で振り分ける
    feats, pending, dropped = [], [], []
    extra = {id(g): [] for g in groups}
    big = [g for g in groups if len(g["idx"]) >= MIN_SAMPLES]   # 割合を当てにできる束
    all_idx = list(range(n))
    for k in sorted(forms, key=lambda k: (-sum(1 for s in sets if k in s), first[k])):
        if k in placed or k in common:
            continue
        if k in _COMMON:
            dropped.append(k)
            continue
        if n < MIN_SAMPLES:
            pending.append(k)
            continue
        if freq(k, all_idx) >= ALWAYS:
            feats.append(k)
            continue
        home = None
        if len(groups) > 1:
            for g in big:
                if freq(k, g["idx"]) >= ALWAYS and all(freq(k, o["idx"]) <= RARE for o in groups if o is not g):
                    home = g
                    break
        if home is not None:
            extra[id(home)].append(k)
        elif max([freq(k, all_idx)] + [freq(k, g["idx"]) for g in big]) >= KEEP_MIN:
            pending.append(k)
        else:
            dropped.append(k)

    # できあがりの形: キャラ 1 人として仮に置き、束ごとに仮の衣装を作る（docs/lora-sheet.md 3 章「仮の置き方」）
    outfits = []
    for g in groups:
        if multi or g["idx"] or not n:
            outfits.append({"name": g["name"], "content": ", ".join(disp[k] for k in g["keys"] + extra[id(g)]),
                            "samples": len(g["idx"]), "choices": [], "toggles": []})
    char = {"name": "", "content": ", ".join(disp[k] for k in common + feats), "outfits": outfits}
    return {
        "lora": {"content": f"<lora:{lora_stem}:{_fmt(strength)}>", "stem": lora_stem, "weight": strength, "common": ""},
        "chars": [char],
        "pending": [disp[k] for k in pending],
        "dropped": [disp[k] for k in dropped],
        "stats": {"samples": n, "bundles": len(outfits)},
    }


# ---------- LLM で分ける（材料をまとめて渡し、答えを材料と照らして下書きにする） ----------
DESC_MAX = 16000       # 説明文は長すぎる分を切る（衣装の多い LoRA は 1 万文字を超える。行の切れ目で切る）
SAMPLE_MAX = 16        # 渡すサンプルの数
SAMPLE_CHARS = 700     # サンプル 1 つあたりの長さ


def _dedup_prompts(prompts: list[str]) -> list[str]:
    seen, out = set(), []
    for p in prompts:
        p = (p or "").strip()
        if p and p not in seen:
            seen.add(p)
            out.append(p)
    return out


def _cut_desc(desc: str, limit: int | None = DESC_MAX) -> str:
    """長すぎる説明文を、limit の手前の行の切れ目で切る（limit が None なら切らない）"""
    desc = (desc or "").strip()
    if limit is None or len(desc) <= limit:
        return desc
    cut = desc.rfind("\n", 0, limit)
    return desc[:cut if cut > limit // 2 else limit].rstrip() + "\n…"


def build_materials(prompts: list[str], trained_words, description: str, *, version_name: str = "",
                    versions: list[str] | None = None, linked: list[dict] | None = None,
                    desc_max: int | None = DESC_MAX) -> str:
    """LLM に渡す材料の文（版・トリガーワード・説明文・リンク先モデル・選択されたサンプルのプロンプト）"""
    tw = [str(w).strip().strip(",").strip() for w in trained_words or [] if str(w).strip()]
    desc = _cut_desc(description, desc_max)
    samples = [", ".join(split_tags(p))[:SAMPLE_CHARS] for p in _dedup_prompts(prompts)]
    samples = [s for s in samples if s][:SAMPLE_MAX]
    lines = []
    if version_name:
        others = [v for v in versions or [] if v != version_name]
        lines += ["VERSION:", f"{version_name} (this file)"]
        lines += [f"other versions of this model: {' / '.join(others)}"] if others else []
        lines += [""]
    lines += ["TRIGGER WORDS:"] + [f"- {w}" for w in tw] + ["(none)"] * (not tw)
    lines += ["", "DESCRIPTION:", desc or "(none)"]
    valid_links = [x for x in (linked or []) if isinstance(x, dict) and (x.get("description") or x.get("trained_words"))]
    if valid_links:
        per_link = max(1200, desc_max // max(1, len(valid_links))) if desc_max is not None else None
        lines += ["", "LINKED MODELS (referenced in DESCRIPTION):"]
        for it in valid_links:
            hdr = str(it.get("name") or f"models/{it.get('model_id') or ''}").strip()
            if vname := str(it.get("version_name") or "").strip():
                hdr += f" ({vname})"
            lines.append(f"--- {hdr} ---")
            ltw = [str(w).strip().strip(",").strip() for w in (it.get("trained_words") or []) if str(w).strip()]
            if ltw:
                lines += ["TRIGGER WORDS:"] + [f"- {w}" for w in ltw]
            ldesc = _cut_desc(str(it.get("description") or ""), per_link)
            if ldesc:
                lines += ["DESCRIPTION:", ldesc]
    # サンプルは選ばれたもの（または貼り付け分）があるときだけ渡す
    if samples:
        lines += ["", "SAMPLE PROMPTS:"] + [f"{i + 1}: {s}" for i, s in enumerate(samples)]
    return "\n".join(lines)


def _str_list(v) -> list[str]:
    if isinstance(v, str):
        v = v.split(",")
    return [str(x).strip() for x in v or [] if str(x).strip()] if isinstance(v, list) else []


def _stated_strength(v, description: str):
    """LLM が答えた強さは、説明文にその数字が書いてあるときだけ使う（docs/lora-sheet.md「LLM が作り出したものは入れない」）"""
    w = _num(v)
    if w is None:
        return None
    nums = {float(x) for x in re.findall(r"(?<![\d.])(\d(?:\.\d+)?)(?!\d|\.\d)", description or "")}
    return w if w in nums else None


def _place_outfit_triggers(own: list[str], outs: list[list], heads: dict, common: set, used: set):
    """キャラの段に置かれた衣装のトリガーを、その衣装へ移す（LLM はトリガーをキャラにまとめがち）。
    作者のトリガーワードの塊の先頭の語で、塊のタグがいちばん重なる衣装（名前がトリガーに含まれていれば加点）へ移す。
    移した先の衣装が空なら、塊のタグ（キャラの特徴を除く）で埋める"""
    if len(outs) < 2:
        return
    for h in [k for k in own if k in heads]:
        ck = heads[h]
        best, score = None, 0.0
        for o in outs:
            ks = set(o[1])
            sc = len(ks & set(ck)) / len(ks) if ks else 0.0
            if o[0] and tag_key(o[0]).replace(" ", "") in h.replace(" ", ""):
                sc += 1
            if any(k in heads and k != h for k in ks):
                sc -= 2   # 別のトリガーがすでにある衣装には入れない
            if sc > score:
                best, score = o, sc
        if best is None or score < 0.5:
            continue
        own.remove(h)
        rest = [k for k in best[1] if k != h]
        if not rest:
            rest = [k for k in ck[1:] if k not in own and k not in common and k not in _COMMON]
            used.update(rest)
        best[1] = [h] + rest


def _fill_missing_chunks(raw: list, heads: dict, common: set, used: set, disp: dict):
    """LLM が取りこぼしたトリガーワードの塊を衣装として補う（作者の行は確かな材料なので落とさない）。
    特徴がいちばん重なるキャラに入れる。名前が合う衣装があればそこへ、なければ新しい衣装にする。
    中身が空なら塊のタグ（キャラの特徴を除く）で埋める"""
    if not raw or not heads:
        return
    placed = {k for _, own, outs in raw for k in own} | {k for _, _, outs in raw for o in outs for k in o[1]}
    names = [disp[h] for h in heads]
    pre = os.path.commonprefix(names) if len(names) > 1 else ""
    for h, ck in heads.items():
        if h in placed or h in common:
            continue
        ch = max(raw, key=lambda r: len(set(r[1]) & set(ck)))
        # トリガーのない衣装のうち、名前がトリガーに含まれるか、タグが塊と重なるものへ入れる
        tgt, score = None, 0.0
        for o in ch[2]:
            if any(k in heads for k in o[1]):
                continue
            nm = tag_key(o[0]).replace(" ", "")
            sc = (len(set(o[1]) & set(ck)) / len(o[1]) if o[1] else 0.0) + (1 if nm and nm in h.replace(" ", "") else 0)
            if sc >= 0.5 and sc > score:
                tgt, score = o, sc
        if tgt is None:
            tgt = [safe_name(disp[h][len(pre):]) or safe_name(disp[h]), [], [], []]
            ch[2].append(tgt)
        rest = [k for k in tgt[1] if k != h]
        has_parts = bool(tgt[2] or tgt[3])
        if len(rest) < 3 and not has_parts:   # LLM が中身をほとんど書かなかった衣装は、塊のタグで足す
            rest += [k for k in ck[1:] if k not in rest and k not in ch[1] and k not in common and k not in _COMMON]
        tgt[1] = [h] + rest
        used.update(tgt[1])


def _merge_same_person(raw: list, heads: dict) -> list:
    """特徴（トリガーの語を除くキャラの段のタグ）がほぼ同じキャラは同じ人としてまとめる。
    LLM は衣装ごとのトリガーを別のキャラと読みがち。まとめたキャラのトリガーは、そのキャラの衣装それぞれの頭に付ける"""
    def feats(r):
        return {k for k in r[1] if k not in heads}
    out: list = []
    for r in raw:
        f = feats(r)
        tgt = next((o for o in out if f and feats(o) and len(f & feats(o)) / len(f | feats(o)) >= 0.8), None)
        if tgt is None:
            out.append([r[0], list(r[1]), [[o[0], list(o[1]), o[2], o[3]] for o in r[2]]])
            continue
        if not tgt[3:]:
            # 初めてまとめるとき: 先のキャラのトリガーも衣装へ移す
            trig = [k for k in tgt[1] if k in heads]
            tgt[1] = [k for k in tgt[1] if k not in trig]
            for o in tgt[2]:
                o[1] = trig + [k for k in o[1] if k not in trig]
            tgt.append(True)
        trig = [k for k in r[1] if k in heads]
        outs = r[2] or [["", [], [], []]]
        for o in outs:
            tgt[2].append([o[0], trig + [k for k in o[1] if k not in trig and k not in tgt[1]], o[2], o[3]])
    return [o[:3] for o in out]


def _unique_names(outfits: list[dict]) -> list[dict]:
    """同じ名前の衣装に _2, _3 … を付ける（保存のときに名前がぶつからないように）"""
    seen: dict[str, int] = {}
    for o in outfits:
        if not o["name"]:
            continue
        n = seen.get(o["name"], 0) + 1
        seen[o["name"]] = n
        if n > 1:
            o["name"] = f"{o['name']}_{n}"
    return outfits


def from_llm(answer: dict, prompts: list[str], trained_words, description: str, *, lora_stem: str,
             strength: float, linked: list[dict] | None = None) -> dict:
    """LLM の答えを材料と照らして下書きにする（make_draft と同じ形）。
    入れるのは、サンプル・トリガーワード・説明文・リンク先モデルのどれかに書いてあるタグだけ。どこにもないものは捨てる。
    サンプルに出るのに LLM がどこにも置かなかったタグは、割合で保留か残さないに振り分ける"""
    samples = [split_tags(p) for p in _dedup_prompts(prompts)]
    n = len(samples)
    forms: dict[str, Counter] = {}
    first: dict[str, int] = {}

    def see(tg):
        k = tag_key(tg)
        forms.setdefault(k, Counter())[tg] += 1
        first.setdefault(k, len(first))
        return k

    tw_keys = {see(tg) for c in _chunks(trained_words) for tg in c}
    sets = [{see(tg) for tg in tags} for tags in samples]
    known = set(forms)
    # リンク先モデルのトリガーワード・説明文も正規材料として照合対象に含める（未配置タグの保留・強制補完には混ぜない）
    linked_tw_keys: set[str] = set()
    linked_descs: list[str] = []
    for it in linked or []:
        if not isinstance(it, dict):
            continue
        for c in _chunks(it.get("trained_words")):
            for tg in c:
                k = tag_key(tg)
                linked_tw_keys.add(k)
                forms.setdefault(k, Counter())[tg] += 1
        if d := str(it.get("description") or "").strip():
            linked_descs.append(d)
    known_all = known | linked_tw_keys
    disp = {k: c.most_common(1)[0][0] for k, c in forms.items()}
    # 説明文に語として書いてあるタグも材料（作者が書いたもの）。部分一致ではなく語の区切りで見る
    desc_l = tag_key("\n\n".join([description or ""] + linked_descs))

    def in_desc(k: str) -> bool:
        return len(k) > 1 and re.search(r"(?<![\w-])" + re.escape(k) + r"(?![\w-])", desc_l) is not None
    pending: list[str] = []
    dropped_llm = 0
    used: set[str] = set()

    def take(words, skip=(), only=None) -> list[str]:
        """材料にあるタグだけを、材料の書き方で返す。only: この中か説明文にあるタグだけ受け付ける
        （トリガーの欄は、トリガーワードか説明文に書いてある語だけ。サンプルにだけ出る語はトリガーにしない）"""
        nonlocal dropped_llm
        out = []
        for w in words:
            tg = _unweight(w)
            k = tag_key(tg)
            if not k or k in skip or k in out or k in _COMMON or (only is not None and k not in only and not in_desc(k)):
                continue   # 人数・構図・よくある表情は LLM が置いても入れない（置かれなかったタグと同じく残さないに回る）
            if k in known_all:
                out.append(k)
            elif in_desc(k):
                out.append(k)             # 説明文にだけ書いてある（作者が書いた語なので入れる）
                disp.setdefault(k, tg)
            else:
                dropped_llm += 1          # どの材料にもない（LLM が作った語）
        used.update(out)
        return out

    # トリガーワードの塊の先頭の語（その塊だけに出てくるもの）→ 塊のタグ。衣装のトリガーを見分けるのに使う
    chunk_keys = [[tag_key(tg) for tg in c] for c in _chunks(trained_words)]
    heads = {}
    if len(chunk_keys) > 1:
        for ck in chunk_keys:
            h = ck[0]
            if sum(1 for o in chunk_keys if h in o) == 1:
                heads[h] = ck
    chars_in = [c for c in answer.get("characters") or [] if isinstance(c, dict)]
    # トリガーの欄はトリガーワードか説明文の語だけ受け付ける（どちらもない LoRA なら、ほかの材料の語でよい）
    trig_only = (tw_keys | linked_tw_keys) if (tw_keys or linked_tw_keys or desc_l) else None
    common = take(_str_list(answer.get("common_triggers")), only=trig_only) if len(chars_in) > 1 else []
    raw = []   # [名前, キャラの段のタグ, [[衣装の名前, タグ], …]]
    for c in chars_in:
        own = take(_str_list(c.get("triggers")), skip=set(common), only=trig_only)
        own += take(_str_list(c.get("features")), skip=set(common) | set(own))
        if len(chars_in) == 1:
            # キャラが 1 人なら共通トリガーはキャラのトリガー（2 章）。LLM が両方に書いていても 1 回にする
            own = list(dict.fromkeys(take(_str_list(answer.get("common_triggers")), only=trig_only) + own))
        outs = []
        for o in [o for o in c.get("outfits") or [] if isinstance(o, dict)]:
            ks = take(_str_list(o.get("triggers")), skip=set(common) | set(own), only=trig_only)
            ks += take(_str_list(o.get("tags")), skip=set(common) | set(own) | set(ks))
            base_skip = set(common) | set(own) | set(ks)
            # 択一パーツ（choices）: 有効選択肢が 2 つ以上なら残し、1 つだけなら基本タグへ吸収する
            choices = []
            for ch in [x for x in o.get("choices") or [] if isinstance(x, dict)]:
                opts = []
                for opt in [x for x in ch.get("options") or [] if isinstance(x, dict)]:
                    ot = take(_str_list(opt.get("tags")), skip=base_skip)
                    if not ot:
                        continue
                    onm = safe_name(str(opt.get("name") or "")) or safe_name(disp[ot[0]])
                    opts.append({"name": onm, "content": ", ".join(disp[k] for k in ot)})
                if len(opts) >= 2:
                    cnm = safe_name(str(ch.get("name") or "")) or opts[0]["name"]
                    choices.append({"name": cnm, "options": _unique_names(opts)})
                elif len(opts) == 1:
                    for k in take(_str_list(opts[0]["content"]), skip=base_skip):
                        ks.append(k)
                        base_skip.add(k)
            # ON/OFF パーツ（toggles）
            toggles = []
            for tg in [x for x in o.get("toggles") or [] if isinstance(x, dict)]:
                tt = take(_str_list(tg.get("tags")), skip=base_skip)
                if not tt:
                    continue
                tnm = safe_name(str(tg.get("name") or "")) or safe_name(disp[tt[0]])
                toggles.append({"name": tnm, "content": ", ".join(disp[k] for k in tt), "default": bool(tg.get("default"))})
            outs.append([safe_name(str(o.get("name") or "")), ks, _unique_names(choices), _unique_names(toggles)])
        raw.append([safe_name(str(c.get("name") or "")), own, outs])
    raw = _merge_same_person(raw, heads)
    for _, own, outs in raw:
        _place_outfit_triggers(own, outs, heads, set(common), used)
    _fill_missing_chunks(raw, heads, set(common), used, disp)
    chars = []
    for name, own, outs in raw:
        outfits = [{"name": nm, "content": ", ".join(disp[k] for k in ks),
                    "samples": sum(1 for s in sets if ks and len(s & set(ks)) / len(ks) >= 0.5),
                    "choices": chs, "toggles": tgs} for nm, ks, chs, tgs in outs]
        if not outfits:
            outfits.append({"name": "", "content": "", "samples": 0, "choices": [], "toggles": []})
        chars.append({"name": name, "content": ", ".join(disp[k] for k in own), "outfits": _unique_names(outfits)})

    # 置かれなかったタグ: トリガーワードのものと、サンプルによく出るものは保留。ほかは残さない
    dropped = []
    for k in sorted(known - used, key=lambda k: (-sum(1 for s in sets if k in s), first[k])):
        f = sum(1 for s in sets if k in s) / n if n else 0.0
        if k in _COMMON:
            dropped.append(disp[k])
        elif k in tw_keys or n < MIN_SAMPLES or f >= KEEP_MIN:
            pending.append(disp[k])
        else:
            dropped.append(disp[k])

    w = _stated_strength(answer.get("strength"), description)
    eff_w = w if w is not None else strength
    common_str = ", ".join(disp[k] for k in common) if common else ""
    lora = f"<lora:{lora_stem}:{_fmt(eff_w)}>" + (f", {common_str}" if common_str else "")
    return {
        "lora": {"content": lora, "stem": lora_stem, "weight": eff_w, "common": common_str},
        "chars": chars,
        "pending": pending,
        "dropped": dropped,
        "stats": {"samples": n, "bundles": sum(len(c["outfits"]) for c in chars), "llm_dropped": dropped_llm},
    }
