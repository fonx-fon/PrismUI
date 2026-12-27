"""設定（userdata/config.json）・パス・プロファイルの読み書き。ハブ全体の土台で、サービスやルートには依存しない"""
import copy
import json
import os
import re
from pathlib import Path

from fastapi import HTTPException

from prompt import promptexpand as pexp
from prompt import tagdb
from core.util import atomic_write_json
from core.i18n import tr
from paths import APP_DIR, ROOT

USERDATA_DIR = ROOT / "userdata"
USERDATA_DIR.mkdir(parents=True, exist_ok=True)
CFG_PATH = USERDATA_DIR / "config.json"
CFG_EXAMPLE_PATH = APP_DIR / "config.example.json"
DICT_PATH = USERDATA_DIR / "prompt_dict.json"
SHEET_PATH = USERDATA_DIR / "lora_sheets.json"
PRESET_PATH = USERDATA_DIR / "presets.json"
MODEL_REG_PATH = USERDATA_DIR / "models_registry.json"
UI_STATE_PATH = USERDATA_DIR / "ui_state.json"  # 画面の状態（入力中のプロンプト・生成設定・テーマなど）
MODEL_EXT = (".safetensors", ".ckpt", ".pt")
KIND_DIR = {"ckpt": "checkpoint_dir", "lora": "lora_dir", "vae": "vae_dir", "te": "text_encoder_dir"}
THUMB_DIR = ROOT / ".cache" / "thumbs"
TEMP_THUMB_DIR = ROOT / ".cache" / "thumbs_temp"
DEFAULT_FORGE = "http://127.0.0.1:7860"
MODELS_DIR = ROOT / "models"   # PrismUI で入れたエンジンと共有するモデル置き場（docs/engine-install.md 7 章）
# ComfyUI のワークフロー雛形の置き場。利用者が足した分（PrismUI フォルダ直下）を先に見る。同じ名前なら利用者の方を使う（docs/self-update.md 5.3）
WORKFLOW_DIRS = (ROOT / "workflows", APP_DIR / "workflows")
ENGINE_IDS = ("comfy", "forge")
DEFAULT_ENGINE_PORT = {"comfy": 8188, "forge": 7860}
DIR_KEYS = ("checkpoint_dir", "lora_dir", "vae_dir", "text_encoder_dir")
KIND_LABEL = {
    "ckpt": "server.models.kindCkpt",
    "lora": "server.models.kindLora",
    "vae": "server.models.kindVae",
    "te": "server.models.kindTe",
}
# プロファイル（モデルの系統）の定義。新しい系統を足すときは、ここに 1 件と ComfyUI のワークフロー（workflows/*.json）を足す。
# 画面（設定・初回セットアップ）・フォルダの割り当て・Civitai の保存先・LLM への頼み方は、すべてここから組み立てる。
# モデル名で分岐を書かず、性質の項目を足して見ること（手順は docs/architecture.md「プロファイル（モデルの系統）を足すとき」）
PROFILE_DEFS = {
    "sdxl": {
        "label": "SDXL",
        "comfy_workflow": "txt2img",
        "forge_preset": "xl",
        # Forge Neo に送る shift（API の distilled_cfg_scale）。None なら送らない（Forge の API の初期値になる）
        "forge_shift": None,
        # モデル本体の種類。checkpoints = 全部入り / diffusion_models = 本体だけ（MODEL_KINDS）
        "model_kind": "checkpoints",
        # Text Encoder を別に選ぶか
        "needs_components": False,
        "default_vae": "",
        "default_text_encoder": "",
        # ClipSkip を使えるか（CLIP の Text Encoder を使うモデルだけ。Anima は Qwen なので意味がない）
        "clip_skip": True,
        # 本体が DiT か（UNet でない）。Spectrum 高速化は、DiT では最初に本計算するステップを多めにする
        "dit": False,
        # プロファイルを初めて使うときの生成設定（以後は最後に使った値を画面側で覚える）
        "gen_defaults": {"sampler": "euler_ancestral", "scheduler": "normal", "cfg": 6, "steps": 25, "clipSkip": 1},
        # モデル置き場の中で、この系統をまとめるフォルダの名前（Lora\SDXL など。推測と入力例に使う）
        "folder": "SDXL",
        # Civitai から入れるときのサブフォルダ：使える語（この順に試す）と初期値
        "dl_placeholders": {"lora": ("base_model", "sub_type", "category"), "ckpt": ("base_model", "sub_type")},
        "dl_template": {"lora": "{base_model}/{sub_type}/{category}", "ckpt": "{base_model}/{sub_type}"},
        # 設定画面の保存先の見本（Civitai のベースモデル名, タグ）
        "dl_examples": {
            "lora": (("Illustrious", ("character",)), ("SDXL 1.0", ("concept",))),
            "ckpt": (("Illustrious", ()), ("SDXL 1.0", ())),
        },
        # LLM に伝えるモデル名と、プロンプトの書き方（prompt/llm.py の FORMAT_RULE の名前）
        "llm_name": "SDXL / Illustrious",
        "prompt_style": "tags",
        # この系統を見分ける手がかり（下の "anima" を参照）。SDXL は派生が多いので modellib 側の表で見る
        "base_model": None,
    },
    "anima": {
        "label": "Anima",
        "comfy_workflow": "anima",
        "forge_preset": "anima",
        "forge_shift": None,
        "model_kind": "diffusion_models",
        "needs_components": True,
        "default_vae": "qwen_image_vae.safetensors",
        "default_text_encoder": "qwen_3_06b_base.safetensors",
        "clip_skip": False,
        "dit": True,
        "gen_defaults": {"sampler": "er_sde", "scheduler": "simple", "cfg": 4, "steps": 28},
        "folder": "Anima",
        "dl_placeholders": {"lora": ("base_model", "category"), "ckpt": ("base_model",)},
        "dl_template": {"lora": "{base_model}/{category}", "ckpt": "{base_model}"},
        "dl_examples": {"lora": (("Anima", ("character",)),), "ckpt": (("Anima", ()),)},
        "llm_name": "Anima",
        "prompt_style": "tags_nat",
        # name: 台帳に書くベースモデル名 / civitai: Civitai での表記 / hints: 表記にこれを含めばこの系統（小文字）
        # tensors: safetensors のヘッダにこれを含むキーがあればこの系統
        "base_model": {
            "name": "Anima",
            "civitai": ("Anima",),
            "hints": ("anima",),
            "tensors": ("llm_adapter", "adaln_modulation_self_attn"),
        },
    },
    # 初期値は蒸留版（Turbo）に合わせている。CFG 1 ではネガティブは効かない
    "krea2": {
        "label": "Krea 2",
        "comfy_workflow": "krea2",
        "forge_preset": "krea",
        # 送らないと API の初期値 3.5 が使われ、ノイズの配分がモデルに合わない（ComfyUI はモデル側の 1.15 を使う）
        "forge_shift": 1.15,
        "model_kind": "diffusion_models",
        "needs_components": True,
        "default_vae": "qwen_image_vae.safetensors",
        "default_text_encoder": "qwen3vl_4b_fp8_scaled.safetensors",
        "clip_skip": False,
        "dit": True,
        "gen_defaults": {"sampler": "euler", "scheduler": "simple", "cfg": 1, "steps": 8},
        "folder": "Krea2",
        "dl_placeholders": {"lora": ("base_model", "category"), "ckpt": ("base_model",)},
        "dl_template": {"lora": "{base_model}/{category}", "ckpt": "{base_model}"},
        "dl_examples": {"lora": (("Krea 2", ("style",)),), "ckpt": (("Krea 2 Turbo", ()),)},
        "llm_name": "Krea 2",
        "prompt_style": "nat",
        "base_model": {
            "name": "Krea 2",
            "civitai": ("Krea 2", "Krea 2 Turbo"),
            "hints": ("krea 2", "krea2", "krea-2", "krea_2"),
            # 本体と LoRA で書き方が違う（ComfyUI 形式・kohya 形式・diffusers 形式）
            "tensors": ("txtfusion.", "text_fusion.", ".attn.wk.", "_attn_wk.", ".attn.to_gate."),
        },
    },
}
# 系統を書いていない古いデータ（シートなど）と、設定がないときに使うプロファイル
DEFAULT_PROFILE = "sdxl"
# モデル本体の種類 → models/ の下のフォルダと、StabilityMatrix などでの置き場所の候補（先にあるものを使う）
MODEL_KINDS = {
    "checkpoints": {"dir": "StableDiffusion", "search": ("StableDiffusion",), "search_sub": ("StableDiffusion",)},
    "diffusion_models": {
        "dir": "DiffusionModels",
        "search": ("DiffusionModels", "diffusion_models"),
        "search_sub": ("DiffusionModels", "StableDiffusion"),
    },
}


