from PIL import Image

from gen import outpaint as op
from gen.cropstitch import plan_crop, stitch_crop


def test_normalize_rounds_to_step_and_clamps():
    p = op.normalize_pads({"left": 100, "right": "37", "top": -5, "bottom": None}, 1024, 1024)
    assert p.as_dict() == {"left": 96, "top": 0, "right": 32, "bottom": 0}
    assert op.normalize_pads({"left": 99999}, 512, 512).left <= op.MAX_PAD
    assert not op.normalize_pads(None, 512, 512).any


def test_normalize_keeps_result_within_max_side():
    p = op.normalize_pads({"left": 2048, "right": 2048}, 1024, 1024)
    assert 1024 + p.left + p.right <= op.MAX_SIDE
    assert p.left == p.right  # 比率を保って削る


def test_normalize_makes_size_multiple_of_step():
    # 元の幅が 8 の倍数でないときは、広げる辺で端数を埋める
    p = op.normalize_pads({"right": 64}, 1001, 1000)
    assert (1001 + p.left + p.right) % op.STEP == 0
    assert p.left == 0 and p.right == 64 + 7
    # 広げない向き（上下）はそのまま
    assert p.top == p.bottom == 0


def test_pad_image_keeps_original_and_fills_edges():
    src = Image.new("RGB", (64, 48), (200, 10, 10))
    src.paste((10, 10, 200), (0, 0, 64, 24))  # 上半分を青
    p = op.Pads(left=32, top=16, right=0, bottom=8)
    out = op.pad_image(src, p)
    assert out.size == (96, 72)
    assert out.crop((32, 16, 96, 64)).tobytes() == src.tobytes()  # 元の画像はそのまま
    # 左の余白は、同じ高さの端の色に近い（上は青、下は赤）
    r, _g, b = out.getpixel((2, 20))
    assert b > r
    r, _g, b = out.getpixel((2, 60))
    assert r > b


def test_mask_covers_new_area_and_overlap():
    p = op.Pads(right=64)
    m = op.outpaint_mask((256, 256), p, overlap=32)
    assert m.size == (320, 256)
    assert m.getpixel((300, 10)) == 255   # 広げた部分
    assert m.getpixel((256 - 16, 10)) > 0     # 元の端から overlap 内（なだらかに描き直す）
    assert m.getpixel((256 - 40, 10)) == 0    # それより内側は残す
    assert m.getpixel((0, 0)) == 0            # 広げていない辺は描き直さない


def test_mask_overlap_is_limited_for_small_images():
    m = op.outpaint_mask((40, 40), op.Pads(left=8), overlap=100)
    assert m.getpixel((8 + 10, 20)) == 0  # 内側に入るのは元の幅の 1/4 まで
    assert m.getpixel((8 + 39, 20)) == 0  # 反対側の端は描き直さない


def test_normalize_handles_oversized_source_and_bad_values():
    # 元の幅が上限を超えていても、広げない向きで落ちない
    p = op.normalize_pads({"top": 64}, 4200, 1000)
    assert p.as_dict() == {"left": 0, "top": 64, "right": 0, "bottom": 0}
    assert not op.normalize_pads({"left": "inf", "right": "nan"}, 512, 512).any
    # 端数を足しても 1 辺の上限は超えない
    assert op.normalize_pads({"right": 2048}, 2045, 512).right <= op.MAX_PAD


def test_mask_ramp_stays_inside_overlap():
    w = 512
    m = op.outpaint_mask((w, w), op.Pads(right=256), overlap=32)
    assert all(m.getpixel((x, 100)) == 255 for x in range(w, w + 256))  # 余白は全部描き直す
    assert m.getpixel((w - 33, 100)) == 0                                # overlap より奥は残す
    assert 0 < m.getpixel((w - 16, 100)) < 255                           # overlap の中はなだらか
    assert m.getpixel((w - 1, 100)) > m.getpixel((w - 16, 100))
    # overlap 0 なら元の画像は描き直さない
    m0 = op.outpaint_mask((w, w), op.Pads(right=256), overlap=0)
    assert m0.getpixel((w - 1, 100)) == 0 and m0.getpixel((w, 100)) == 255


def test_blend_mask_does_not_leak_padding_or_original():
    # pipeline と同じ渡し方（マスクはそのまま、ぼかし 0）で、合成用マスクが余白で 255・overlap より奥で 0
    src = Image.new("RGB", (128, 128), (50, 120, 200))
    p = op.Pads(right=64)
    plan = plan_crop(op.pad_image(src, p), op.outpaint_mask(src.size, p, overlap=200),
                     mask_blur=0, mask_dilation=0, only_masked=False)
    bm = plan.blend_mask
    assert bm.getpixel((128, 64)) == 255 and bm.getpixel((191, 64)) == 255
    assert bm.getpixel((0, 64)) == 0 and bm.getpixel((64, 64)) == 0


