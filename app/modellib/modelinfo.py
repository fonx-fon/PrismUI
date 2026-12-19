"""モデル（チェックポイント / LoRA）の付加情報を読む。

- 横に置かれた情報ファイル（StabilityMatrix の .cm-info.json、A1111 Civitai Helper の .civitai.info、
  LoRA Manager の .metadata.json）から Civitai のID・トリガーワードなどを取り出す
- safetensors のヘッダーから学習時の情報（ss_tag_frequency = Training dataset tags など）を読む
"""
import html
import json
import re
import struct
from pathlib import Path

SIDECARS = (".cm-info.json", ".civitai.info", ".metadata.json")
_cache: dict[str, tuple[float, dict]] = {}


def _load(p: Path):
    key = str(p)
    mt = p.stat().st_mtime
    hit = _cache.get(key)
    if hit and hit[0] == mt:
        return hit[1]
    try:
        data = json.loads(p.read_text(encoding="utf-8-sig"))
    except Exception:
        data = {}
    _cache[key] = (mt, data)
    return data


def _words(v):
    """トリガーワードを1語ずつの配列に（"a, b," のような塊も分ける）"""
    out = []
    for w in v or []:
        for x in str(w).split(","):
            x = x.strip()
            if x and x not in out:
                out.append(x)
    return out


def sidecar_info(sidecars: dict[str, Path]) -> dict:
    """見つかった情報ファイルから共通の形に揃える"""
    info = {}
    if p := sidecars.get(".cm-info.json"):
        d = _load(p)
        info = {"model_id": d.get("ModelId"), "version_id": d.get("VersionId"), "model_name": d.get("ModelName"),
                "version_name": d.get("VersionName"), "base_model": d.get("BaseModel"),
                "trained_words": _words(d.get("TrainedWords")), "tags": d.get("Tags") or [],
                "description": d.get("ModelDescription") or "",
                "version_description": d.get("VersionDescription") or "",
                "nsfw": d.get("Nsfw"), "host": d.get("_host")}
    elif p := sidecars.get(".civitai.info"):
        d = _load(p)
        m = d.get("model") or {}
        info = {"model_id": d.get("modelId"), "version_id": d.get("id"), "model_name": m.get("name"),
                "version_name": d.get("name"), "base_model": d.get("baseModel"),
                "trained_words": _words(d.get("trainedWords")), "tags": m.get("tags") or [],
                "description": m.get("description") or "",
                "version_description": d.get("description") or "",
                "nsfw": m.get("nsfw")}
    if p := sidecars.get(".metadata.json"):        # LoRA Manager（civitai が空のことも多い）
        d = _load(p)
        c = d.get("civitai") or {}
        fill = {"model_id": c.get("modelId"), "version_id": c.get("id"), "model_name": (c.get("model") or {}).get("name"),
                "version_name": c.get("name"), "base_model": d.get("base_model") if d.get("base_model") != "Unknown" else None,
                "trained_words": _words(c.get("trainedWords") or d.get("trainedWords")),
                "description": d.get("modelDescription") or (c.get("model") or {}).get("description") or "",
                "version_description": c.get("description") or ""}
        for k, v in fill.items():
            if v and not info.get(k):
                info[k] = v
    return {k: v for k, v in info.items() if v not in (None, "", [])}


def brief(info: dict) -> dict:
    """一覧に載せる分だけ（説明文は詳細を開いたときに渡す）"""
    return {k: info[k] for k in ("model_id", "version_id", "model_name", "version_name", "base_model",
                                 "trained_words", "tags", "nsfw", "host") if k in info}


def html_to_text(s: str) -> str:
    s = re.sub(r"(?i)<br\s*/?>|</p>|</li>|</h\d>", "\n", s or "")
    s = re.sub(r"(?i)<li[^>]*>", "・", s)
    s = re.sub(r"<[^>]+>", "", s)
    s = html.unescape(s)
    return re.sub(r"\n{3,}", "\n\n", s).strip()


_CIV_URL_RE = re.compile(
    r"https?://(?:www\.)?civitai\.(?:com|red|green)/models/(\d+)(?:/([^\s\"'<>?#]+))?(?:[^\s\"'<>]*)",
    re.I,
)
_CIV_A_RE = re.compile(
    r"<a\b[^>]*\bhref\s*=\s*([\"'])(https?://(?:www\.)?civitai\.(?:com|red|green)/models/\d+[^\"']*)\1[^>]*>([\s\S]*?)</a>",
    re.I,
)
_CIV_VID_RE = re.compile(r"[?&]modelVersionId=(\d+)", re.I)