def profile_def(pid: str | None) -> dict:
    """プロファイルの定義（知らない名前なら既定のもの）"""
    return PROFILE_DEFS.get(pid or DEFAULT_PROFILE) or PROFILE_DEFS[DEFAULT_PROFILE]


def profile_dir_keys(pid: str) -> tuple[str, ...]:
    """そのプロファイルで設定するフォルダの項目（Text Encoder は別に選ぶ系統だけ）"""
    return tuple(k for k in DIR_KEYS if k != "text_encoder_dir" or PROFILE_DEFS[pid]["needs_components"])


def profile_defs_ui() -> list[dict]:
    """画面（設定・初回セットアップ）がプロファイルごとの欄を組み立てるための情報"""
    return [
        {
            "id": pid,
            "label": d["label"],
            "model_kind": d["model_kind"],
            "folder": d["folder"],
            "dir_keys": list(profile_dir_keys(pid)),
            "dl_placeholders": {k: list(v) for k, v in d["dl_placeholders"].items()},
        }
        for pid, d in PROFILE_DEFS.items()
    ]


def base_model_hints() -> list[dict]:
    """プロファイルの定義に書いたベースモデルの手がかり（modellib の判定で使う）"""
    return [d["base_model"] for d in PROFILE_DEFS.values() if d["base_model"]]


