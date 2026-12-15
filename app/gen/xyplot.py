"""X/Y/Z Plot（グリッド比較生成）の計画作成・パラメータ適用・ラベル付きグリッド画像合成。

ComfyUI / Forge Neo どちらのバックエンドでも拡張ノードなしで動作する共通モジュール。
"""
from __future__ import annotations

import math
import re
from functools import lru_cache
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont

from backends.mapping import A1111_SAMPLER, A1111_SCHED
from gen.workflow import LORA_RE
from prompt import promptexpand as pexp
from core.i18n import tr

MAX_CELLS = 100

AXIS_LABELS: dict[str, str] = {
    "none": "server.xyplot.axisNone",
    "prompt_sr": "server.xyplot.axisPromptSr",
    "prompt_add": "server.xyplot.axisPromptAdd",
    "cfg": "server.xyplot.axisCfg",
    "steps": "server.xyplot.axisSteps",
    "seed": "server.xyplot.axisSeed",
    "sampler": "server.xyplot.axisSampler",
    "scheduler": "server.xyplot.axisScheduler",
    "checkpoint": "server.xyplot.axisCheckpoint",
    "vae": "server.xyplot.axisVae",
    "denoise": "server.xyplot.axisDenoise",
    "lora_weight": "server.xyplot.axisLoraWeight",
    "backend": "server.xyplot.axisBackend",
    "clip_skip": "server.xyplot.axisClipSkip",
    "wildcard": "server.xyplot.axisWildcard",
}

# 実行ループの外側優先度（値が小さいほど外側にしてロード・VRAM切替回数を最小化）
AXIS_WEIGHT: dict[str, int] = {
    "backend": 0,
    "checkpoint": 1,
    "vae": 2,
}

NUMERIC_TYPES = {"cfg", "steps", "seed", "denoise", "lora_weight", "clip_skip"}
INT_TYPES = {"steps", "seed", "clip_skip"}
CLIP_SKIP_RANGE = (1, 12)

# 範囲記法: "4-8 (+1)" / "0.2-0.8 (+0.2)" / "4-10 [4]"
_RANGE_STEP_RE = re.compile(
    r"^\s*([+-]?\d+(?:\.\d+)?)\s*-\s*([+-]?\d+(?:\.\d+)?)\s*\(\s*\+?([0-9]+(?:\.[0-9]+)?)\s*\)\s*$"
)
_RANGE_CNT_RE = re.compile(
    r"^\s*([+-]?\d+(?:\.\d+)?)\s*-\s*([+-]?\d+(?:\.\d+)?)\s*\[\s*(\d+)\s*\]\s*$"
)
_SEED_PLUS_RE = re.compile(r"^\s*\+(\d+)\s*$")


def _fmt_num(v: float, is_int: bool) -> str:
    if is_int:
        return str(int(round(v)))
    r = round(v, 4)
    if float(r).is_integer():
        return str(int(r))
    return f"{r:g}"


def _short_stem(s: str) -> str:
    name = (s or "").replace("\\", "/").split("/")[-1]
    return re.sub(r"\.(safetensors|ckpt|pt|bin|gguf)$", "", name, flags=re.I)


def format_axis_value(axis_type: str, raw_val: Any, target: str = "") -> str:
    """グリッドのラベル表示用に値を短く見やすく整形する"""
    s = str(raw_val) if raw_val is not None else ""
    if axis_type == "backend":
        return {"comfy": "ComfyUI", "forge": "Forge Neo"}.get(s.lower(), s)
    if axis_type == "sampler":
        return A1111_SAMPLER.get(s, s)
    if axis_type == "scheduler":
        return A1111_SCHED.get(s, s)
    if axis_type in ("checkpoint", "vae"):
        return _short_stem(s) or tr("server.xyplot.auto")
    if axis_type == "prompt_sr":
        return s if s else tr("server.xyplot.removed")
    if axis_type == "prompt_add":
        return s if s else tr("server.xyplot.none")
    return s


def format_axis_title(axis_type: str, target: str = "") -> str:
    base = tr(AXIS_LABELS.get(axis_type, axis_type))
    if axis_type == "lora_weight" and target:
        return f"LoRA({_short_stem(target)})"
    if axis_type == "wildcard" and target:
        return f"__{target}__"
    if axis_type == "prompt_sr" and target == "negative":
        return "Neg S/R"
    return base


