"""サンプラー・スケジューラー・モデル名・LoRA記法の双方向変換。

ハブ内部では ComfyUI 互換の正規化キー（例: euler_ancestral / karras）を共通表現とし、
A1111 / Forge Neo との間で相互変換する。変換表にない固有の名前はそのまま通す。
"""
import re

from gen.workflow import LORA_RE, _loose, _norm, tidy

# 共通キー → A1111 / Forge Neo 表示名
A1111_SAMPLER = {
    "euler": "Euler",
    "euler_ancestral": "Euler a",
    "heun": "Heun",
    "dpm_2": "DPM2",
    "dpm_2_ancestral": "DPM2 a",
    "lms": "LMS",
    "dpm_fast": "DPM fast",
    "dpm_adaptive": "DPM adaptive",
    "dpmpp_2s_ancestral": "DPM++ 2S a",
    "dpmpp_sde": "DPM++ SDE",
    "dpmpp_2m": "DPM++ 2M",
    "dpmpp_2m_sde": "DPM++ 2M SDE",
    "dpmpp_3m_sde": "DPM++ 3M SDE",
    "ddim": "DDIM",
    "uni_pc": "UniPC",
    "lcm": "LCM",
    "restart": "Restart",
    "er_sde": "ER-SDE",
    "euler_cfg_pp": "Euler CFG++",
    "euler_ancestral_cfg_pp": "Euler a CFG++",
    "dpmpp_2m_sde_heun": "DPM++ 2M SDE Heun",
}

A1111_SCHED = {
    "normal": "Normal",
    "karras": "Karras",
    "exponential": "Exponential",
    "sgm_uniform": "SGM Uniform",
    "simple": "Simple",
    "ddim_uniform": "DDIM",
    "beta": "Beta",
    "kl_optimal": "KL Optimal",
    "automatic": "Automatic",
}

SAMPLER_REV = {v.lower(): k for k, v in A1111_SAMPLER.items()}
SAMPLER_REV.update({
    "er sde": "er_sde",
    "er_sde": "er_sde",
    "euler a": "euler_ancestral",
    "dpm++ 2m": "dpmpp_2m",
    "dpm++ 2m sde": "dpmpp_2m_sde",
    "dpm++ 2m sde heun": "dpmpp_2m_sde_heun",
    "dpm++ 3m sde": "dpmpp_3m_sde",
    "dpm++ sde": "dpmpp_sde",
    "dpm++ 2s a": "dpmpp_2s_ancestral",
})

SCHED_REV = {v.lower(): k for k, v in A1111_SCHED.items()}
SCHED_REV.update({
    "uniform": "normal",
    "ddim_uniform": "ddim_uniform",
    "sgm_uniform": "sgm_uniform",
    "kl_optimal": "kl_optimal",
    "automatic": "automatic",
})


def to_canonical_sampler(name: str | None) -> str | None:
    if not name:
        return None
    low = name.strip().lower()
    if low in A1111_SAMPLER:
        return low
    return SAMPLER_REV.get(low, name.strip())


def to_a1111_sampler(name: str | None, available: list[str] | None = None) -> str | None:
    if not name:
        return None
    raw = name.strip()
    canon = to_canonical_sampler(raw) or raw
    mapped = A1111_SAMPLER.get(canon, raw)
    if not available:
        return mapped
    by_low = {a.lower(): a for a in available}
    for cand in (mapped, raw, canon):
        if cand.lower() in by_low:
            return by_low[cand.lower()]
    # 空白・ハイフン・アンダースコアを無視した一致
    key = re.sub(r"[\s_\-]+", "", mapped.lower())
    for a in available:
        if re.sub(r"[\s_\-]+", "", a.lower()) == key:
            return a
    return mapped


def to_canonical_scheduler(name: str | None) -> str | None:
    if not name:
        return None
    low = name.strip().lower()
    if low in A1111_SCHED:
        return low
    return SCHED_REV.get(low, name.strip())


def to_a1111_scheduler(name: str | None, available: list[dict | str] | None = None) -> str | None:
    if not name:
        return None
    raw = name.strip()
    canon = to_canonical_scheduler(raw) or raw
    mapped = A1111_SCHED.get(canon, raw)
    if not available:
        return mapped
    # /sdapi/v1/schedulers は {"name": "karras", "label": "Karras"} 形式が多い
    cands_low = [mapped.lower(), canon.lower(), raw.lower()]
    if canon == "normal":
        cands_low.extend(["uniform", "automatic"])
    for item in available:
        if isinstance(item, dict):
            lbl = str(item.get("label") or "")
            nm = str(item.get("name") or "")
            for c in cands_low:
                if lbl.lower() == c or nm.lower() == c:
                    return lbl or nm
        else:
            s = str(item)
            if s.lower() in cands_low:
                return s
    return mapped


def norm_rel(s: str) -> str:
    return (s or "").replace("\\", "/").lower()


def match_backend_model(rel: str, backend_names: list[str]) -> str | None:
    """ローカル相対パスをバックエンド側モデル名（例: SDXL\\xxx.safetensors）に対応づける"""
    r = norm_rel(rel)
    for c in backend_names:
        if norm_rel(c) == r:
            return c
    # 末尾のパスが合うもの。別々のフォルダに同じ名前があるときは決めない（違うモデルで生成しないように）
    tails = [c for c in backend_names if norm_rel(c).endswith("/" + r)]
    if len(tails) == 1:
        return tails[0]
    if tails:
        return None
    base = r.split("/")[-1]
    hits = [c for c in backend_names if norm_rel(c).split("/")[-1] == base]
    return hits[0] if len(hits) == 1 else None