def _models_sibling(path: str, name: str) -> str:
    """…\\Models\\StableDiffusion\\SDXL のようなパスから、同じ Models の下の <name> フォルダを推測する（StabilityMatrix の並び）"""
    p = Path(path) if path else None
    while p is not None and p.name and p.name.lower() != "models":
        p = p.parent if p.parent != p else None
    return str(p / name) if p is not None and p.name else ""


def clamp_int(v, default: int, lo: int, hi: int) -> int:
    try:
        return max(lo, min(int(v), hi))
    except (TypeError, ValueError):
        return default


# Civitai のダウンロード先の並びの共通の初期値（プロファイル別は PROFILE_DEFS の dl_template）
DL_TEMPLATE_DEFAULT = {"lora": "{base_model}/{sub_type}/{category}", "ckpt": "{base_model}/{sub_type}"}
_DL_PH_RE = re.compile(r"\{([^{}\\/]+)\}")


def dl_placeholders(pid: str | None, kind: str) -> tuple[str, ...]:
    """そのプロファイル・種別で使える語（pid 未指定時は既定のプロファイル相当。警告・自動推測・旧設定引き継ぎで共通利用）"""
    return profile_def(pid)["dl_placeholders"].get(kind, ())


def clean_dl_template(v) -> str:
    """区切りを / にそろえ、前後の / と空の階層を除く"""
    if not isinstance(v, str):
        return ""
    return "/".join(seg.strip() for seg in re.split(r"[\\/]+", v) if seg.strip())


def _strip_disallowed_dl_segs(template: str, allowed: tuple[str, ...]) -> str:
    """旧設定引き継ぎ用：そのプロファイル・種別で使えない語を含む階層を除く"""
    ok = set(allowed)
    return "/".join(s for s in re.split(r"[\\/]+", template) if s.strip() and all(n in ok for n in _DL_PH_RE.findall(s)))


def dl_template_profile_cfg(pid: str, src: dict, legacy: dict | None = None) -> dict:
    """プロファイルごとの Civitai ダウンロード先サブフォルダの並び"""
    defaults = PROFILE_DEFS[pid]["dl_template"] if pid in PROFILE_DEFS else DL_TEMPLATE_DEFAULT
    raw = src.get("dl_template") if isinstance(src.get("dl_template"), dict) else None
    if raw is not None:
        out = {k: clean_dl_template(raw.get(k, d)) for k, d in defaults.items()}
    elif isinstance(legacy, dict):
        out = {}
        for k, d in defaults.items():
            if k not in legacy:
                out[k] = d
                continue
            v = clean_dl_template(legacy.get(k))
            # 旧初期値のままならプロファイル別の初期値を使う。独自設定は使えない語の階層だけ除く
            out[k] = d if v == DL_TEMPLATE_DEFAULT.get(k) else _strip_disallowed_dl_segs(v, dl_placeholders(pid, k))
    else:
        out = dict(defaults)
    return {"dl_template": out}