def parse_axis_values(
    axis_type: str,
    raw: Any,
    *,
    base_seed: int = 0,
) -> list[str]:
    """軸の入力値（文字列 or リスト）を値のリストへ展開する"""
    if not axis_type or axis_type == "none":
        return []

    if axis_type == "wildcard":
        # ワイルドカードの行はカンマを含むことが多いので、改行だけで区切る（空の行は使わない）
        lines = raw if isinstance(raw, list) else str(raw or "").splitlines()
        return [str(x).strip() for x in lines if str(x).strip()]

    if isinstance(raw, list):
        tokens = [str(x).strip() for x in raw if str(x).strip() != "" or axis_type in ("prompt_sr", "prompt_add", "vae")]
    else:
        text = str(raw or "").strip()
        if not text:
            return []
        # 改行が含まれる場合は改行区切り（Prompt S/R や Prompt 追記でカンマを使いたい場合）
        if "\n" in text:
            tokens = [line.strip() for line in text.splitlines() if line.strip() != "" or axis_type in ("prompt_sr", "prompt_add")]
        else:
            tokens = [t.strip() for t in text.split(",")]
            if axis_type not in ("prompt_sr", "prompt_add"):
                tokens = [t for t in tokens if t != ""]

    if axis_type not in NUMERIC_TYPES:
        # backend 正規化
        if axis_type == "backend":
            out = []
            for t in tokens:
                tl = t.lower()
                if tl in ("comfy", "comfyui"):
                    out.append("comfy")
                elif tl in ("forge", "forge neo", "forgeneo"):
                    out.append("forge")
                else:
                    raise ValueError(tr("server.xyplot.unsupportedBackend", t=t))
            return out
        return tokens

    is_int = axis_type in INT_TYPES
    out_vals: list[str] = []
    for tok in tokens:
        if not tok:
            continue
        if axis_type == "seed":
            m_plus = _SEED_PLUS_RE.match(tok)
            if m_plus:
                cnt = max(1, min(int(m_plus.group(1)), MAX_CELLS))
                for k in range(cnt):
                    out_vals.append(str(base_seed + k))
                continue
        m_step = _RANGE_STEP_RE.match(tok)
        if m_step:
            a, b, step = float(m_step.group(1)), float(m_step.group(2)), float(m_step.group(3))
            if step <= 0:
                raise ValueError(tr("server.xyplot.stepMustPositiveNumber", tok=tok))
            if b < a:
                step = -step
            cur = a
            guard = 0
            while (cur <= b + 1e-9 if step > 0 else cur >= b - 1e-9) and guard < MAX_CELLS + 1:
                out_vals.append(_fmt_num(cur, is_int))
                cur += step
                guard += 1
            continue
        m_cnt = _RANGE_CNT_RE.match(tok)
        if m_cnt:
            a, b, cnt = float(m_cnt.group(1)), float(m_cnt.group(2)), int(m_cnt.group(3))
            if cnt < 1 or cnt > MAX_CELLS:
                raise ValueError(tr("server.xyplot.countMustBetween1", MAX_CELLS=MAX_CELLS, tok=tok))
            if cnt == 1:
                out_vals.append(_fmt_num(a, is_int))
            else:
                for k in range(cnt):
                    v = a + (b - a) * k / (cnt - 1)
                    out_vals.append(_fmt_num(v, is_int))
            continue
        try:
            v = float(tok)
        except ValueError:
            raise ValueError(tr("server.xyplot.containsNonNumber", label=tr(AXIS_LABELS.get(axis_type, axis_type)), tok=tok))
        if is_int:
            out_vals.append(str(int(round(v))))
        else:
            out_vals.append(_fmt_num(v, False))

    return out_vals


