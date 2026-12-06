"""Spectrum（モデルの出力を予測して一部のステップの計算を省く高速化）の設定を、両バックエンド共通の形で扱う。

画面から来る設定（共通の形）:
  {"enabled": bool, "w", "m", "lam", "window_size", "flex_window", "warmup_steps", "stop"}
  stop は「全体の何割まで予測を使うか」（0〜1）。Forge はそのまま、ComfyUI はステップ番号に直して渡す。

- Forge Neo: 組み込みスクリプト「Spectrum Integrated」を alwayson_scripts で使う
- ComfyUI: カスタムノード SpectrumSDXL（ComfyUI-Spectrum-sdxl）を KSampler の手前に挟む
"""

# ComfyUI 側で使うノード。本家に cond/uncond 分割時の修正が入るまでは、修正済みのフォークを案内する
COMFY_NODE = "SpectrumSDXL"
COMFY_NODE_URL = "https://github.com/fonx-fon/ComfyUI-Spectrum-sdxl"
FORGE_SCRIPT = "Spectrum Integrated"

DEFAULTS = {
    "w": 0.3,
    "m": 3,
    "lam": 0.1,
    "window_size": 2,
    "flex_window": 0.25,
    "warmup_steps": 6,
    "stop": 0.9,
}

# (最小, 最大, 型)。Forge のスライダーと ComfyUI ノードの範囲の共通部分
_RANGES = {
    "w": (0.0, 1.0, float),
    "m": (1, 8, int),
    "lam": (0.0, 2.0, float),
    "window_size": (1, 10, int),
    "flex_window": (0.0, 2.0, float),
    "warmup_steps": (0, 20, int),
    "stop": (0.0, 1.0, float),
}

# ComfyUI ノードの steps 入力の下限
_COMFY_MIN_STEPS = 10


def normalize(raw) -> dict | None:
    """画面からの設定を範囲内に収める。使わない（OFF・不正）ときは None"""
    if not isinstance(raw, dict) or not raw.get("enabled"):
        return None
    out = {}
    for key, (lo, hi, typ) in _RANGES.items():
        try:
            v = typ(raw.get(key, DEFAULTS[key]))
        except (TypeError, ValueError):
            v = DEFAULTS[key]
        out[key] = max(lo, min(hi, v))
    return out


def applies(spec: dict | None, steps) -> bool:
    """このステップ数で Spectrum を掛ける意味があるか（warmup だけで終わるなら掛けない）"""
    if not spec:
        return False
    try:
        steps = int(steps or 0)
    except (TypeError, ValueError):
        return False
    return steps >= spec["warmup_steps"] + 3


def comfy_inputs(spec: dict, steps: int) -> dict | None:
    """SpectrumSDXL ノードの入力（model 以外）。掛けないときは None"""
    if not applies(spec, steps) or steps < _COMFY_MIN_STEPS:
        return None
    return {
        "w": spec["w"],
        "m": spec["m"],
        "lam": spec["lam"],
        "window_size": spec["window_size"],
        "flex_window": spec["flex_window"],
        "warmup_steps": spec["warmup_steps"],
        # ノードは「このステップ番号から先は本計算」。全体の割合からステップ番号に直す
        "stop_caching_step": max(1, min(100, round(steps * spec["stop"]))),
        "steps": min(500, steps),
    }


def forge_args(spec: dict, steps) -> list | None:
    """Spectrum Integrated の alwayson_scripts 引数。掛けないときは None"""
    if not applies(spec, steps):
        return None
    return [
        True,
        spec["w"],
        spec["m"],
        spec["lam"],
        spec["window_size"],
        spec["flex_window"],
        spec["warmup_steps"],
        spec["stop"],
    ]


# 画像に残す文字情報のキー（Forge の Spectrum Integrated と同じ名前。Forge で読み込んでも復元できる）
INFOTEXT_KEYS = {
    "w": "spec_w",
    "m": "spec_m",
    "lam": "spec_lam",
    "window_size": "spec_window_size",
    "flex_window": "spec_flex_window",
    "warmup_steps": "spec_warmup_steps",
    "stop": "spec_stop_caching_step",
}


def infotext_pairs(spec) -> list[tuple[str, object]]:
    if not isinstance(spec, dict):
        return []
    out = []
    for key, name in INFOTEXT_KEYS.items():
        v = spec.get(key)
        if v is None:
            continue
        out.append((name, int(v) if isinstance(v, float) and v.is_integer() else v))
    return out


def from_infotext(settings: dict) -> dict | None:
    """画像の文字情報から設定を戻す。キーが無ければ None"""
    if not any(name in settings for name in INFOTEXT_KEYS.values()):
        return None
    raw = {"enabled": True}
    for key, name in INFOTEXT_KEYS.items():
        if name in settings:
            raw[key] = settings[name]
    spec = normalize(raw)
    return {"enabled": True, **spec} if spec else None