def tag_profile_cfg(src: dict) -> dict:
    """プロファイルごとのタグ補完の設定（確定時の書き方）。ON/OFF は画面側のボタン"""
    st = src.get("tag_style") if isinstance(src.get("tag_style"), dict) else {}
    return {
        "tag_style": {"underscore": bool(st.get("underscore", False)), "escape": bool(st.get("escape", True))},
    }


def _normalize_cfg(cfg: dict) -> dict:
    """旧形式 config.json との後方互換を保ちつつ、バックエンド・固定プロファイル（PROFILE_DEFS）を整える"""
    cfg.setdefault("comfy", "http://127.0.0.1:8188")
    cfg.setdefault("forge", DEFAULT_FORGE)
    cfg.setdefault("ollama", "http://127.0.0.1:11434")
    cfg.setdefault("host", "127.0.0.1")
    cfg.setdefault("port", 7870)
    cfg.setdefault("output_dir", "")
    cfg.setdefault("temp_dir", "")
    cfg.setdefault("wildcards_dir", "")
    # 保存する画像のフォルダ名・ファイル名の書き方（savename.py）。フォルダ名は空欄なら出力フォルダの直下
    if not isinstance(cfg.get("save_dir_pattern"), str):
        cfg["save_dir_pattern"] = "[date]"
    if not (cfg.get("save_name_pattern") or "").strip():
        cfg["save_name_pattern"] = "[number]-[seed]"
    cfg.setdefault("adetailer_dir", "")
    cfg.setdefault("civitai_api_key", "")
    # 旧形式の共通 civitai_dl_template があれば、未設定のプロファイルへ引き継ぐ
    legacy_dl_tpl = cfg.pop("civitai_dl_template", None)
    if not isinstance(legacy_dl_tpl, dict):
        legacy_dl_tpl = None
    if cfg.get("backend") not in ("comfy", "forge"):
        cfg["backend"] = "comfy"
    cfg["auto_vram"] = bool(cfg.get("auto_vram", False))
    cfg["llm_enabled"] = bool(cfg.get("llm_enabled", True))
    # LLM の詳細設定（LLM タブ：機能ごとのプリセット・温度・システムプロンプト）を使うか。画面には出さず config.json で切り替える
    cfg["llm_advanced"] = bool(cfg.get("llm_advanced", False))
    cfg["update_check"] = bool(cfg.get("update_check", True))
    # 起動したらブラウザで画面を開く
    cfg["open_browser"] = bool(cfg.get("open_browser", True))
    cfg["trash_keep_days"] = clamp_int(cfg.get("trash_keep_days"), 0, 0, 3650)
    if cfg.get("temp_on_start") not in ("delete", "trash"):
        cfg["temp_on_start"] = "delete"
    cfg["auto_vram_ollama"] = bool(cfg.get("auto_vram_ollama", True))
    # LLM を使い終わってから Ollama がモデルを置いておく時間（"" は Ollama の既定 = 5分）
    if cfg.get("llm_keep_alive") not in ("", "0", "1m", "5m", "30m"):
        cfg["llm_keep_alive"] = ""
    try:
        margin = float(cfg.get("auto_vram_margin_gb", 2.0))
    except (TypeError, ValueError):
        margin = 2.0
    cfg["auto_vram_margin_gb"] = round(max(0.0, min(margin, 32.0)), 2)
    _normalize_engines(cfg)
    # Danbooru タグ補完（全体の設定）
    cfg.pop("tag_db", None)  # 旧設定（DB のパス）。今は使わない
    cfg["tag_min_count"] = clamp_int(cfg.get("tag_min_count"), tagdb.DEFAULT_MIN_COUNT, 1, 100000)
    cats = cfg.get("tag_categories")
    cfg["tag_categories"] = [c for c in tagdb.CATEGORIES if c in cats] if isinstance(cats, list) else list(tagdb.CATEGORIES)

    legacy = cfg.get("models") or {}
    raw_profiles = cfg.get("profiles") if isinstance(cfg.get("profiles"), dict) else {}
    profiles = {}
    for pid, meta in PROFILE_DEFS.items():
        src = raw_profiles.get(pid) if isinstance(raw_profiles.get(pid), dict) else {}
        ck_default = legacy.get("checkpoint_dir", "") if pid == DEFAULT_PROFILE else ""
        lo_default = legacy.get("lora_dir", "") if pid == DEFAULT_PROFILE else ""
        ck_dir = str(src.get("checkpoint_dir", ck_default) or "").strip()
        profiles[pid] = {
            "label": meta["label"],
            "checkpoint_dir": ck_dir,
            "lora_dir": str(src.get("lora_dir", lo_default) or "").strip(),
            # VAE・Text Encoder の候補はフォルダから読む（未設定なら Models\VAE / Models\TextEncoders を推測）
            "vae_dir": str(src.get("vae_dir") or _models_sibling(ck_dir, "VAE")).strip(),
            "text_encoder_dir": str(src.get("text_encoder_dir") or _models_sibling(ck_dir, "TextEncoders")).strip()
            if meta["needs_components"] else "",
            # VAE はどのプロファイルでも選べる（空 = 自動・雛形の標準）。Text Encoder は needs_components の系統だけ
            "vae": str(src.get("vae", meta["default_vae"]) or "").strip(),
            "text_encoder": str(src.get("text_encoder", meta["default_text_encoder"]) or "").strip()
            if meta["needs_components"]
            else "",
            "comfy_workflow": str(src.get("comfy_workflow") or meta["comfy_workflow"]).strip(),
            "forge_preset": meta["forge_preset"],
            **tag_profile_cfg(src),
            **dl_template_profile_cfg(pid, src, legacy_dl_tpl),
        }
    cfg["profiles"] = profiles

    if cfg.get("profile") not in cfg["profiles"]:
        cfg["profile"] = DEFAULT_PROFILE
    cur = cfg["profiles"][cfg["profile"]]
    cfg["models"] = {"checkpoint_dir": cur.get("checkpoint_dir", ""), "lora_dir": cur.get("lora_dir", "")}
    return cfg