def build_plan(xy_cfg: dict, *, base_seed: int = 0) -> dict:
    """X/Y/Z 設定からバリデーション済みの実行計画を作成する。

    返り値:
      {
        "axes": {"x": {...}, "y": {...}, "z": {...}},
        "dims": (nx, ny, nz),
        "total": int,
        "cells": [ { "x_idx", "y_idx", "z_idx", "overrides": [...] }, ... ],
      }
    """
    axes: dict[str, dict] = {}
    for key in ("x", "y", "z"):
        raw_ax = xy_cfg.get(key) or {}
        atype = str(raw_ax.get("type") or "none").strip().lower()
        if atype not in AXIS_LABELS:
            raise ValueError(tr("server.xyplot.invalidAxisType", axis=key.upper(), atype=atype))
        target = str(raw_ax.get("target") or "").strip()
        vals = parse_axis_values(atype, raw_ax.get("values"), base_seed=base_seed)
        if atype != "none" and not vals:
            raise ValueError(tr("server.xyplot.axisHasNoValues", axis=key.upper(), label=tr(AXIS_LABELS[atype])))
        if atype == "lora_weight" and not target:
            raise ValueError(tr("server.xyplot.chooseLoRAAxisLoRAWeight", axis=key.upper()))
        if atype == "wildcard" and not target:
            raise ValueError(tr("server.xyplot.chooseWildcard", axis=key.upper()))
        if atype == "clip_skip":
            lo, hi = CLIP_SKIP_RANGE
            bad = next((v for v in vals if not lo <= int(v) <= hi), None)
            if bad is not None:
                raise ValueError(tr("server.xyplot.clipSkipRange", axis=key.upper(), lo=lo, hi=hi, tok=bad))
        if atype == "prompt_sr" and len(vals) < 2:
            raise ValueError(tr("server.xyplot.axisPromptSRNeeds", axis=key.upper()))
        labels = [format_axis_value(atype, v, target) for v in vals]
        axes[key] = {
            "key": key,
            "type": atype,
            "target": target,
            "title": format_axis_title(atype, target),
            "values": vals,
            "labels": labels,
        }

    # 同じワイルドカードを 2 つの軸に使うと、どちらの行にするか決まらない
    wild_names = [axes[k]["target"] for k in ("x", "y", "z") if axes[k]["type"] == "wildcard"]
    dup = next((n for n in wild_names if wild_names.count(n) > 1), None)
    if dup:
        raise ValueError(tr("server.xyplot.sameWildcardTwice", name=dup))

    active_axes = [axes[k] for k in ("x", "y", "z") if axes[k]["type"] != "none"]
    if not active_axes:
        raise ValueError(tr("server.xyplot.setSomethingCompareXY"))

    nx = max(1, len(axes["x"]["values"]))
    ny = max(1, len(axes["y"]["values"]))
    nz = max(1, len(axes["z"]["values"]))
    total = nx * ny * nz
    if total > MAX_CELLS:
        raise ValueError(tr("server.xyplot.tooManyCombinationsImagesLimit", total=total, MAX_CELLS=MAX_CELLS))

    # 実行順の最適化: 重い軸（backend > checkpoint > vae > その他）を外側ループにする
    # 同優先度なら z -> y -> x の自然な順番
    natural = {"z": 0, "y": 1, "x": 2}
    loop_order = sorted(
        ("z", "y", "x"),
        key=lambda k: (AXIS_WEIGHT.get(axes[k]["type"], 10), natural[k]),
    )
    dim_map = {"x": nx, "y": ny, "z": nz}

    cells: list[dict] = []
    k0, k1, k2 = loop_order
    for i0 in range(dim_map[k0]):
        for i1 in range(dim_map[k1]):
            for i2 in range(dim_map[k2]):
                idx = {k0: i0, k1: i1, k2: i2}
                overrides = []
                for ak in ("x", "y", "z"):
                    ax = axes[ak]
                    if ax["type"] != "none":
                        vi = idx[ak]
                        overrides.append({
                            "axis": ak,
                            "type": ax["type"],
                            "target": ax["target"],
                            "value": ax["values"][vi],
                            "label": ax["labels"][vi],
                            "first_value": ax["values"][0],
                        })
                cells.append({
                    "x_idx": idx["x"],
                    "y_idx": idx["y"],
                    "z_idx": idx["z"],
                    "overrides": overrides,
                })

    return {
        "axes": axes,
        "dims": (nx, ny, nz),
        "total": total,
        "cells": cells,
    }