def _strip_hash(title: str) -> str:
    return re.sub(r"\s*\[[0-9a-fA-F]{6,}\]\s*$", "", title or "").strip()


def match_forge_model(rel: str, sd_models: list[dict]) -> str | None:
    """ローカル相対パスを Forge Neo の /sdapi/v1/sd-models 項目に対応づけ、title を返す"""
    r = norm_rel(rel)
    r_stem = _norm(rel)
    r_base = r.split("/")[-1]
    r_base_stem = r_stem.split("/")[-1]

    def name_of(m):
        return m.get("title") or m.get("model_name")

    # 1. filename / title の完全一致・末尾パス一致
    # 2. 拡張子なし一致（model_name / title）
    # どちらも完全一致を先に見る。末尾だけ合うものが別々のフォルダに複数あるときは決めない（match_backend_model と同じ）
    def keys_full(m):
        return norm_rel(m.get("filename") or ""), norm_rel(_strip_hash(m.get("title") or ""))

    def keys_stem(m):
        return _norm(m.get("model_name") or ""), _norm(_strip_hash(m.get("title") or ""))

    for keys, want in ((keys_full, r), (keys_stem, r_stem)):
        for m in sd_models:
            if want in keys(m):
                return name_of(m)
        tails = [m for m in sd_models if any(k.endswith("/" + want) for k in keys(m))]
        if len(tails) == 1:
            return name_of(tails[0])
        if tails:
            return None

    # 3. ファイル名のみでの一意一致
    hits = []
    for m in sd_models:
        fn_b = norm_rel(m.get("filename") or "").split("/")[-1]
        tt_b = norm_rel(_strip_hash(m.get("title") or "")).split("/")[-1]
        mn_b = _norm(m.get("model_name") or "").split("/")[-1]
        if fn_b == r_base or tt_b == r_base or mn_b == r_base_stem:
            hits.append(m.get("title") or m.get("model_name"))
    return hits[0] if len(hits) == 1 else None


def match_forge_module(spec: str, sd_modules: list[dict] | None) -> str:
    """設定された追加モジュール名（例: qwen_image_vae.safetensors）を Forge Neo 側のパスへ解決"""
    spec = (spec or "").strip()
    if not spec or not sd_modules:
        return spec
    r = norm_rel(spec)
    r_stem = _norm(spec)
    r_base = r.split("/")[-1]
    for m in sd_modules:
        if isinstance(m, str):
            fn, mn = m, m
        else:
            fn = str(m.get("filename") or "")
            mn = str(m.get("model_name") or m.get("name") or "")
        nfn, nmn = norm_rel(fn), _norm(mn)
        if nfn == r or nfn.endswith("/" + r) or nmn == r_stem or _norm(fn).endswith("/" + r_stem) or nfn.split("/")[-1] == r_base:
            return fn or mn
    return spec


def _fmt_w(w: float) -> str:
    return str(int(w)) if float(w).is_integer() else f"{w:g}"


def _resolve_forge_lora(name: str, sd_loras: list[dict]) -> str | None:
    n = _norm(name)
    base = n.split("/")[-1]

    def target_of(it: dict) -> str:
        return str(it.get("alias") or it.get("name") or "")

    for it in sd_loras:
        for cand in (it.get("alias"), it.get("name"), it.get("path")):
            if cand and _norm(str(cand)) == n:
                return target_of(it)
    # Forge は LoRA をフォルダなしの名前で指定するので、同じ名前が複数あっても区別できない。最初に見つかったものを使う
    for it in sd_loras:
        for cand in (it.get("alias"), it.get("name"), it.get("path")):
            if cand and _norm(str(cand)).split("/")[-1] == base:
                return target_of(it)
    loose = _loose(name)
    hits = []
    for it in sd_loras:
        if any(cand and _loose(str(cand)) == loose for cand in (it.get("alias"), it.get("name"), it.get("path"))):
            hits.append(target_of(it))
    return hits[0] if len(hits) == 1 else None


def rewrite_forge_loras(text: str, sd_loras: list[dict] | None) -> tuple[str, list[str]]:
    """プロンプト内の <lora:name:w[:wc]> を Forge Neo 用に正規化する。

    - ハブの書式は <lora:name:model_w:clip_w>（モデル側が先）
    - Forge Neo / A1111 の位置引数は逆順（te:unet）のため、重みが異なるときは明示的に
      <lora:name:unet=w:te=wc> へ変換する。
    - sd_loras がリストとして渡された場合は照合し、見つからない LoRA を取り除いて missing に入れる。
    """
    missing: list[str] = []

    def rep(m):
        name = m.group(1).strip()
        w = float(m.group(2)) if m.group(2) else 1.0
        wc = float(m.group(3)) if m.group(3) else w
        if sd_loras is not None:
            resolved = _resolve_forge_lora(name, sd_loras)
            if not resolved:
                if name not in missing:
                    missing.append(name)
                return ""
            target = resolved
        else:
            target = name
        if abs(w - wc) > 1e-6:
            return f"<lora:{target}:unet={_fmt_w(w)}:te={_fmt_w(wc)}>"
        return f"<lora:{target}:{_fmt_w(w)}>"

    out = LORA_RE.sub(rep, text or "")
    return tidy(out), missing