def _normalize_engines(cfg: dict):
    """バックエンドを使うか（URL とは別に持つ）と、PrismUI が入れて起動を管理するエンジンの設定（docs/engine-install.md 8 章）"""
    be = cfg.get("backends_enabled") if isinstance(cfg.get("backends_enabled"), dict) else {}
    enabled = {k: bool(be.get(k, True)) for k in ENGINE_IDS}
    if not any(enabled.values()):   # 両方は切れない
        enabled["comfy"] = True
    cfg["backends_enabled"] = enabled
    if not enabled.get(cfg["backend"]):
        cfg["backend"] = next(k for k in ENGINE_IDS if enabled[k])
    raw = cfg.get("engines") if isinstance(cfg.get("engines"), dict) else {}
    engines = {}
    for eid in ENGINE_IDS:
        src = raw.get(eid) if isinstance(raw.get(eid), dict) else {}
        args = src.get("args") if isinstance(src.get("args"), list) else []
        engines[eid] = {
            "managed": bool(src.get("managed", False)),
            "port": clamp_int(src.get("port"), DEFAULT_ENGINE_PORT[eid], 1024, 65535),
            "args": [str(a) for a in args if str(a).strip()],
        }
        # 管理しているエンジンは、ポートから URL を決める（URL を直接書き換えさせない）
        if engines[eid]["managed"]:
            cfg[eid] = f"http://127.0.0.1:{engines[eid]['port']}"
    cfg["engines"] = engines
    # PrismUI の起動時・バックエンドの切り替え時に、今のバックエンドのエンジンを起動する（docs/engine-install.md 14・15 章）
    cfg["engines_autostart"] = bool(cfg.get("engines_autostart", True))
    # PrismUI からエンジンを入れる入口を出すか（画面に出さない実験的機能のフラグ。既定はオフ）。
    # オフでも、すでに入れたエンジンの起動・停止・アンインストールは今までどおり使える
    cfg["engine_install"] = bool(cfg.get("engine_install", False))


def backend_enabled(bid: str) -> bool:
    return bool((CFG.get("backends_enabled") or {}).get(bid, True))


# ---------- models/ の下のフォルダは PrismUI フォルダからの相対パスで保存する ----------
# PrismUI フォルダを動かしてもモデルのフォルダが付いてくるように。読むときは絶対パスに戻す
def _abs_path(v):
    s = str(v or "").strip()
    if not s or Path(s).is_absolute():
        return v
    return str((ROOT / s).resolve())