def expand_patterns(positive: str, negative: str, per_pattern: int, store) -> tuple[list[dict], list[str], bool]:
    """全パターン生成のパターン（ポジ × ネガ）→ (パターン, 警告, 上限を超えたか)。
    上限は X/Y/Z と同じ枚数（MAX_CELLS）を 1 パターンあたりの枚数で割ったもの"""
    limit = max(1, MAX_CELLS // max(1, per_pattern))
    pos, w1, over1 = pexp.expand_all(positive, store, limit)
    neg, w2, over2 = pexp.expand_all(negative, store, limit)
    pats = [
        {"positive": a["text"], "negative": b["text"], "label": " / ".join(x for x in (a["label"], b["label"]) if x)}
        for a in pos for b in neg
    ]
    over = over1 or over2 or len(pats) > limit
    return pats[:limit], w1 + [x for x in w2 if x not in w1], over


def build_pattern_plan(patterns: list[dict], seeds: list[int]) -> dict:
    """全パターン生成の計画（build_plan と同じ形）。X が各パターン、バッチ回数が 2 以上なら Y がシード。
    patterns は {"positive", "negative", "label"}。"pattern" 軸は画面の X/Y/Z からは選べない（AXIS_LABELS に入れない）"""
    total = len(patterns) * max(1, len(seeds))
    if total > MAX_CELLS:
        raise ValueError(tr("server.xyplot.tooManyCombinationsImagesLimit", total=total, MAX_CELLS=MAX_CELLS))
    def none_ax(k):
        return {"key": k, "type": "none", "target": "", "title": "", "values": [], "labels": []}

    x_labels = [p.get("label") or f"#{i + 1}" for i, p in enumerate(patterns)]
    axes = {
        "x": {"key": "x", "type": "pattern", "target": "", "title": tr("server.xyplot.axisPattern"),
              "values": [{"positive": p["positive"], "negative": p["negative"]} for p in patterns], "labels": x_labels},
        "y": none_ax("y"),
        "z": none_ax("z"),
    }
    if len(seeds) > 1:
        axes["y"] = {"key": "y", "type": "seed", "target": "", "title": format_axis_title("seed"),
                     "values": list(seeds), "labels": [str(v) for v in seeds]}
    nx, ny = len(patterns), (len(seeds) if len(seeds) > 1 else 1)
    cells = []
    for yi in range(ny):
        for xi in range(nx):
            overrides = []
            for k, vi in (("x", xi), ("y", yi)):
                ax = axes[k]
                if ax["type"] != "none":
                    overrides.append({"axis": k, "type": ax["type"], "target": "", "value": ax["values"][vi],
                                      "label": ax["labels"][vi], "first_value": ax["values"][0]})
            cells.append({"x_idx": xi, "y_idx": yi, "z_idx": 0, "overrides": overrides})
    return {"axes": axes, "dims": (nx, ny, 1), "total": nx * ny, "cells": cells}


def _replace_lora_weight(prompt: str, target_lora: str, weight: float) -> str:
    """プロンプト内の対象 LoRA の重みを差し替える（無ければ末尾に追記）"""
    target_norm = _short_stem(target_lora).lower()
    w_str = _fmt_num(weight, False)
    replaced = False

    def _sub(m: re.Match) -> str:
        nonlocal replaced
        name = m.group(1).strip()
        if _short_stem(name).lower() == target_norm or name.lower() == target_lora.lower():
            replaced = True
            return f"<lora:{name}:{w_str}>"
        return m.group(0)

    out = LORA_RE.sub(_sub, prompt or "")
    if not replaced:
        sep = ", " if out.strip() else ""
        out = f"{out.strip()}{sep}<lora:{_short_stem(target_lora)}:{w_str}>"
    return out


def apply_cell(
    base_submit: dict,
    base_saved: dict,
    base_i2i: dict,
    base_profile: dict,
    base_backend_id: str,
    cell: dict,
) -> tuple[dict, dict, dict, dict, str]:
    """1セル分のオーバーライドを適用した (submit_params, saved_params, i2i, profile, backend_id) を返す"""
    sp = dict(base_submit)
    sv = dict(base_saved)
    i2i = dict(base_i2i or {})
    prof = dict(base_profile or {})
    bid = base_backend_id

    for ov in cell["overrides"]:
        t = ov["type"]
        val = ov["value"]
        target = ov.get("target") or ""

        if t == "cfg":
            v = float(val)
            sp["cfg"] = v
            sv["cfg"] = v
        elif t == "steps":
            v = int(round(float(val)))
            sp["steps"] = v
            sv["steps"] = v
        elif t == "seed":
            v = int(round(float(val)))
            sp["seed"] = v
            sv["seed"] = v
        elif t == "sampler":
            sp["sampler_name"] = val
            sv["sampler_name"] = val
        elif t == "scheduler":
            sp["scheduler"] = val
            sv["scheduler"] = val
        elif t == "checkpoint":
            sp["checkpoint"] = val
            sv["checkpoint"] = val
        elif t == "vae":
            prof["vae"] = val
            sp["vae"] = val
            sv["vae"] = val
        elif t == "clip_skip":
            v = int(round(float(val)))
            sp["clip_skip"] = v
            sv["clip_skip"] = v
        elif t == "denoise":
            v = max(0.01, min(1.0, float(val)))
            i2i["denoise"] = v
            sv["denoise"] = v
        elif t == "backend":
            bid = val
            sv["backend"] = val
        elif t == "lora_weight":
            w = float(val)
            sp["positive"] = _replace_lora_weight(sp.get("positive", ""), target, w)
            sv["positive"] = sp["positive"]
        elif t == "prompt_sr":
            search = ov.get("first_value", "")
            if search and val != search:
                scope = target or "positive"
                if scope in ("positive", "both"):
                    sp["positive"] = (sp.get("positive") or "").replace(search, val)
                    sv["positive"] = sp["positive"]
                if scope in ("negative", "both"):
                    sp["negative"] = (sp.get("negative") or "").replace(search, val)
                    sv["negative"] = sp["negative"]
        elif t == "pattern":
            # 全パターン生成: 展開済みのプロンプトに差し替える（展開前のテンプレートは saved_params に残してある）
            for key in ("positive", "negative"):
                sp[key] = val.get(key, "")
                sv[key] = sp[key]
        elif t == "prompt_add":
            if val:
                cur = (sp.get("positive") or "").strip()
                sp["positive"] = f"{cur}, {val}" if cur else val
                sv["positive"] = sp["positive"]

    return sp, sv, i2i, prof, bid


def has_wildcard_axis(plan: dict) -> bool:
    return any(ax["type"] == "wildcard" for ax in plan["axes"].values())


def cell_pins(cell: dict) -> dict[str, str]:
    """セルのワイルドカード軸 → {名前: そのセルで使う行}。プロンプトを展開するときに渡す（apply_cell では何もしない）"""
    return {ov["target"]: ov["value"] for ov in cell["overrides"] if ov["type"] == "wildcard" and ov.get("target")}


def unused_wildcards(plan: dict, base_submit: dict, extra_texts: list[str], store, seed: int | None) -> list[str]:
    """ワイルドカード軸のうち、どのセルのプロンプトにも出てこない名前（全部同じ絵になる）。
    セルごとに、ほかの軸（Prompt 追記・S/R など）を当てたあとのプロンプトを、本番と同じ種で試しに展開して確かめる。
    全部の名前が見つかったらそこで止める（ふつうは最初のセルだけで終わる）"""
    names = {ax["target"] for ax in plan["axes"].values() if ax["type"] == "wildcard" and ax["target"]}
    found: set[str] = set()
    for cell in plan["cells"]:
        if names <= found:
            break
        sp, *_ = apply_cell(base_submit, {}, {}, {}, "", cell)
        pins = cell_pins(cell)
        for tx in [sp.get("positive") or "", sp.get("negative") or "", *extra_texts]:
            if pexp.has_dynamic(tx):
                rng = pexp.WildcardPins(pins, seed)
                pexp.expand(tx, store, rng)
                found |= rng.hits
    return sorted(names - found)


# ---------- ラベル付きグリッド画像合成（Pillow） ----------

_FONT_CANDIDATES = [
    Path("C:/Windows/Fonts/meiryo.ttc"),
    Path("C:/Windows/Fonts/YuGothM.ttc"),
    Path("C:/Windows/Fonts/YuGothB.ttc"),
    Path("C:/Windows/Fonts/msgothic.ttc"),
    Path("C:/Windows/Fonts/segoeui.ttf"),
    Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"),
    Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
]


@lru_cache(maxsize=16)
def _load_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for p in _FONT_CANDIDATES:
        if p.is_file():
            try:
                return ImageFont.truetype(str(p), size=size)
            except Exception:
                continue
    return ImageFont.load_default()


def _wrap_text(draw: ImageDraw.ImageDraw, text: str, font, max_w: int, max_lines: int = 3) -> list[str]:
    """文字幅に収まるように自動折り返し（日本語・英語両対応）"""
    s = (text or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not s:
        return [""]
    lines: list[str] = []
    for para in s.split("\n"):
        cur = ""
        for ch in para:
            test = cur + ch
            bbox = draw.textbbox((0, 0), test, font=font)
            if bbox[2] - bbox[0] <= max_w or not cur:
                cur = test
            else:
                lines.append(cur)
                cur = ch
                if len(lines) >= max_lines:
                    break
        if len(lines) >= max_lines:
            break
        if cur:
            lines.append(cur)
    if len(lines) > max_lines:
        lines = lines[:max_lines]
    if len(lines) == max_lines and len("".join(lines)) < len(s.replace("\n", "")):
        last = lines[-1]
        while last and draw.textbbox((0, 0), last + "…", font=font)[2] > max_w:
            last = last[:-1]
        lines[-1] = last + "…"
    return lines or [""]


def render_grid_image(
    grid_images: list[list[Image.Image | None]],
    *,
    x_labels: list[str],
    y_labels: list[str],
    x_title: str = "",
    y_title: str = "",
    z_banner: str = "",
    draw_legend: bool = True,
    gap: int = 8,
    wrap_single: bool = False,
) -> Image.Image:
    """2次元配列 grid_images[y][x] からラベル付き結合グリッド PNG 用 Image を生成する。

    wrap_single: X か Y のどちらか片方だけが並ぶ（1 列か 1 行の）とき、一列に並べず
    正方形に近い形に折り返す。各行の上にその行のマスの値を描く。
    """
    ny = len(grid_images)
    nx = len(grid_images[0]) if ny else 0
    if nx == 0 or ny == 0:
        raise ValueError(tr("server.xyplot.noImagesCompose"))

    # 基準セルサイズを決定（最初に見つかった実画像サイズ）
    cell_w, cell_h = 512, 512
    for row in grid_images:
        for im in row:
            if im is not None:
                cell_w, cell_h = im.size
                break
        else:
            continue
        break

    # セルサイズに応じてフォントサイズを自動スケール
    base_fs = max(16, min(42, int(min(cell_w, cell_h) * 0.036)))
    title_fs = int(base_fs * 1.15)
    font = _load_font(base_fs)
    font_title = _load_font(title_fs)

    dummy = ImageDraw.Draw(Image.new("RGB", (10, 10)))
    line_h = int(base_fs * 1.35)
    pad = max(12, int(base_fs * 0.6))

    # もう片方の軸を使っていないときだけ（1 値だけの軸があると、その値が描けなくなるため）
    if wrap_single and ((nx > 1 and ny == 1 and not y_title) or (ny > 1 and nx == 1 and not x_title)):
        if ny == 1:
            cells, labels, title = list(grid_images[0]), x_labels, x_title
        else:
            cells, labels, title = [row[0] for row in grid_images], y_labels, y_title
        return _render_wrapped(
            cells,
            labels=labels,
            title=title,
            z_banner=z_banner,
            draw_legend=draw_legend,
            gap=gap,
            cell_w=cell_w,
            cell_h=cell_h,
            font=font,
            font_title=font_title,
            title_fs=title_fs,
            line_h=line_h,
            pad=pad,
        )

    has_x = draw_legend and len(x_labels) > 0 and bool(x_title)
    has_y = draw_legend and len(y_labels) > 0 and bool(y_title)
    has_z = draw_legend and bool(z_banner)

    # X 軸ラベルの折り返しと高さ計算
    x_wrapped: list[list[str]] = []
    top_h = 0
    if has_x:
        max_x_w = max(80, cell_w - pad * 2)
        for lbl in x_labels:
            txt = f"{x_title}: {lbl}" if nx == 1 else lbl
            x_wrapped.append(_wrap_text(dummy, txt, font, max_x_w, max_lines=3))
        max_x_lines = max((len(ls) for ls in x_wrapped), default=1)
        x_title_extra = (line_h + 4) if nx > 1 else 0
        top_h = pad * 2 + x_title_extra + max_x_lines * line_h

    # Y 軸ラベルの折り返しと幅計算
    y_wrapped: list[list[str]] = []
    left_w = 0
    if has_y:
        target_y_w = max(140, min(int(cell_w * 0.45), 340))
        for lbl in y_labels:
            txt = f"{y_title}: {lbl}" if ny == 1 else lbl
            y_wrapped.append(_wrap_text(dummy, txt, font, target_y_w - pad * 2, max_lines=4))
        max_line_px = 0
        for ls in y_wrapped:
            for ln in ls:
                bb = dummy.textbbox((0, 0), ln, font=font)
                max_line_px = max(max_line_px, bb[2] - bb[0])
        if ny > 1 and y_title:
            bb = dummy.textbbox((0, 0), y_title, font=font)
            max_line_px = max(max_line_px, bb[2] - bb[0])
        left_w = max(100, min(target_y_w, max_line_px + pad * 2 + 8))

    # Y 軸の名前（左上）は左の列の幅で折り返す（LoRA のファイル名などで長いと左の端からはみ出していた）
    y_title_lines: list[str] = []
    if has_y and ny > 1 and y_title and has_x:
        y_title_lines = _wrap_text(dummy, y_title, font, max(40, left_w - pad), max_lines=3)
        top_h = max(top_h, pad + len(y_title_lines) * line_h + pad // 2)

    # Z バナー高さ
    z_h = (int(title_fs * 1.5) + pad) if has_z else 0

    margin = gap
    total_w = margin * 2 + left_w + nx * cell_w + max(0, nx - 1) * gap
    total_h = margin * 2 + z_h + top_h + ny * cell_h + max(0, ny - 1) * gap

    canvas = Image.new("RGB", (total_w, total_h), (248, 249, 251))
    draw = ImageDraw.Draw(canvas)

    # Z バナー
    if has_z:
        draw.rectangle([0, 0, total_w, z_h + margin], fill=(30, 34, 42))
        bb = draw.textbbox((0, 0), z_banner, font=font_title)
        tw, th = bb[2] - bb[0], bb[3] - bb[1]
        draw.text(
            ((total_w - tw) // 2, (z_h + margin - th) // 2),
            z_banner,
            fill=(242, 245, 250),
            font=font_title,
        )

    origin_x = margin + left_w
    origin_y = margin + z_h + top_h

    # X 軸ヘッダ描画
    if has_x:
        if nx > 1 and x_title:
            grid_span_w = nx * cell_w + (nx - 1) * gap
            # 列の幅の合計より長い名前は「…」で切る
            x_title_line = _wrap_text(dummy, x_title, font, grid_span_w, max_lines=1)[0]
            bb = draw.textbbox((0, 0), x_title_line, font=font)
            tw = bb[2] - bb[0]
            draw.text(
                (origin_x + (grid_span_w - tw) // 2, margin + z_h + pad // 2),
                x_title_line,
                fill=(100, 110, 125),
                font=font,
            )
        y_base = margin + z_h + pad + ((line_h + 4) if nx > 1 else 0)
        for xi, lines in enumerate(x_wrapped):
            cx = origin_x + xi * (cell_w + gap) + cell_w // 2
            block_h = len(lines) * line_h
            avail_h = top_h - (y_base - (margin + z_h)) - pad // 2
            ty = y_base + max(0, (avail_h - block_h) // 2)
            for li, ln in enumerate(lines):
                bb = draw.textbbox((0, 0), ln, font=font)
                lw = bb[2] - bb[0]
                draw.text((cx - lw // 2, ty + li * line_h), ln, fill=(24, 28, 36), font=font)

    # Y 軸ヘッダ描画
    if has_y:
        if y_title_lines:
            ty0 = origin_y - len(y_title_lines) * line_h - pad // 2
            for li, ln in enumerate(y_title_lines):
                bb = draw.textbbox((0, 0), ln, font=font)
                tw = bb[2] - bb[0]
                draw.text(
                    (margin + (left_w - tw) // 2, ty0 + li * line_h),
                    ln,
                    fill=(100, 110, 125),
                    font=font,
                )
        for yi, lines in enumerate(y_wrapped):
            cy = origin_y + yi * (cell_h + gap) + cell_h // 2
            block_h = len(lines) * line_h
            ty = cy - block_h // 2
            for li, ln in enumerate(lines):
                bb = draw.textbbox((0, 0), ln, font=font)
                lw = bb[2] - bb[0]
                draw.text((margin + (left_w - lw) // 2, ty + li * line_h), ln, fill=(24, 28, 36), font=font)

    # セル画像配置
    for yi in range(ny):
        for xi in range(nx):
            px = origin_x + xi * (cell_w + gap)
            py = origin_y + yi * (cell_h + gap)
            _paste_cell(canvas, draw, grid_images[yi][xi], px, py, cell_w, cell_h, font)

    return canvas


def _paste_cell(canvas: Image.Image, draw: ImageDraw.ImageDraw, im: Image.Image | None,
                px: int, py: int, cell_w: int, cell_h: int, font) -> None:
    """1 マス分の画像を貼る（未生成なら灰色の枠と「未生成」）"""
    if im is None:
        draw.rectangle([px, py, px + cell_w - 1, py + cell_h - 1], fill=(228, 231, 236), outline=(205, 210, 218))
        ph = tr("server.xyplot.notGenerated")
        bb = draw.textbbox((0, 0), ph, font=font)
        draw.text(
            (px + (cell_w - (bb[2] - bb[0])) // 2, py + (cell_h - (bb[3] - bb[1])) // 2),
            ph,
            fill=(130, 138, 150),
            font=font,
        )
        return
    rgb = im.convert("RGB")
    if rgb.size != (cell_w, cell_h):
        # アスペクト比を維持して中央にフィット
        scale = min(cell_w / rgb.width, cell_h / rgb.height)
        nw, nh = max(1, int(rgb.width * scale)), max(1, int(rgb.height * scale))
        resized = rgb.resize((nw, nh), Image.Resampling.LANCZOS)
        draw.rectangle([px, py, px + cell_w - 1, py + cell_h - 1], fill=(235, 237, 240))
        canvas.paste(resized, (px + (cell_w - nw) // 2, py + (cell_h - nh) // 2))
    else:
        canvas.paste(rgb, (px, py))


def wrap_columns(n: int, cell_w: int, cell_h: int, label_h: int = 0) -> int:
    """n 枚を折り返して並べるときの列数。全体が正方形にいちばん近くなる列数を選ぶ
    （同じくらいなら空きマスが少ない方）。画面の表は画面の広さに収まる列数を別に選ぶ（xyplot.js の fitXyStage）。"""
    if n <= 1:
        return max(1, n)
    best_cols, best_key = n, None
    # 行数ごとに、その行数で足りるいちばん少ない列数だけを候補にする
    # （同じ行数のまま列を増やすと空きマスが増えるだけなので選ばない）
    for rows in range(1, n + 1):
        cols = math.ceil(n / rows)
        if math.ceil(n / cols) != rows:
            continue
        w = cols * cell_w
        h = rows * (cell_h + label_h)
        # 同じくらいなら空きの少ない方、それも同じなら横長の方（ラベルの有無で向きが変わらないように）
        key = (round(abs(math.log(w / h)), 3), rows * cols - n, 0 if w >= h else 1)
        if best_key is None or key < best_key:
            best_cols, best_key = cols, key
    return best_cols


def _render_wrapped(
    cells: list[Image.Image | None],
    *,
    labels: list[str],
    title: str,
    z_banner: str,
    draw_legend: bool,
    gap: int,
    cell_w: int,
    cell_h: int,
    font,
    font_title,
    title_fs: int,
    line_h: int,
    pad: int,
) -> Image.Image:
    """1 軸だけの結果を折り返して並べる。軸の名前は一番上に 1 回、値は各マスの上に描く"""
    n = len(cells)
    dummy = ImageDraw.Draw(Image.new("RGB", (10, 10)))
    has_lbl = draw_legend and bool(title) and len(labels) > 0
    has_z = draw_legend and bool(z_banner)

    wrapped: list[list[str]] = []
    label_h = 0
    if has_lbl:
        max_w = max(80, cell_w - pad * 2)
        wrapped = [_wrap_text(dummy, labels[i] if i < len(labels) else "", font, max_w, max_lines=3) for i in range(n)]
        label_h = max((len(ls) for ls in wrapped), default=1) * line_h + pad

    cols = wrap_columns(n, cell_w, cell_h, label_h)
    rows = math.ceil(n / cols)

    margin = gap
    z_h = (int(title_fs * 1.5) + pad) if has_z else 0
    title_h = (line_h + pad) if has_lbl else 0
    row_h = label_h + cell_h
    total_w = margin * 2 + cols * cell_w + (cols - 1) * gap
    total_h = margin * 2 + z_h + title_h + rows * row_h + (rows - 1) * gap

    canvas = Image.new("RGB", (total_w, total_h), (248, 249, 251))
    draw = ImageDraw.Draw(canvas)

    if has_z:
        draw.rectangle([0, 0, total_w, z_h + margin], fill=(30, 34, 42))
        bb = draw.textbbox((0, 0), z_banner, font=font_title)
        tw, th = bb[2] - bb[0], bb[3] - bb[1]
        draw.text(((total_w - tw) // 2, (z_h + margin - th) // 2), z_banner, fill=(242, 245, 250), font=font_title)

    if has_lbl:
        # 画像の幅より長い名前は「…」で切る
        title_line = _wrap_text(dummy, title, font, max(80, total_w - margin * 2), max_lines=1)[0]
        bb = draw.textbbox((0, 0), title_line, font=font)
        draw.text(((total_w - (bb[2] - bb[0])) // 2, margin + z_h + pad // 2), title_line, fill=(100, 110, 125), font=font)

    origin_y = margin + z_h + title_h
    for i in range(n):
        ri, ci = divmod(i, cols)
        px = margin + ci * (cell_w + gap)
        py = origin_y + ri * (row_h + gap)
        if has_lbl:
            lines = wrapped[i]
            ty = py + (label_h - len(lines) * line_h) // 2
            for li, ln in enumerate(lines):
                bb = draw.textbbox((0, 0), ln, font=font)
                draw.text((px + (cell_w - (bb[2] - bb[0])) // 2, ty + li * line_h), ln, fill=(24, 28, 36), font=font)
        _paste_cell(canvas, draw, cells[i], px, py + label_h, cell_w, cell_h, font)

    return canvas


def xy_summary_text(plan: dict, z_idx: int | None = None) -> str:
    """PNG Info のパラメータ欄に埋め込む XY Plot 要約文字列"""
    parts = []
    for k in ("x", "y", "z"):
        ax = plan["axes"][k]
        if ax["type"] == "none":
            continue
        if k == "z" and z_idx is not None and 0 <= z_idx < len(ax["labels"]):
            parts.append(f"Z={ax['title']}:{ax['labels'][z_idx]}")
        else:
            vals = ", ".join(ax["labels"][:8]) + ("..." if len(ax["labels"]) > 8 else "")
            parts.append(f"{k.upper()}={ax['title']}[{vals}]")
    return " / ".join(parts)