def test_stitch_keeps_original_pixels_outside_mask():
    src = Image.new("RGB", (128, 128), (50, 120, 200))
    p = op.Pads(left=64, bottom=32)
    padded = op.pad_image(src, p)
    mask = op.outpaint_mask(src.size, p, overlap=16)
    plan = plan_crop(padded, mask, mask_blur=4, mask_dilation=0, only_masked=False)
    assert (plan.infer_w, plan.infer_h) == padded.size
    generated = Image.new("RGB", padded.size, (0, 0, 0))
    out = stitch_crop(padded, generated, plan)
    assert out.getpixel((64 + 100, 20)) == (50, 120, 200)  # マスクから離れた元の部分は残る
    assert out.getpixel((5, 5)) == (0, 0, 0)               # 広げた部分は生成結果


def test_binarize_mask_covers_whole_ramp():
    m = op.outpaint_mask((256, 256), op.Pads(right=64), overlap=32)
    b = op.binarize_mask(m)
    assert b.getpixel((256 - 31, 10)) == 255  # なじませる幅の奥まで描き直す
    assert b.getpixel((256 - 40, 10)) == 0
    assert set(b.histogram()[1:255]) == {0}  # 中間の濃さはない


def test_pad_black_keeps_original():
    src = Image.new("RGB", (40, 30), (200, 100, 50))
    out = op.pad_black(src, op.Pads(left=8, bottom=16))
    assert out.size == (48, 46)
    assert out.getpixel((0, 0)) == (0, 0, 0)
    assert out.getpixel((8, 0)) == (200, 100, 50)
    assert out.getpixel((20, 40)) == (0, 0, 0)


def test_ref_infer_size_limits_area_and_keeps_ratio():
    assert op.ref_infer_size((1024, 768)) == (1024, 768)        # 収まるならそのまま
    w, h = op.ref_infer_size((1792, 1536))
    assert w * h <= op.REF_MAX_AREA and w % 16 == 0 and h % 16 == 0
    assert abs(w / h - 1792 / 1536) < 0.03


def test_with_extend_lora_adds_once():
    name = "Extend Image (Anima Edit) v1"
    assert op.with_extend_lora("masterpiece, best quality,", name) == \
        f"masterpiece, best quality, extend image, <lora:{name}:1>"
    assert op.with_extend_lora("", name) == f"extend image, <lora:{name}:1>"
    # 自分で書いてあれば重みも含めてそのまま
    own = f"1girl, extend image, <lora:{name}:0.8>"
    assert op.with_extend_lora(own, name) == own
    # 名前違い（下線）で書いてあっても足さない
    assert "<lora:" + name not in op.with_extend_lora("extend image, <lora:extend_image_anima:1>", name)


def test_with_extend_lora_avoids_duplicates():
    # 名前に anima がなくても、使う LoRA と同じ名前（フォルダつきでも）なら足さない
    for own in ("<lora:extend_v1:0.8>", "<lora:Anima/extend_v1:0.8>"):
        assert op.with_extend_lora(f"a, extend image, {own}", "extend_v1").count("<lora:") == 1
    # 閉じない「<」があっても、あとのトリガーワードを見落とさない
    p = "1girl, <3, extend image, <lora:foo:1>"
    assert op.with_extend_lora(p, "x").count("extend image") == 1
    # 下線や空白の数が違っても同じトリガーワードとみなす
    for p in ("a, extend_image", "a,  Extend   Image"):
        assert "extend image" not in op.with_extend_lora(p, "x")[len(p):]


def test_is_extend_lora():
    assert op.is_extend_lora("Extend Image (Anima Edit) v1")
    assert op.is_extend_lora("Anima/extend-image")
    assert not op.is_extend_lora("extend image sdxl")


def test_plan_gradual_sums_to_total_and_limits_each_step():
    pads = op.Pads(left=512, bottom=1024)
    steps = op.plan_gradual((1024, 1536), pads)
    assert len(steps) > 1
    assert sum(s.left for s in steps) == 512 and sum(s.bottom for s in steps) == 1024
    w, h = 1024, 1536
    for s in steps:
        assert s.left <= max(op.GRADUAL_MIN, w // 4) + op.GRADUAL_MIN  # 端数まとめの分だけ超えることがある
        assert s.bottom <= max(op.GRADUAL_MIN, h // 4) + op.GRADUAL_MIN
        w += s.left + s.right
        h += s.top + s.bottom
    # 小さく広げるときは 1 回
    assert len(op.plan_gradual((1536, 1536), op.Pads(right=256))) == 1
