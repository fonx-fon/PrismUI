"""Outpaint（画像の外側に描き足す）の下ごしらえ: 画像を広げて余白を埋め、描き直す範囲のマスクを作る。

生成そのものは inpaint と同じ流れ（どちらのバックエンドも inpaint として送る）に乗せる。
- 余白は元の画像の端の色を外へ伸ばしてぼかしたもので埋める（何もない灰色より、続きを描かせやすい）
- マスクは広げた部分（必ず白）と、元の画像の端から overlap px 内側まで。内側は端から奥へ白→黒になだらかに変わる。
  このマスクを生成にも貼り戻しにもそのまま使う（重ねてぼかすと、元の画像の奥まで書き換わったり、余白に下地が透けたりする）
"""
import math
import re
from dataclasses import dataclass

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter

SIDES = ("left", "top", "right", "bottom")
STEP = 8            # 足す幅はこの倍数にそろえる（モデルが扱えるサイズにするため）
MAX_PAD = 2048      # 1辺に足せる幅の上限
MAX_SIDE = 4096     # 仕上がりの1辺の上限
DEFAULT_OVERLAP = 32
NOISE_SIGMA = 24     # 余白に足すノイズの強さ


@dataclass
class Pads:
    left: int = 0
    top: int = 0
    right: int = 0
    bottom: int = 0

    @property
    def any(self) -> bool:
        return any((self.left, self.top, self.right, self.bottom))

    def as_dict(self) -> dict:
        return {k: getattr(self, k) for k in SIDES}


