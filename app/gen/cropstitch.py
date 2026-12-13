"""Inpaint（マスク領域のみ）と After Detailer で共有するクロップ・マスク処理・合成モジュール。

ComfyUI / Forge Neo どちらのバックエンドでも拡張不要で同じ品質の局所描き直しを実現するため、
ハブ側で「マスク前処理 → パディング付きクロップ＆リサイズ → 推論 → 境界フェザリング合成」を行う。
"""
import io
from dataclasses import dataclass

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageOps


def round8(v: int | float, minimum: int = 64, maximum: int = 4096) -> int:
    n = int(round(v))
    n = max(minimum, min(maximum, n))
    return max(minimum, (n // 8) * 8)


def compute_target_size(
    src_w: int,
    src_h: int,
    size_mode: str = "match",
    width: int | None = None,
    height: int | None = None,
    scale: float = 1.0,
) -> tuple[int, int]:
    mode = (size_mode or "match").lower()
    if mode == "scale":
        sc = max(0.25, min(4.0, float(scale or 1.0)))
        return round8(src_w * sc), round8(src_h * sc)
    if mode == "custom" and width and height:
        return round8(width), round8(height)
    return round8(src_w), round8(src_h)


def bytes_to_image(raw: bytes) -> Image.Image:
    with Image.open(io.BytesIO(raw)) as im:
        return ImageOps.exif_transpose(im).convert("RGB")


def image_to_png_bytes(im: Image.Image) -> bytes:
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return buf.getvalue()


def _dilate_or_erode(mask: Image.Image, pixels: int) -> Image.Image:
    if not pixels:
        return mask
    rem = abs(int(pixels))
    filt_cls = ImageFilter.MaxFilter if pixels > 0 else ImageFilter.MinFilter
    out = mask
    # 大きな膨張/収縮は最大 7px ずつ反復適用して高速化
    while rem > 0:
        step = min(rem, 7)
        out = out.filter(filt_cls(size=step * 2 + 1))
        rem -= step
    return out


def prepare_mask(
    mask_img: Image.Image,
    target_size: tuple[int, int],
    *,
    invert: bool = False,
    dilation: int = 0,
) -> Image.Image:
    if mask_img.mode in ("RGBA", "LA"):
        luma = mask_img.convert("RGB").convert("L")
        if luma.getextrema()[1] == 0:
            m = mask_img.getchannel("A").convert("L")
        else:
            m = luma
    else:
        m = mask_img.convert("L")
    if m.size != target_size:
        m = m.resize(target_size, Image.Resampling.LANCZOS)
    if invert:
        m = ImageOps.invert(m)
    if dilation:
        m = _dilate_or_erode(m, dilation)
    return m


def _edge_fade_mask(w: int, h: int, margin: int, touch_left: bool, touch_top: bool, touch_right: bool, touch_bottom: bool) -> Image.Image:
    """クロップ枠の内側辺のみ、端に向かって 0 へ滑らかに落とすフェードマスクを生成する。"""
    m = max(1, min(margin, w // 3, h // 3))
    fade = Image.new("L", (w, h), 255)
    draw = ImageDraw.Draw(fade)
    if not touch_left:
        for i in range(m):
            v = int(255 * i / m)
            draw.line([(i, 0), (i, h - 1)], fill=v)
    if not touch_right:
        for i in range(m):
            v = int(255 * i / m)
            draw.line([(w - 1 - i, 0), (w - 1 - i, h - 1)], fill=v)
    if not touch_top:
        top_m = Image.new("L", (w, h), 255)
        td = ImageDraw.Draw(top_m)
        for i in range(m):
            v = int(255 * i / m)
            td.line([(0, i), (w - 1, i)], fill=v)
        fade = ImageChops.darker(fade, top_m)
    if not touch_bottom:
        bot_m = Image.new("L", (w, h), 255)
        bd = ImageDraw.Draw(bot_m)
        for i in range(m):
            v = int(255 * i / m)
            bd.line([(0, h - 1 - i), (w - 1, h - 1 - i)], fill=v)
        fade = ImageChops.darker(fade, bot_m)
    return fade


@dataclass
class CropPlan:
    box: tuple[int, int, int, int]
    crop_w: int
    crop_h: int
    infer_w: int
    infer_h: int
    crop_image: Image.Image
    crop_mask: Image.Image
    blend_mask: Image.Image
    only_masked: bool


def crop_region(
    bbox: tuple[int, int, int, int],
    img_size: tuple[int, int],
    *,
    padding: int = 32,
    mask_blur: int = 8,
    resolution: int = 1024,
) -> tuple[tuple[int, int, int, int], tuple[int, int]]:
    """マスクの外接矩形から、描き直すクロップ範囲と推論サイズを求める（plan_crop と検出プレビューで共用）。"""
    img_w, img_h = img_size
    blur = max(0, int(mask_blur or 0))
    pad = max(0, int(padding or 0))
    bx1, by1, bx2, by2 = bbox
    # ぼかし分もパディングに含め、クロップ端でマスクが途切れないようにする
    eff_pad = max(pad, blur * 2 + 8)
    x1 = max(0, bx1 - eff_pad)
    y1 = max(0, by1 - eff_pad)
    x2 = min(img_w, bx2 + eff_pad)
    y2 = min(img_h, by2 + eff_pad)

    # 極端に細長いクロップを緩和（短辺を長辺の 65% 程度まで広げて破綻を防ぐ）
    cw, ch = x2 - x1, y2 - y1
    if cw > 0 and ch > 0:
        min_ratio = 0.65
        if cw < ch * min_ratio:
            target = min(img_w, int(ch * min_ratio))
            cx = (x1 + x2) // 2
            x1 = max(0, cx - target // 2)
            x2 = min(img_w, x1 + target)
            x1 = max(0, x2 - target)
        elif ch < cw * min_ratio:
            target = min(img_h, int(cw * min_ratio))
            cy = (y1 + y2) // 2
            y1 = max(0, cy - target // 2)
            y2 = min(img_h, y1 + target)
            y1 = max(0, y2 - target)

    cw, ch = x2 - x1, y2 - y1
    res = int(resolution or 0)
    if res > 0:
        long_side = max(cw, ch)
        scale = res / float(long_side)
        infer_w = round8(cw * scale, minimum=256)
        infer_h = round8(ch * scale, minimum=256)
    else:
        infer_w = round8(cw, minimum=256)
        infer_h = round8(ch, minimum=256)
    return (x1, y1, x2, y2), (infer_w, infer_h)


def plan_crop(
    base_img: Image.Image,
    mask_img: Image.Image,
    *,
    padding: int = 32,
    resolution: int = 1024,
    mask_blur: int = 8,
    mask_dilation: int = 4,
    mask_invert: bool = False,
    only_masked: bool = True,
) -> CropPlan | None:
    """マスクからクロップ範囲・推論画像・推論マスク・合成用ぼかしマスクを作成する。"""
    base = base_img.convert("RGB")
    img_w, img_h = base.size
    mask = prepare_mask(mask_img, (img_w, img_h), invert=mask_invert, dilation=mask_dilation)
    bbox = mask.getbbox()
    if not bbox:
        return None

    blur = max(0, int(mask_blur or 0))
    pad = max(0, int(padding or 0))

    if not only_masked:
        box = (0, 0, img_w, img_h)
        infer_w, infer_h = round8(img_w), round8(img_h)
        crop_image = base if (infer_w, infer_h) == (img_w, img_h) else base.resize((infer_w, infer_h), Image.Resampling.LANCZOS)
        crop_mask = mask if (infer_w, infer_h) == (img_w, img_h) else mask.resize((infer_w, infer_h), Image.Resampling.LANCZOS)
        blend_mask = mask.filter(ImageFilter.GaussianBlur(radius=blur)) if blur > 0 else mask
        return CropPlan(
            box=box,
            crop_w=img_w,
            crop_h=img_h,
            infer_w=infer_w,
            infer_h=infer_h,
            crop_image=crop_image,
            crop_mask=crop_mask,
            blend_mask=blend_mask,
            only_masked=False,
        )

    box, (infer_w, infer_h) = crop_region(bbox, (img_w, img_h), padding=pad, mask_blur=blur, resolution=resolution)
    x1, y1, x2, y2 = box
    cw, ch = x2 - x1, y2 - y1

    crop_raw = base.crop(box)
    raw_mask = mask.crop(box)
    crop_image = crop_raw.resize((infer_w, infer_h), Image.Resampling.LANCZOS)
    # 推論マスクにも軽いぼかしを入れて境界の急激な段差を和らげる
    infer_blur = max(0, min(blur, 6))
    crop_mask_src = raw_mask.filter(ImageFilter.GaussianBlur(radius=infer_blur)) if infer_blur > 0 else raw_mask
    crop_mask = crop_mask_src.resize((infer_w, infer_h), Image.Resampling.LANCZOS)

    blend_mask = raw_mask.filter(ImageFilter.GaussianBlur(radius=blur)) if blur > 0 else raw_mask.copy()
    # クロップ枠が元画像の内側にある辺は端に向かって 0 へフェードし、継ぎ目を完全に消す
    fade_margin = max(6, blur * 2)
    edge_fade = _edge_fade_mask(
        cw,
        ch,
        fade_margin,
        touch_left=(x1 == 0),
        touch_top=(y1 == 0),
        touch_right=(x2 == img_w),
        touch_bottom=(y2 == img_h),
    )
    blend_mask = ImageChops.multiply(blend_mask, edge_fade)

    return CropPlan(
        box=box,
        crop_w=cw,
        crop_h=ch,
        infer_w=infer_w,
        infer_h=infer_h,
        crop_image=crop_image,
        crop_mask=crop_mask,
        blend_mask=blend_mask,
        only_masked=True,
    )


def stitch_crop(base_img: Image.Image, result_img: Image.Image, plan: CropPlan) -> Image.Image:
    """推論結果画像をクロップ計画に従って元画像へ滑らかに合成する。"""
    out = base_img.convert("RGB").copy()
    res = result_img.convert("RGB")
    if res.size != (plan.crop_w, plan.crop_h):
        res = res.resize((plan.crop_w, plan.crop_h), Image.Resampling.LANCZOS)
    patch = out.crop(plan.box)
    blended = Image.composite(res, patch, plan.blend_mask)
    out.paste(blended, plan.box[:2])
    return out


def bbox_to_mask(size: tuple[int, int], box: tuple[float, float, float, float], *, ellipse: bool = False) -> Image.Image:
    """検出されたバウンディングボックス (x1, y1, x2, y2) からマスク画像を生成する。"""
    w, h = size
    m = Image.new("L", (w, h), 0)
    draw = ImageDraw.Draw(m)
    x1 = max(0, min(w, int(round(box[0]))))
    y1 = max(0, min(h, int(round(box[1]))))
    x2 = max(0, min(w, int(round(box[2]))))
    y2 = max(0, min(h, int(round(box[3]))))
    if x2 > x1 and y2 > y1:
        if ellipse:
            draw.ellipse([x1, y1, x2, y2], fill=255)
        else:
            draw.rectangle([x1, y1, x2, y2], fill=255)
    return m