def _rel_path(v):
    s = str(v or "").strip()
    if not s:
        return v
    try:
        rel = Path(s).resolve().relative_to(MODELS_DIR.resolve())
    except (OSError, ValueError):
        return v
    return str(Path("models") / rel)


def _map_dirs(cfg: dict, fn):
    for prof in (cfg.get("profiles") or {}).values():
        if isinstance(prof, dict):
            for k in DIR_KEYS:
                if k in prof:
                    prof[k] = fn(prof[k])
    if "adetailer_dir" in cfg:
        cfg["adetailer_dir"] = fn(cfg["adetailer_dir"])
    old = cfg.get("models")   # 旧形式の互換フィールド（今のプロファイルの写し）
    if isinstance(old, dict):
        for k in ("checkpoint_dir", "lora_dir"):
            if k in old:
                old[k] = fn(old[k])
    return cfg


OLD_OUTPUT_DIR = ROOT.parent / "outputs"
OLD_WILDCARDS_DIR = ROOT.parent / "wildcards"
DEFAULT_WILDCARDS_DIR = USERDATA_DIR / "wildcards"
WILDCARD_EXTS = (".txt", ".yaml", ".yml")


def has_wildcards(d: Path) -> bool:
    """フォルダにワイルドカードのファイル（txt / yaml）が1つでもあるか"""
    try:
        return d.is_dir() and any(p.suffix.lower() in WILDCARD_EXTS for p in d.rglob("*") if p.is_file())
    except OSError:
        return False


def _pin_old_folders(cfg: dict) -> bool:
    """v1.1.2 までは、保存先とワイルドカードが空欄だと PrismUI フォルダの隣（../outputs・../wildcards）を使っていた。
    ワイルドカードの既定を userdata/wildcards に変えたので、すでに使っている人は今の場所を設定に書いて引き継ぐ。
    ファイルは動かさない。書き換えたら True"""
    changed = False
    if not (cfg.get("output_dir") or "").strip():
        cfg["output_dir"] = str(OLD_OUTPUT_DIR)
        changed = True
    if not (cfg.get("wildcards_dir") or "").strip() and has_wildcards(OLD_WILDCARDS_DIR):
        cfg["wildcards_dir"] = str(OLD_WILDCARDS_DIR)
        changed = True
    return changed


def _load_cfg() -> dict:
    """userdata/config.json を読み込む。無ければ config.example.json（または既定値）から自動作成する"""
    USERDATA_DIR.mkdir(parents=True, exist_ok=True)
    if CFG_PATH.is_file():
        cfg = _normalize_cfg(_map_dirs(json.loads(CFG_PATH.read_text(encoding="utf-8")), _abs_path))
        if _pin_old_folders(cfg):
            atomic_write_json(CFG_PATH, _map_dirs(copy.deepcopy(cfg), _rel_path))
        return cfg
    base = json.loads(CFG_EXAMPLE_PATH.read_text(encoding="utf-8")) if CFG_EXAMPLE_PATH.is_file() else {}
    cfg = _normalize_cfg(base)
    atomic_write_json(CFG_PATH, cfg)
    return cfg


CFG = _load_cfg()


def save_cfg():
    cur = CFG["profiles"][CFG["profile"]]
    CFG["models"] = {"checkpoint_dir": cur.get("checkpoint_dir", ""), "lora_dir": cur.get("lora_dir", "")}
    atomic_write_json(CFG_PATH, _map_dirs(copy.deepcopy(CFG), _rel_path))


# 設定は画面から書き換えられるので、毎回 CFG から読む
def civitai_api_key() -> str:
    return (os.environ.get("CIVITAI_API_KEY") or CFG.get("civitai_api_key") or "").strip()
def comfy_url():
    return (CFG.get("comfy") or "").rstrip("/")


def forge_url():
    return (CFG.get("forge") or "").rstrip("/")


def ollama():
    return (CFG.get("ollama") or "").rstrip("/")


def llm_enabled() -> bool:
    """LLM 機能（Ollama）を使うか。使わないなら画面から LLM の入口を消し、Ollama にも問い合わせない"""
    return bool(CFG.get("llm_enabled", True))


def llm_advanced() -> bool:
    """LLM の詳細設定を使うか。オフなら LLM タブを隠し、機能ごとの既定（温度・システムプロンプト）と共通のモデル・考える設定で動かす"""
    return bool(CFG.get("llm_advanced", False))