def parse_civitai_model_url(url: str) -> tuple[int | None, int | None]:
    """Civitai のモデル URL（com / red / green）または数値 ID から (model_id, version_id) を取り出す"""
    u = html.unescape((url or "").strip())
    if u.isdigit():
        return int(u), None
    m = _CIV_URL_RE.search(u)
    if not m:
        return None, None
    mid = int(m.group(1))
    vm = _CIV_VID_RE.search(m.group(0))
    return mid, (int(vm.group(1)) if vm else None)


def _link_label(url: str, raw_label: str, before_html: str = "") -> str:
    """画面で何のモデルか一目で分かる短い表示名を作る（生 URL のまま見切れないようにする）"""
    lbl = re.sub(r"\s+", " ", html_to_text(raw_label)).strip()
    if lbl and not _CIV_URL_RE.match(lbl):
        return lbl[:80]
    m = _CIV_URL_RE.search(url)
    mid = m.group(1) if m else ""
    slug = (m.group(2) or "").strip("/") if m else ""
    if slug:
        return f"{slug.replace('-', ' ')} (#{mid})"[:80]
    # スラッグもない URL のときは、直前の同じ行に書かれた見出し・名前を拾う（未閉じタグは除く）
    tail = re.sub(r"<[^<>]*$", "", before_html[-200:])
    prev = html_to_text(tail).splitlines()
    hint = prev[-1].strip(" :：・-–—|()[]") if prev else ""
    if hint and not _CIV_URL_RE.search(hint) and "<" not in hint and len(hint) <= 40:
        return f"{hint} (#{mid})"
    vm = _CIV_VID_RE.search(url)
    return f"#{mid} (v{vm.group(1)})" if vm else f"#{mid}"


def extract_civitai_links(raw_html: str, *, exclude_model_id: int | None = None) -> list[dict]:
    """説明文の HTML から Civitai の他モデルへのリンク（com / red / green）を重複なく取り出す"""
    if not raw_html:
        return []
    out: list[dict] = []
    seen: dict[tuple[int, int | None], dict] = {}

    def add(url: str, label: str = "", before_html: str = ""):
        u = html.unescape(url).strip()
        mid, vid = parse_civitai_model_url(u)
        if not mid or (exclude_model_id is not None and mid == exclude_model_id):
            return
        lbl = _link_label(u, label, before_html)
        key = (mid, vid)
        if key in seen:
            if lbl and seen[key]["label"].startswith("#") and not lbl.startswith("#"):
                seen[key]["label"] = lbl
            return
        item = {"model_id": mid, "version_id": vid, "label": lbl, "url": u}
        seen[key] = item
        out.append(item)

    for m in _CIV_A_RE.finditer(raw_html):
        add(m.group(2), m.group(3), raw_html[:m.start()])
    # <a> 内の href/テキストは処理済みなので除いてから素の URL を拾う
    plain = _CIV_A_RE.sub(" ", raw_html)
    for m in _CIV_URL_RE.finditer(plain):
        add(m.group(0), "", plain[:m.start()])
    return out


def safetensors_meta(path: Path) -> dict:
    """safetensors のヘッダーにある __metadata__ を読む（本体は読まない）"""
    try:
        with open(path, "rb") as f:
            n = struct.unpack("<Q", f.read(8))[0]
            if n <= 0 or n > 100 * 1024 * 1024:
                return {}
            head = json.loads(f.read(n))
        return head.get("__metadata__") or {}
    except Exception:
        return {}


def training_info(path: Path) -> dict:
    meta = safetensors_meta(path)
    if not meta:
        return {}
    tags = {}
    try:
        for ds in json.loads(meta.get("ss_tag_frequency") or "{}").values():
            for t, c in ds.items():
                t = t.strip()
                if t:
                    tags[t] = tags.get(t, 0) + int(c)
    except Exception:
        pass
    pick = {"base_model_version": meta.get("ss_base_model_version"), "sd_model_name": meta.get("ss_sd_model_name"),
            "resolution": meta.get("ss_resolution"), "epochs": meta.get("ss_num_epochs"),
            "images": meta.get("ss_num_train_images"), "network_dim": meta.get("ss_network_dim"),
            "network_alpha": meta.get("ss_network_alpha"), "output_name": meta.get("ss_output_name")}
    return {"tags": sorted(tags.items(), key=lambda x: -x[1]),
            **{k: v for k, v in pick.items() if v not in (None, "", "None")}}
