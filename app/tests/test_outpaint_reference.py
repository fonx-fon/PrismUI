import asyncio
import io

import pytest
from PIL import Image

from gen import outpaint as op
from gen import pipeline
from backends.base import StepInterrupted


def _png(color, size):
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="PNG")
    return buf.getvalue()


class _Backend:
    """どの回も、送られた大きさの真っ赤な画像を返す"""
    def __init__(self, cancel_after=None, cancel_event=None):
        self.calls = []
        self.cancel_after = cancel_after
        self.cancel_event = cancel_event

    async def run_step(self, params, profile, **kw):
        self.calls.append({**params, "available_loras": kw.get("available_loras")})
        if self.cancel_after and len(self.calls) >= self.cancel_after:
            self.cancel_event.set()
        return {"images": [(_png((255, 0, 0), (params["width"], params["height"])), params["seed"] if params.get("seed") is not None else 7)]}


async def _noop(*a, **k):
    pass


def _run(backend, src, pads, overlap, *, batch=1, seed=5, cancel=None, gradual=True):
    results = []
    mask = op.outpaint_mask(src.size, pads, overlap)
    asyncio.run(pipeline._outpaint_by_reference(
        backend, {}, {"positive": "x", "batch_size": batch, "seed": seed}, src, pads, overlap, mask, results,
        gradual=gradual, set_stage=_noop, ad_active=False,
        available_models=None, available_loras=[], available_modules=None,
        on_progress=None, on_preview=None, cancel_event=cancel or asyncio.Event(),
    ))
    return results


def test_gradual_blends_original_band_like_one_pass():
    # 1 回に広げる幅（64）が overlap（128）より狭いと、元の画像の端の帯が何回も描き直される。
    # 最後に 1 回で広げたときと同じマスクで貼り戻すので、帯の中も元の画像が 1 回分より薄くならない
    src = Image.new("RGB", (256, 256), (0, 0, 255))
    pads = op.Pads(right=256)
    assert op.plan_gradual(src.size, pads)[0].right < 128
    img, _ = _run(_Backend(), src, pads, overlap=128)[0]
    once, _ = _run(_Backend(), src, pads, overlap=128, gradual=False)[0]
    assert img.getpixel((256 - 129, 128)) == (0, 0, 255)   # overlap より内側は元のまま
    for x in range(256 - 128, 256):
        assert img.getpixel((x, 128))[2] >= once.getpixel((x, 128))[2]


def test_gradual_batch_seeds_wrap_and_stay_per_image():
    b = _Backend()
    src = Image.new("RGB", (512, 512))
    results = _run(b, src, op.Pads(right=512), overlap=32, batch=2, seed=2**32 - 1)
    assert [s for _, s in results] == [2**32 - 1, 0]
    assert all(c["batch_size"] == 1 for c in b.calls)


def test_gradual_stops_between_steps_when_cancelled():
    ev = asyncio.Event()
    b = _Backend(cancel_after=1, cancel_event=ev)
    with pytest.raises(StepInterrupted):
        _run(b, Image.new("RGB", (512, 512)), op.Pads(right=512), overlap=32, cancel=ev)
    assert len(b.calls) == 1


def test_stale_lora_list_is_fetched_again():
    name = "Extend Image (Anima Edit) v1"
    # キューに積んだときの一覧にない（あとから入れた）なら、送るときに取り直させる
    assert pipeline._loras_for_reference([{"name": "other"}], name) is None
    fresh = [{"name": name}]
    assert pipeline._loras_for_reference(fresh, name) is fresh
    assert pipeline._loras_for_reference([{"name": "x", "alias": name}], name) is not None
    assert pipeline._loras_for_reference(None, name) is None