def active_profile_id() -> str:
    pid = CFG.get("profile")
    if pid in CFG["profiles"]:
        return pid
    return next(iter(CFG["profiles"]))


def get_profile(pid: str | None = None) -> tuple[str, dict]:
    key = pid or active_profile_id()
    if key not in CFG["profiles"]:
        raise HTTPException(400, tr("server.common.unknownProfile", name=key))
    return key, CFG["profiles"][key]


def output_root():
    return Path(CFG.get("output_dir") or OLD_OUTPUT_DIR)


def temp_root():
    d = (CFG.get("temp_dir") or "").strip()
    return Path(d) if d else (output_root() / "_temp")


def wildcard_root():
    return Path(CFG.get("wildcards_dir") or DEFAULT_WILDCARDS_DIR)


def wildcards_cfg_value(raw: str) -> str:
    """設定に書くワイルドカードのフォルダ。既定（userdata/wildcards）なら空欄にして、
    PrismUI フォルダを動かしても付いてくるようにする"""
    s = (raw or "").strip().strip('"')
    if not s:
        return ""
    try:
        if Path(s).resolve() == DEFAULT_WILDCARDS_DIR.resolve():
            return ""
    except OSError:
        pass
    return s


def ensure_wildcard_root():
    """既定（userdata/wildcards）を選んだのにまだ無ければ作る。自分で指定したフォルダは作らない（打ち間違いで作らないように）"""
    if not (CFG.get("wildcards_dir") or "").strip():
        DEFAULT_WILDCARDS_DIR.mkdir(parents=True, exist_ok=True)


def pstore(profile: str | None = None):
    USERDATA_DIR.mkdir(parents=True, exist_ok=True)
    return pexp.Store(DICT_PATH, wildcard_root(), SHEET_PATH, profile=profile)


pexp.use_sheet_file(SHEET_PATH)   # シートがないときの % はただの文字（promptexpand.sheets_on）


def _guess_model_subdirs(subs: tuple[str, ...]) -> list[Path]:
    """各プロファイルのチェックポイントフォルダから、同じ Models の下にある subs のフォルダを推測する（あるものだけ・重複なし）"""
    found: list[Path] = []
    seen: set[str] = set()
    for prof in CFG.get("profiles", {}).values():
        for sub in subs:
            s = _models_sibling(prof.get("checkpoint_dir", ""), sub)
            cand = Path(s) if s else None
            if cand is None or not cand.is_dir():
                continue
            key = str(cand.resolve()).lower()
            if key not in seen:
                seen.add(key)
                found.append(cand)
    return found


def adetailer_dirs() -> list[Path]:
    """検出モデルを探すフォルダ（明示設定優先、空欄なら Models 配下を推測）"""
    explicit = (CFG.get("adetailer_dir") or "").strip()
    if explicit:
        p = Path(explicit)
        return [p] if p.is_dir() else []
    return _guess_model_subdirs(("AfterDetailer", "afterdetailer", "Adetailer", "adetailer", "Ultralytics", "ultralytics"))


def sam_dirs() -> list[Path]:
    """SAM モデルを探す利用者のフォルダ（ADetailer の明示設定 + Models 配下の推測）。ダウンロード先の .cache/sam は gen/detector.py の list_sam_models が足す"""
    dirs: list[Path] = []
    explicit = (CFG.get("adetailer_dir") or "").strip()
    if explicit and Path(explicit).is_dir():
        dirs.append(Path(explicit))
    seen = {str(d.resolve()).lower() for d in dirs}
    for d in _guess_model_subdirs(("SAM", "sams", "Sam", "AfterDetailer", "Adetailer", "Ultralytics")):
        if str(d.resolve()).lower() not in seen:
            dirs.append(d)
    return dirs


# ---------- プリセット（プロンプト全体を名前で保存。呼び出すと置き換え） ----------
def load_presets():
    try:
        return json.loads(PRESET_PATH.read_text(encoding="utf-8")).get("presets", [])
    except Exception:
        return []


def save_presets(items):
    items = sorted(items, key=lambda x: x["name"].lower())
    atomic_write_json(PRESET_PATH, {"presets": items})


def workflow_names() -> list[str]:
    """使えるワークフロー雛形の名前（利用者の分と同梱の分を合わせる）"""
    names = set()
    for d in WORKFLOW_DIRS:
        if d.is_dir():
            names.update(p.stem for p in d.glob("*.json") if p.is_file())
    return sorted(names)