def _to_step(v) -> int:
    try:
        f = float(v or 0)
    except (TypeError, ValueError):
        return 0
    if not math.isfinite(f):
        return 0
    n = round(f)
    n = max(0, min(MAX_PAD, n))
    return (n // STEP) * STEP


def normalize_pads(raw, src_w: int, src_h: int) -> Pads:
    """画面からの上下左右の幅を整える。

    - 各辺を 0〜MAX_PAD の STEP の倍数にする
    - 仕上がりが MAX_SIDE を超えるときは、広げる辺から比率を保って削る
    - 元の画像の幅・高さが STEP の倍数でないときは、広げる辺に端数を足して仕上がりを STEP の倍数にする
    """
    raw = raw if isinstance(raw, dict) else {}
    p = Pads(**{k: _to_step(raw.get(k)) for k in SIDES})
    if not p.any:
        return p
    for a, b, size in (("left", "right", src_w), ("top", "bottom", src_h)):
        pa, pb = getattr(p, a), getattr(p, b)
        if not (pa or pb):
            continue
        room = MAX_SIDE - size
        if pa + pb > room:
            room = max(0, room)
            na = (int(room * pa / (pa + pb)) // STEP) * STEP
            nb = ((room - na) // STEP) * STEP
            setattr(p, a, na)
            setattr(p, b, nb)
            pa, pb = na, nb
        rem = (size + pa + pb) % STEP
        if rem and (pa or pb):
            side = b if pb else a
            cur = getattr(p, side)
            extra = STEP - rem
            if size + pa + pb + extra > MAX_SIDE or cur + extra > MAX_PAD:
                extra = -rem  # 上限に当たるときは削って合わせる
            setattr(p, side, max(0, cur + extra))
    return p


def clamp_overlap(src_size: tuple[int, int], overlap) -> tuple[int, int]:
    """元の画像の内側を描き直す幅（横, 縦）。元の画像を食い尽くさないよう、元の辺の 1/4 まで"""
    w, h = src_size
    try:
        ov = max(0, int(overlap or 0))
    except (TypeError, ValueError, OverflowError):
        ov = 0
    return min(ov, w // 4), min(ov, h // 4)


def pad_image(img: Image.Image, p: Pads) -> Image.Image:
    """画像を広げ、余白を端の色を伸ばしてぼかしたもので埋める"""
    src = img.convert("RGB")
    w, h = src.size
    W, H = w + p.left + p.right, h + p.top + p.bottom
    canvas = Image.new("RGB", (W, H))
    canvas.paste(src, (p.left, p.top))
    # 左右: 端の1列を伸ばす
    if p.left:
        canvas.paste(src.crop((0, 0, 1, h)).resize((p.left, h)), (0, p.top))
    if p.right:
        canvas.paste(src.crop((w - 1, 0, w, h)).resize((p.right, h)), (p.left + w, p.top))
    # 上下: 左右を広げたあとの端の1行を伸ばす（角も埋まる）
    if p.top:
        canvas.paste(canvas.crop((0, p.top, W, p.top + 1)).resize((W, p.top)), (0, 0))
    if p.bottom:
        canvas.paste(canvas.crop((0, p.top + h - 1, W, p.top + h)).resize((W, p.bottom)), (0, p.top + h))
    # 伸ばした筋をぼかし、軽いノイズを足す（下地の筋や段差を、モデルが壁の端などとして描かないように）。
    # 元の画像との境目は急に切り替えず、外へ行くほどぼかしとノイズを強くする。元の画像の部分はそのまま残す
    radius = max(8, min(64, max(p.left, p.top, p.right, p.bottom) // 4))
    blurred = canvas.filter(ImageFilter.GaussianBlur(radius=radius))
    noise = Image.effect_noise((W, H), NOISE_SIGMA).convert("RGB")
    filled = ImageChops.add(blurred, noise, offset=-128)
    outside = Image.new("L", (W, H), 255)
    ImageDraw.Draw(outside).rectangle((p.left, p.top, p.left + w - 1, p.top + h - 1), fill=0)
    # 元の画像の外側だけでなだらかに 0→255 にする（内側に滲ませない）
    ramp = ImageChops.multiply(outside.filter(ImageFilter.GaussianBlur(radius=radius)), outside)
    return Image.composite(filled, canvas, ramp)


def outpaint_mask(src_size: tuple[int, int], p: Pads, overlap: int = DEFAULT_OVERLAP) -> Image.Image:
    """描き直す範囲（白）。広げた部分は必ず白。元の画像は、広げた辺から overlap px 内側まで、
    端の白から奥の黒へ直線的に変える（overlap が 0 なら元の画像は描き直さない）"""
    w, h = src_size
    W, H = w + p.left + p.right, h + p.top + p.bottom
    ov_x, ov_y = clamp_overlap(src_size, overlap)
    xs = np.arange(w, dtype=np.float32) + 0.5
    ys = np.arange(h, dtype=np.float32) + 0.5
    col = np.zeros(w, dtype=np.float32)
    row = np.zeros(h, dtype=np.float32)
    if ov_x:
        if p.left:
            col = np.maximum(col, 1 - xs / ov_x)
        if p.right:
            col = np.maximum(col, 1 - (w - xs) / ov_x)
    if ov_y:
        if p.top:
            row = np.maximum(row, 1 - ys / ov_y)
        if p.bottom:
            row = np.maximum(row, 1 - (h - ys) / ov_y)
    inner = np.maximum(np.clip(col, 0, 1)[None, :], np.clip(row, 0, 1)[:, None])
    mask = Image.new("L", (W, H), 255)
    mask.paste(Image.fromarray(np.round(inner * 255).astype(np.uint8), "L"), (p.left, p.top))
    return mask


def binarize_mask(mask: Image.Image) -> Image.Image:
    """少しでも描き直す画素は白、それ以外は黒（濃淡を使えないバックエンドに送る用）"""
    return mask.convert("L").point(lambda v: 255 if v else 0)


# ---------- 参考画像方式（Anima Edit の Extend Image LoRA など） ----------
# 元の画像を「参考」として見せ、黒い枠をつけた画像全体を描き直させる。マスクは使わない
REF_MAX_AREA = 1024 * 1024   # 推論する大きさの上限（LoRA の推奨が 1024×1024 まで）
REF_STEP = 16


def pad_black(img: Image.Image, p: Pads) -> Image.Image:
    """広げた部分を黒で埋める（参考画像方式の LoRA は黒い枠で学習されている）"""
    src = img.convert("RGB")
    canvas = Image.new("RGB", (src.width + p.left + p.right, src.height + p.top + p.bottom), (0, 0, 0))
    canvas.paste(src, (p.left, p.top))
    return canvas


def ref_infer_size(size: tuple[int, int], max_area: int = REF_MAX_AREA) -> tuple[int, int]:
    """推論する大きさ。面積が max_area を超えるときは縦横比を保って縮める。辺は REF_STEP の倍数"""
    w, h = size
    scale = min(1.0, math.sqrt(max_area / float(w * h))) if w and h else 1.0
    iw = max(REF_STEP, int(w * scale) // REF_STEP * REF_STEP)
    ih = max(REF_STEP, int(h * scale) // REF_STEP * REF_STEP)
    return iw, ih


# 参考画像方式で使う LoRA（Civitai: Extend Image - Image Edit (Anima Edit)）。PrismUI が自動でプロンプトに足す
EXTEND_LORA_MODEL_ID = 2752978
EXTEND_LORA_KEY = "extend image"     # ファイル名にこの語を含む LoRA を探す
EXTEND_TRIGGER = "extend image"


def is_extend_lora(name: str) -> bool:
    n = re.sub(r"[_\-]+", " ", str(name or "")).lower()
    return EXTEND_LORA_KEY in n and "anima" in n


def _loose(text: str) -> str:
    return re.sub(r"[\s_\-]+", " ", str(text or "")).strip().lower()


def with_extend_lora(prompt: str, lora_name: str) -> str:
    """プロンプトに Extend Image の LoRA とトリガーワードがなければ足す（書いてあればそのまま）"""
    text = prompt or ""
    mine = _loose(lora_name)
    has_lora = any(
        is_extend_lora(m) or _loose(m.replace("\\", "/").split("/")[-1]) == mine
        for m in re.findall(r"<lora:([^:>]+)", text, flags=re.IGNORECASE)
    )
    # トリガーワードは、LoRA などのタグの中を除いて探す（「extend_image」や空白の数の違いも同じとみなす）
    plain = _loose(re.sub(r"<(?:lora|lyco|hypernet):[^>]*>", " ", text, flags=re.IGNORECASE))
    add = []
    if not re.search(r"(?<![\w])" + re.escape(EXTEND_TRIGGER) + r"(?![\w])", plain):
        add.append(EXTEND_TRIGGER)
    if not has_lora:
        add.append(f"<lora:{lora_name}:1>")
    if not add:
        return text
    sep = "" if not text.strip() else (" " if text.rstrip().endswith(",") else ", ")
    return text.rstrip() + sep + ", ".join(add)


# ---------- 段階的に広げる（参考画像方式で大きく広げるとき） ----------
GRADUAL_RATIO = 0.25   # 1 回に足すのは、今の辺の長さのこの割合まで
GRADUAL_MIN = 64       # 1 回に足す最小の幅。残りがこれ未満なら前の回にまとめる


def plan_gradual(src_size: tuple[int, int], p: Pads) -> list[Pads]:
    """広げる幅を何回かに分ける。各回の上下左右に足す幅を返す（合計は p と同じ）"""
    w, h = src_size
    rem = p.as_dict()
    steps: list[Pads] = []
    while any(rem.values()):
        lim_x = max(GRADUAL_MIN, int(w * GRADUAL_RATIO) // STEP * STEP)
        lim_y = max(GRADUAL_MIN, int(h * GRADUAL_RATIO) // STEP * STEP)
        take = {}
        for side in SIDES:
            lim = lim_x if side in ("left", "right") else lim_y
            n = min(rem[side], lim)
            if rem[side] - n < GRADUAL_MIN:
                n = rem[side]
            take[side] = n
            rem[side] -= n
        step = Pads(**take)
        steps.append(step)
        w += step.left + step.right
        h += step.top + step.bottom
    return steps

