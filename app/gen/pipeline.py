"""I2I（img2img / Inpaint）・Hires.fix / アップスケール・After Detailer の多段パイプライン実行エンジン。

1段目（txt2img / img2img / inpaint、または単発時は既存画像読込）
  ↓
2段目（Hires.fix / 単体アップスケール：独立した拡大ステージ → 独立した 2nd pass 再描画ステージ）
  ↓
3段目（CPU YOLO 検出 → cropstitch クロップ → バックエンド標準 Inpaint → フェザリング合成）
を 1 つのジョブとして直列実行し、進捗・プレビュー・中断・元画像比較を統一管理する。
"""
import asyncio
import math
from pathlib import Path

from gen import detector
from gen import outpaint as outpaint_mod
from prompt import promptexpand as pexp
from gen import xyplot as xy_mod
from backends.base import BackendError, StepInterrupted
from gen.cropstitch import (
    bytes_to_image,
    compute_target_size,
    image_to_png_bytes,
    plan_crop,
    prepare_mask,
    stitch_crop,
)
from PIL import Image, ImageChops
from core.i18n import tr


def _short_model(name: str) -> str:
    s = (name or "").replace("\\", "/").split("/")[-1]
    for ext in (".pt", ".onnx"):
        if s.lower().endswith(ext):
            s = s[: -len(ext)]
    return s or "AD"


def _merge_prompt(main_text: str, unit_text: str, mode: str) -> str:
    u = (unit_text or "").strip()
    if not u:
        return main_text or ""
    if (mode or "override").lower() == "append":
        m = (main_text or "").strip()
        return f"{m}, {u}" if m else u
    return u


def _int_or(v, default: int, lo: int, hi: int) -> int:
    """数値にできない値（None・文字列・inf など）は default にして、lo〜hi に収める"""
    try:
        n = int(float(v))
    except (TypeError, ValueError, OverflowError):
        n = default
    return max(lo, min(hi, n))


def _float_or(v, default: float, lo: float, hi: float) -> float:
    try:
        f = float(v)
    except (TypeError, ValueError):
        f = default
    if not math.isfinite(f):
        f = default
    return max(lo, min(hi, f))


def _round8(v: float, lo: int = 64, hi: int = 8192) -> int:
    n = int(round(v / 8.0)) * 8
    return max(lo, min(hi, n))


def compute_upscale_size(
    src_w: int,
    src_h: int,
    *,
    size_mode: str = "scale",
    scale: float = 1.5,
    width: int | None = None,
    height: int | None = None,
) -> tuple[int, int]:
    """アップスケール後の目標解像度を 8 の倍数で計算する"""
    sm = (size_mode or "scale").lower()
    if sm == "custom" and width and height:
        return _round8(float(width)), _round8(float(height))
    sc = max(0.25, min(8.0, float(scale or 1.5)))
    return _round8(src_w * sc), _round8(src_h * sc)


def is_builtin_upscaler(name: str | None) -> bool:
    s = (name or "").strip().lower()
    return not s or s == "lanczos"


async def stage_upscale_pixels(
    img: Image.Image,
    target_w: int,
    target_h: int,
    *,
    upscaler: str | None,
    backend,
    cancel_event: asyncio.Event,
) -> Image.Image:
    """独立ステージ（拡大）: 指定アップスケーラーでピクセル画像を目標サイズへ拡大する。

    将来的に Latent Upscale 等を追加する場合は、このステージと対になる別ステージとして分岐できる。
    """
    if cancel_event.is_set():
        raise StepInterrupted()
    if is_builtin_upscaler(upscaler):
        if img.size == (target_w, target_h):
            return img.convert("RGB")
        return await asyncio.to_thread(img.convert("RGB").resize, (target_w, target_h), Image.Resampling.LANCZOS)

    in_bytes = await asyncio.to_thread(image_to_png_bytes, img.convert("RGB"))
    raw = await backend.upscale_image(
        in_bytes,
        str(upscaler).strip(),
        target_w,
        target_h,
        cancel_event=cancel_event,
    )
    out = await asyncio.to_thread(bytes_to_image, raw)
    if out.size != (target_w, target_h):
        out = await asyncio.to_thread(out.resize, (target_w, target_h), Image.Resampling.LANCZOS)
    return out


async def stage_refine_pass(
    img: Image.Image,
    *,
    submit_params: dict,
    profile: dict,
    backend,
    denoise: float,
    steps: int | None = None,
    cfg: float | None = None,
    sampler_name: str | None = None,
    scheduler: str | None = None,
    seed: int | None = None,
    tile_opts: dict | None = None,
    available_models=None,
    available_loras=None,
    available_modules=None,
    on_progress=None,
    on_preview=None,
    cancel_event: asyncio.Event,
) -> Image.Image:
    """独立ステージ（2nd pass 再描画）: 拡大済み画像へ img2img でディテールを描き込む。

    `tile_opts` は将来の Tiled アップスケール（Phase 3）拡張用の予約フック。
    """
    _ = tile_opts
    if cancel_event.is_set():
        raise StepInterrupted()
    in_bytes = await asyncio.to_thread(image_to_png_bytes, img.convert("RGB"))
    step_p = {
        **submit_params,
        # Spectrum は元の生成にだけ掛ける（低 denoise の仕上げでは掛けるほど省ける計算がなく、崩れの元になる）
        "spectrum": None,
        "mode": "img2img",
        "width": img.width,
        "height": img.height,
        "batch_size": 1,
        "denoise": max(0.01, min(1.0, float(denoise))),
    }
    if steps and int(steps) > 0:
        step_p["steps"] = int(steps)
    if cfg is not None:
        step_p["cfg"] = float(cfg)
    if sampler_name:
        step_p["sampler_name"] = sampler_name
    if scheduler:
        step_p["scheduler"] = scheduler
    if seed is not None:
        step_p["seed"] = int(seed)

    res = await backend.run_step(
        step_p,
        profile,
        input_image_bytes=in_bytes,
        available_models=available_models,
        available_loras=available_loras,
        available_modules=available_modules,
        on_progress=on_progress,
        on_preview=on_preview,
        cancel_event=cancel_event,
    )
    return await asyncio.to_thread(bytes_to_image, res["images"][0][0])


async def outpaint_reference_lora(backend, profile) -> str | None:
    """Outpaint を参考画像方式で描けるなら、使う LoRA の名前。描けない（設定か LoRA がない）なら None"""
    if not await backend.supports_reference(profile):
        return None
    return await backend.find_lora(outpaint_mod.is_extend_lora)


def _loras_for_reference(available_loras, ref_lora):
    """参考画像方式で送るときの LoRA 一覧。キューに積んだときの一覧に ref_lora がない（あとから入れた）なら None
    （送るときに取り直させる。古い一覧のままだと、足した LoRA が「見つからない」として外されてしまう）"""
    if available_loras is None or any(ref_lora in (x.get("name"), x.get("alias")) for x in available_loras):
        return available_loras
    return None


async def _outpaint_by_inpaint(
    backend, profile, submit_params, src_img, pads, op_mask, denoise, results, *,
    set_stage, ad_active, available_models, available_loras, available_modules,
    on_progress, on_preview, cancel_event,
) -> tuple[int, int]:
    """Outpaint（ふつうの方式）: 余白を端の色で埋め、マスクの部分を inpaint として描き直す。仕上がりの大きさを返す"""
    padded = await asyncio.to_thread(outpaint_mod.pad_image, src_img, pads)
    plan = await asyncio.to_thread(
        plan_crop, padded, op_mask, mask_blur=0, mask_dilation=0, only_masked=False,
    )
    if plan is None:
        raise BackendError(tr("server.pipeline.outpaintNoArea"), 400)

    in_bytes = await asyncio.to_thread(image_to_png_bytes, plan.crop_image)
    send_mask = plan.crop_mask
    if backend.binary_inpaint_mask:
        # 濃淡を使えないバックエンドには、なじませる幅を全部描き直させる（なじませは貼り戻しの1回だけで行う）。
        # 濃淡のまま送ると、描き直すのが幅の外側半分だけになり、さらに元の画像と2回重なって境目が目立つ
        send_mask = await asyncio.to_thread(outpaint_mod.binarize_mask, plan.crop_mask)
    mask_bytes = await asyncio.to_thread(image_to_png_bytes, send_mask)

    await set_stage(tr("server.pipeline.n12GeneratingOutpaint") if ad_active else tr("server.pipeline.generatingOutpaint"))
    res = await backend.run_step(
        {
            **submit_params,
            "mode": "inpaint",
            "width": plan.infer_w,
            "height": plan.infer_h,
            "denoise": denoise,
        },
        profile,
        input_image_bytes=in_bytes,
        mask_image_bytes=mask_bytes,
        available_models=available_models,
        available_loras=available_loras,
        available_modules=available_modules,
        on_progress=on_progress,
        on_preview=on_preview,
        cancel_event=cancel_event,
    )
    for raw, s in res["images"]:
        gen_im = await asyncio.to_thread(bytes_to_image, raw)
        stitched = await asyncio.to_thread(stitch_crop, padded, gen_im, plan)
        results.append((stitched, int(s)))
    return padded.size


async def _outpaint_by_reference(
    backend, profile, submit_params, src_img, pads, overlap, op_mask, results, *,
    gradual, set_stage, ad_active, available_models, available_loras, available_modules,
    on_progress, on_preview, cancel_event,
) -> None:
    """Outpaint（参考画像方式）: 黒い枠をつけた画像を参考として見せ、全体を描き直させる（Anima Edit 用の LoRA を使う前提）。
    描き直した画像は元の大きさに戻し、マスクの外は元の画像を貼り戻す（参考画像方式は元の部分の色も少しずれるため）。
    gradual なら何回かに分けて広げ、前の回の結果を次の回の入力にする（大きく広げても崩れにくい。時間は回数分かかる）"""
    run_kw = dict(
        available_models=available_models, available_loras=available_loras, available_modules=available_modules,
        on_progress=on_progress, on_preview=on_preview, cancel_event=cancel_event,
    )
    steps = outpaint_mod.plan_gradual(src_img.size, pads) if gradual else [pads]

    if len(steps) == 1:
        await set_stage(tr("server.pipeline.n12GeneratingOutpaint") if ad_active else tr("server.pipeline.generatingOutpaint"))
        results.extend(await _reference_once(backend, profile, submit_params, src_img, pads, op_mask, run_kw))
        return

    # 段階的に広げる: 生成する枚数ごとに、回数分つなげて生成する（各回は 1 枚ずつ）
    batch = max(1, int(submit_params.get("batch_size") or 1))
    seed0 = submit_params.get("seed")
    key = "server.pipeline.n12GeneratingOutpaintStep" if ad_active else "server.pipeline.generatingOutpaintStep"
    final_canvas = await asyncio.to_thread(outpaint_mod.pad_black, src_img, pads)
    for k in range(batch):
        params = {**submit_params, "batch_size": 1}
        if seed0 is not None and seed0 >= 0:
            params["seed"] = (seed0 + k) % 2**32
        img_prefix = f"({k + 1}/{batch}) " if batch > 1 else ""
        img, seed = src_img, params.get("seed")
        for i, sp in enumerate(steps):
            if cancel_event.is_set():
                raise StepInterrupted()
            await set_stage(tr(key, img_prefix=img_prefix, i=i + 1, n=len(steps)))
            mask = await asyncio.to_thread(outpaint_mod.outpaint_mask, img.size, sp, overlap)
            out = await _reference_once(backend, profile, params, img, sp, mask, run_kw)
            img, seed = out[0]
            params["seed"] = seed   # 2 回目以降も同じシードで（ランダム指定だった場合も最初の値にそろえる）
        # 元の画像の部分は、1 回で広げたときと同じマスクで貼り戻す（回を重ねて元の画像の内側まで描き直されないように）
        img = await asyncio.to_thread(Image.composite, img, final_canvas, op_mask)
        results.append((img, int(seed)))


async def _reference_once(backend, profile, params, img, pads, mask, run_kw) -> list[tuple]:
    """参考画像方式で 1 回広げる。mask は広げたあとの大きさの、描き直す範囲（outpaint_mask）。[(広げた画像, シード)] を返す"""
    canvas = await asyncio.to_thread(outpaint_mod.pad_black, img, pads)
    iw, ih = outpaint_mod.ref_infer_size(canvas.size)
    infer = canvas if (iw, ih) == canvas.size else await asyncio.to_thread(
        canvas.resize, (iw, ih), Image.Resampling.LANCZOS,
    )
    in_bytes = await asyncio.to_thread(image_to_png_bytes, infer)
    res = await backend.run_step(
        {
            **params,
            "mode": "img2img",
            "width": iw,
            "height": ih,
            "denoise": 1.0,      # 黒い枠を残さないよう全部描き直す（元の画像は参考として見せる）
            "reference": True,
        },
        profile,
        input_image_bytes=in_bytes,
        **run_kw,
    )
    out = []
    for raw, s in res["images"]:
        gen_im = (await asyncio.to_thread(bytes_to_image, raw)).convert("RGB")
        if gen_im.size != canvas.size:
            gen_im = await asyncio.to_thread(gen_im.resize, canvas.size, Image.Resampling.LANCZOS)
        out.append((await asyncio.to_thread(Image.composite, gen_im, canvas, mask), int(s)))
    return out


async def execute_pipeline(
    *,
    backend,
    profile: dict,
    spec: dict,
    input_store,
    adetailer_dirs: list[Path],
    sam_dirs: list[Path] | None = None,
    available_models=None,
    available_loras=None,
    available_modules=None,
    set_stage,
    on_progress,
    on_preview,
    save_image,
    cancel_event: asyncio.Event,
) -> dict:
    """パイプライン全体を実行し、{"saved": int, "warnings": list[str]} を返す。"""
    mode = (spec.get("mode") or "txt2img").lower()
    submit_params = dict(spec["submit_params"])
    saved_base = dict(spec["saved_params"])
    i2i = spec.get("i2i") or {}
    hires = spec.get("hires") or {}
    ad = spec.get("adetailer") or {}

    hires_active = (mode == "upscale") or (bool(hires.get("enabled")) and mode in ("txt2img", "img2img"))
    hires_refine = bool(hires.get("refine", True)) if mode == "upscale" else True

    ad_units_raw = [
        (int(u.get("unit") or (idx + 1)), u)
        for idx, u in enumerate(ad.get("units") or [])
        if u.get("enabled") and (u.get("model") or "").strip()
    ]
    ad_active = bool(ad.get("enabled") or mode == "adetailer") and len(ad_units_raw) > 0
    if mode == "adetailer" and not ad_active:
        raise BackendError(tr("server.common.afterDetailerHasNoEnabled"), 400)

    has_post = hires_active or ad_active

    # 3段目で使う検出モデルとランタイムを先に検証（1段目を無駄に走らせないため）
    resolved_units: list[tuple[int, dict, Path, Path | None]] = []
    if ad_active:
        rt = detector.runtime_status()
        if not rt["available"]:
            raise BackendError(rt["error"] or tr("server.common.detectionRuntimeNotAvailable"), 400)
        for slot, u in ad_units_raw:
            mp = detector.find_model_path(u["model"], adetailer_dirs)
            if not mp:
                raise BackendError(
                    tr("server.pipeline.afterDetailerDetectionModelNot", model=u['model']),
                    400,
                )
            sam_path: Path | None = None
            if u.get("use_sam"):
                try:
                    sam_path = detector.resolve_sam_target(str(u.get("sam_model") or "sam2.1_t.pt"), sam_dirs or [])
                except ValueError as e:
                    raise BackendError(str(e), 400)
            resolved_units.append((slot, u, mp, sam_path))

    warnings: list[str] = []
    stage1_results: list[tuple[Image.Image, int]] = []
    stage1_params_extra: dict = {}
    stage1_before_url: str | None = None
    stage1_mask_url: str | None = None

    if cancel_event.is_set():
        raise StepInterrupted()

    # ---------- 1段目 ----------
    if mode in ("adetailer", "upscale"):
        img_id = i2i.get("image_id")
        if not img_id:
            err_key = "server.pipeline.noImageGivenRunUpscale" if mode == "upscale" else "server.pipeline.noImageGivenRunAfter"
            raise BackendError(tr(err_key), 400)
        try:
            src_img = await asyncio.to_thread(input_store.load_image, img_id)
        except FileNotFoundError as e:
            raise BackendError(str(e), 404)
        seed0 = submit_params.get("seed")
        if seed0 is None or seed0 < 0:
            seed0 = 0
        stage1_results = [(src_img.convert("RGB"), int(seed0))]
        stage1_params_extra["width"] = src_img.width
        stage1_params_extra["height"] = src_img.height
        stage1_before_url = i2i.get("source_url") or f"/api/inputs/{img_id}"

    elif mode == "txt2img":
        await set_stage(tr("server.pipeline.n12GeneratingTxt2img") if has_post else tr("server.pipeline.generatingTxt2img"))
        res = await backend.run_step(
            {**submit_params, "mode": "txt2img"},
            profile,
            available_models=available_models,
            available_loras=available_loras,
            available_modules=available_modules,
            on_progress=on_progress,
            on_preview=on_preview,
            cancel_event=cancel_event,
        )
        for raw, s in res["images"]:
            stage1_results.append((await asyncio.to_thread(bytes_to_image, raw), int(s)))

    elif mode == "img2img":
        img_id = i2i.get("image_id")
        if not img_id:
            raise BackendError(tr("server.pipeline.chooseInputImageImg2img"), 400)
        try:
            src_img = await asyncio.to_thread(input_store.load_image, img_id)
        except FileNotFoundError as e:
            raise BackendError(str(e), 404)

        tw, th = compute_target_size(
            src_img.width,
            src_img.height,
            i2i.get("size_mode", "match"),
            submit_params.get("width"),
            submit_params.get("height"),
            i2i.get("scale", 1.0),
        )
        if src_img.size != (tw, th):
            in_img = await asyncio.to_thread(src_img.resize, (tw, th), Image.Resampling.LANCZOS)
        else:
            in_img = src_img.convert("RGB")
        in_bytes = await asyncio.to_thread(image_to_png_bytes, in_img)
        denoise = max(0.01, min(1.0, float(i2i.get("denoise", 0.55))))

        await set_stage(tr("server.pipeline.n12GeneratingImg2img") if has_post else tr("server.pipeline.generatingImg2img"))
        res = await backend.run_step(
            {**submit_params, "mode": "img2img", "width": tw, "height": th, "denoise": denoise},
            profile,
            input_image_bytes=in_bytes,
            available_models=available_models,
            available_loras=available_loras,
            available_modules=available_modules,
            on_progress=on_progress,
            on_preview=on_preview,
            cancel_event=cancel_event,
        )
        for raw, s in res["images"]:
            stage1_results.append((await asyncio.to_thread(bytes_to_image, raw), int(s)))
        stage1_params_extra.update(width=tw, height=th, denoise=denoise, mode="img2img")
        stage1_before_url = i2i.get("source_url") or f"/api/inputs/{img_id}"

    elif mode == "inpaint":
        img_id = i2i.get("image_id")
        mask_id = i2i.get("mask_id")
        if not img_id:
            raise BackendError(tr("server.pipeline.chooseInputImageInpaint"), 400)
        if not mask_id:
            raise BackendError(tr("server.pipeline.noMaskDrawnPaintArea"), 400)
        try:
            src_img = await asyncio.to_thread(input_store.load_image, img_id)
            mask_img = await asyncio.to_thread(input_store.load_image, mask_id)
        except FileNotFoundError as e:
            raise BackendError(str(e), 404)

        tw, th = compute_target_size(
            src_img.width,
            src_img.height,
            i2i.get("size_mode", "match"),
            submit_params.get("width"),
            submit_params.get("height"),
            i2i.get("scale", 1.0),
        )
        base_img = (
            await asyncio.to_thread(src_img.resize, (tw, th), Image.Resampling.LANCZOS)
            if src_img.size != (tw, th)
            else src_img.convert("RGB")
        )

        only_masked = bool(i2i.get("inpaint_only_masked", True))
        padding = int(i2i.get("inpaint_padding", 32))
        resolution = int(i2i.get("inpaint_resolution", 1024))
        mask_blur = int(i2i.get("mask_blur", 8))
        mask_dilation = int(i2i.get("mask_dilation", 4))
        mask_invert = bool(i2i.get("mask_invert", False))
        denoise = max(0.01, min(1.0, float(i2i.get("denoise", 0.65))))

        plan = await asyncio.to_thread(
            plan_crop,
            base_img,
            mask_img,
            padding=padding,
            resolution=resolution,
            mask_blur=mask_blur,
            mask_dilation=mask_dilation,
            mask_invert=mask_invert,
            only_masked=only_masked,
        )
        if plan is None:
            raise BackendError(tr("server.pipeline.maskEmptyPaintAreaFix"), 400)

        in_bytes = await asyncio.to_thread(image_to_png_bytes, plan.crop_image)
        mask_bytes = await asyncio.to_thread(image_to_png_bytes, plan.crop_mask)

        await set_stage(tr("server.pipeline.n12GeneratingInpaint") if ad_active else tr("server.pipeline.generatingInpaint"))
        res = await backend.run_step(
            {
                **submit_params,
                "mode": "inpaint",
                "width": plan.infer_w,
                "height": plan.infer_h,
                "denoise": denoise,
            },
            profile,
            input_image_bytes=in_bytes,
            mask_image_bytes=mask_bytes,
            available_models=available_models,
            available_loras=available_loras,
            available_modules=available_modules,
            on_progress=on_progress,
            on_preview=on_preview,
            cancel_event=cancel_event,
        )
        for raw, s in res["images"]:
            gen_im = await asyncio.to_thread(bytes_to_image, raw)
            stitched = await asyncio.to_thread(stitch_crop, base_img, gen_im, plan)
            stage1_results.append((stitched, int(s)))

        stage1_params_extra.update(
            width=base_img.width,
            height=base_img.height,
            denoise=denoise,
            mode="inpaint",
            mask_blur=mask_blur,
            inpaint_only_masked=only_masked,
            inpaint_padding=padding,
        )
        stage1_before_url = i2i.get("source_url") or f"/api/inputs/{img_id}"
        eff_mask = await asyncio.to_thread(
            prepare_mask,
            mask_img,
            base_img.size,
            invert=mask_invert,
            dilation=mask_dilation,
        )
        eff_mask_info = await asyncio.to_thread(input_store.save_image, eff_mask, prefix="effmask", as_mask=True)
        stage1_mask_url = eff_mask_info["url"]

    elif mode == "outpaint":
        # 画像を広げて余白を埋め、広げた部分（と元の端）を描き直す。生成は inpaint として送る
        img_id = i2i.get("image_id")
        if not img_id:
            raise BackendError(tr("server.pipeline.chooseInputImageOutpaint"), 400)
        try:
            src_img = await asyncio.to_thread(input_store.load_image, img_id)
        except FileNotFoundError as e:
            raise BackendError(str(e), 404)
        src_img = src_img.convert("RGB")
        pads = outpaint_mod.normalize_pads(i2i.get("outpaint"), src_img.width, src_img.height)
        if not pads.any:
            raise BackendError(tr("server.pipeline.outpaintNoArea"), 400)
        overlap = _int_or(i2i.get("outpaint_overlap"), outpaint_mod.DEFAULT_OVERLAP, 0, 256)
        denoise = _float_or(i2i.get("denoise"), 1.0, 0.01, 1.0)

        # マスクは境目のなだらかさまで作ってあるので、ここではぼかさない（生成にも貼り戻しにもそのまま使う）
        op_mask = await asyncio.to_thread(outpaint_mod.outpaint_mask, src_img.size, pads, overlap)
        # 参考画像方式（Forge＋Anima）が使えて、その LoRA があればそちらで描く。なければふつうの方式
        ref_lora = await outpaint_reference_lora(backend, profile)
        use_ref = ref_lora is not None
        if use_ref:
            ref_loras = _loras_for_reference(available_loras, ref_lora)
            await _outpaint_by_reference(
                backend, profile, {**submit_params, "positive": outpaint_mod.with_extend_lora(submit_params.get("positive", ""), ref_lora)},
                src_img, pads, overlap, op_mask, stage1_results,
                gradual=bool(i2i.get("outpaint_gradual")),
                set_stage=set_stage, ad_active=ad_active,
                available_models=available_models, available_loras=ref_loras,
                available_modules=available_modules, on_progress=on_progress,
                on_preview=on_preview, cancel_event=cancel_event,
            )
            padded_size = (src_img.width + pads.left + pads.right, src_img.height + pads.top + pads.bottom)
            denoise = 1.0
        else:
            padded_size = await _outpaint_by_inpaint(
                backend, profile, submit_params, src_img, pads, op_mask, denoise, stage1_results,
                set_stage=set_stage, ad_active=ad_active,
                available_models=available_models, available_loras=available_loras,
                available_modules=available_modules, on_progress=on_progress,
                on_preview=on_preview, cancel_event=cancel_event,
            )

        stage1_params_extra.update(
            width=padded_size[0],
            height=padded_size[1],
            denoise=denoise,
            mode="outpaint",
            outpaint=pads.as_dict(),
            outpaint_overlap=overlap,
            outpaint_method="reference" if use_ref else "inpaint",
            outpaint_gradual=bool(use_ref and i2i.get("outpaint_gradual")),
        )
        # 比べる元画像は、仕上がりと同じ大きさに広げて余白を暗い灰色にしたもの（どこを描き足したか分かるように）
        before_img = Image.new("RGB", padded_size, (40, 42, 48))
        before_img.paste(src_img, (pads.left, pads.top))
        before_info = await asyncio.to_thread(input_store.save_image, before_img, prefix="opbefore")
        stage1_before_url = before_info["url"]
        mask_info = await asyncio.to_thread(input_store.save_image, op_mask, prefix="effmask", as_mask=True)
        stage1_mask_url = mask_info["url"]
    else:
        raise BackendError(tr("server.pipeline.unsupportedGenerationMode", mode=mode), 400)

    # ---------- 2段目（Hires.fix / 単体アップスケール） ----------
    stage2_items: list[dict] = []
    if hires_active:
        hr_upscaler = str(hires.get("upscaler") or "Lanczos").strip() or "Lanczos"
        hr_size_mode = (hires.get("size_mode") or "scale").lower()
        hr_scale = max(0.25, min(8.0, float(hires.get("scale") or 1.5)))
        hr_width = hires.get("width")
        hr_height = hires.get("height")
        hr_denoise = max(0.01, min(1.0, float(hires.get("denoise") if hires.get("denoise") is not None else 0.45)))
        hr_steps = int(hires.get("steps") or 0) or None
        hr_cfg = float(hires["cfg"]) if hires.get("cfg") not in (None, "") else None
        hr_sampler = str(hires.get("sampler_name") or "").strip() or None
        hr_scheduler = str(hires.get("scheduler") or "").strip() or None
        hr_keep_before = (hires.get("keep_before") or "none").lower()
        if hr_keep_before not in ("none", "temp", "save"):
            hr_keep_before = "none"

        total_hr = len(stage1_results)
        for img_idx, (base_img, base_seed) in enumerate(stage1_results):
            if cancel_event.is_set():
                raise StepInterrupted()
            img_prefix = f"({img_idx + 1}/{total_hr}) " if total_hr > 1 else ""
            before_url = stage1_before_url
            if mode != "upscale" and hr_keep_before in ("temp", "save"):
                before_params = {**saved_base, **stage1_params_extra, "seed": base_seed, "width": base_img.width, "height": base_img.height}
                before_bytes = await asyncio.to_thread(image_to_png_bytes, base_img)
                before_url = await save_image(
                    before_bytes,
                    before_params,
                    save_mode_override=hr_keep_before,
                    extra={"is_before": True},
                )

            tw, th = compute_upscale_size(
                base_img.width,
                base_img.height,
                size_mode=hr_size_mode,
                scale=hr_scale,
                width=hr_width,
                height=hr_height,
            )
            eff_scale = round(tw / max(1, base_img.width), 3)

            # 2a: 独立した拡大ステージ（Pixel Upscale）
            await set_stage(tr("server.pipeline.upscalingPixels", img_prefix=img_prefix, upscaler=hr_upscaler, w=tw, h=th))
            up_img = await stage_upscale_pixels(
                base_img,
                tw,
                th,
                upscaler=hr_upscaler,
                backend=backend,
                cancel_event=cancel_event,
            )

            # 2b: 独立した再描画ステージ（2nd pass img2img）
            if hires_refine:
                await set_stage(tr("server.pipeline.hiresRefining", img_prefix=img_prefix, w=tw, h=th))
                up_img = await stage_refine_pass(
                    up_img,
                    submit_params=submit_params,
                    profile=profile,
                    backend=backend,
                    denoise=hr_denoise,
                    steps=hr_steps,
                    cfg=hr_cfg,
                    sampler_name=hr_sampler,
                    scheduler=hr_scheduler,
                    seed=base_seed,
                    tile_opts=hires.get("tile"),
                    available_models=available_models,
                    available_loras=available_loras,
                    available_modules=available_modules,
                    on_progress=on_progress,
                    on_preview=on_preview,
                    cancel_event=cancel_event,
                )

            hires_meta = {
                "upscaler": hr_upscaler,
                "scale": eff_scale,
                "size_mode": hr_size_mode,
                "src_width": base_img.width,
                "src_height": base_img.height,
                "width": up_img.width,
                "height": up_img.height,
                "refine": hires_refine,
            }
            if hires_refine:
                hires_meta["denoise"] = hr_denoise
                if hr_steps:
                    hires_meta["steps"] = hr_steps
                if hr_cfg is not None:
                    hires_meta["cfg"] = hr_cfg
                if hr_sampler:
                    hires_meta["sampler_name"] = hr_sampler
                if hr_scheduler:
                    hires_meta["scheduler"] = hr_scheduler

            stage2_items.append({
                "img": up_img,
                "seed": base_seed,
                "before_url": before_url,
                "hires_meta": hires_meta,
            })
    else:
        for img, s in stage1_results:
            stage2_items.append({
                "img": img,
                "seed": s,
                "before_url": stage1_before_url,
                "hires_meta": None,
            })

    # ---------- 3段目（After Detailer なしならそのまま保存） ----------
    saved_count = 0
    if not ad_active:
        for item in stage2_items:
            img = item["img"]
            s = item["seed"]
            p_out = {**saved_base, **stage1_params_extra, "seed": s, "width": img.width, "height": img.height}
            if item["hires_meta"]:
                p_out["hires"] = item["hires_meta"]
            raw_out = await asyncio.to_thread(image_to_png_bytes, img)
            await save_image(
                raw_out,
                p_out,
                extra={
                    "before_url": item["before_url"],
                    "mask_url": stage1_mask_url,
                    "hires_applied": bool(item["hires_meta"]),
                },
            )
            saved_count += 1
        return {"saved": saved_count, "warnings": warnings}

    keep_before = (ad.get("keep_before") or "temp").lower()
    if keep_before not in ("none", "temp", "save"):
        keep_before = "temp"

    total_imgs = len(stage2_items)
    for img_idx, s2 in enumerate(stage2_items):
        base_img = s2["img"]
        base_seed = s2["seed"]
        if cancel_event.is_set():
            raise StepInterrupted()

        before_url = s2["before_url"]
        if mode not in ("adetailer", "upscale") and not before_url and keep_before in ("temp", "save"):
            before_params = {**saved_base, **stage1_params_extra, "seed": base_seed, "width": base_img.width, "height": base_img.height}
            if s2["hires_meta"]:
                before_params["hires"] = s2["hires_meta"]
            before_bytes = await asyncio.to_thread(image_to_png_bytes, base_img)
            before_url = await save_image(
                before_bytes,
                before_params,
                save_mode_override=keep_before,
                extra={"is_before": True},
            )

        cur_img = base_img
        applied_meta: list[dict] = []
        ad_combined_mask = Image.new("L", cur_img.size, 0)
        ad_mask_layers: list[dict] = []
        has_ad_mask = False
        img_prefix = f"({img_idx + 1}/{total_imgs}) " if total_imgs > 1 else ""

        for u_idx, (slot, u, model_path, sam_path) in enumerate(resolved_units):
            if cancel_event.is_set():
                raise StepInterrupted()
            short = _short_model(u["model"])
            await set_stage(tr("server.pipeline.n22ADetailerDetecting", img_prefix=img_prefix, short=short))
            dets = await asyncio.to_thread(
                detector.detect,
                cur_img,
                model_path,
                confidence=float(u.get("confidence", 0.3)),
                max_detections=int(u.get("max_detections", 4)),
                sort_by=u.get("sort_by", "area"),
                min_area_ratio=float(u.get("min_area_ratio", 0.001)),
            )
            u_sam_model = str(u.get("sam_model") or "sam2.1_t.pt")
            try:
                u_sam_thr = max(-8.0, min(8.0, float(u.get("sam_mask_threshold", 0.0) or 0.0)))
            except (TypeError, ValueError):
                u_sam_thr = 0.0
            if dets and sam_path is not None:
                if cancel_event.is_set():
                    raise StepInterrupted()
                await set_stage(tr("server.pipeline.n22ADetailerRefiningSAM", img_prefix=img_prefix, short=short))
                try:
                    dets = await asyncio.to_thread(
                        detector.refine_with_sam,
                        cur_img,
                        dets,
                        sam_path,
                        mask_threshold=u_sam_thr,
                    )
                except Exception as e:
                    raise BackendError(tr("server.ad.samEdgeRefinementFailed", e=e), 500)
            u_denoise = max(0.01, min(1.0, float(u.get("denoise", 0.4))))
            u_pad = int(u.get("padding", 32))
            u_res = int(u.get("resolution", 768))
            u_blur = int(u.get("mask_blur", 8))
            u_dil = int(u.get("mask_dilation", 4))
            u_prompt_mode = u.get("prompt_mode", "override")
            eff_pos = _merge_prompt(submit_params.get("positive", ""), u.get("expanded_prompt", u.get("prompt", "")), u_prompt_mode)
            eff_neg = _merge_prompt(submit_params.get("negative", ""), u.get("expanded_negative", u.get("negative_prompt", "")), u_prompt_mode)
            u_steps = u.get("steps")
            u_cfg = u.get("cfg")

            unit_meta = {
                "unit": slot,
                "model": u["model"],
                "prompt": (u.get("expanded_prompt") or u.get("prompt") or "").strip(),
                "negative_prompt": (u.get("expanded_negative") or u.get("negative_prompt") or "").strip(),
                "confidence": float(u.get("confidence", 0.3)),
                "mask_dilation": u_dil,
                "mask_blur": u_blur,
                "denoise": u_denoise,
                "padding": u_pad,
                "resolution": u_res,
                "detected": 0,
            }
            if sam_path is not None:
                unit_meta["use_sam"] = True
                unit_meta["sam_model"] = u_sam_model
                unit_meta["sam_mask_threshold"] = u_sam_thr
            if not dets:
                warnings.append(tr("server.pipeline.adetailerUnitDetectedNothing", slot=slot, short=short))
                ad_mask_layers.append({
                    "unit": slot,
                    "label": f"Unit {slot}",
                    "model": short,
                    "url": None,
                    "detected": 0,
                })
                applied_meta.append(unit_meta)
                continue

            any_applied = False
            applied_count = 0
            unit_mask = Image.new("L", cur_img.size, 0)
            for d_idx, det in enumerate(dets):
                if cancel_event.is_set():
                    raise StepInterrupted()
                await set_stage(tr("server.pipeline.n22ADetailerFixing", img_prefix=img_prefix, short=short, i=d_idx + 1, n=len(dets)))
                plan = await asyncio.to_thread(
                    plan_crop,
                    cur_img,
                    det.mask,
                    padding=u_pad,
                    resolution=u_res,
                    mask_blur=u_blur,
                    mask_dilation=u_dil,
                    mask_invert=False,
                    only_masked=True,
                )
                if plan is None:
                    continue
                in_bytes = await asyncio.to_thread(image_to_png_bytes, plan.crop_image)
                mask_bytes = await asyncio.to_thread(image_to_png_bytes, plan.crop_mask)
                step_p = {
                    **submit_params,
                    "spectrum": None,  # ADetailer の部分描き直しには掛けない
                    "mode": "inpaint",
                    "positive": eff_pos,
                    "negative": eff_neg,
                    "width": plan.infer_w,
                    "height": plan.infer_h,
                    "batch_size": 1,
                    "denoise": u_denoise,
                    "seed": (base_seed + (u_idx + 1) * 1000 + d_idx) if base_seed is not None else -1,
                }
                if u_steps:
                    step_p["steps"] = int(u_steps)
                if u_cfg is not None:
                    step_p["cfg"] = float(u_cfg)

                res2 = await backend.run_step(
                    step_p,
                    profile,
                    input_image_bytes=in_bytes,
                    mask_image_bytes=mask_bytes,
                    available_models=available_models,
                    available_loras=available_loras,
                    available_modules=available_modules,
                    on_progress=on_progress,
                    on_preview=on_preview,
                    cancel_event=cancel_event,
                )
                gen_im = await asyncio.to_thread(bytes_to_image, res2["images"][0][0])
                cur_img = await asyncio.to_thread(stitch_crop, cur_img, gen_im, plan)
                det_eff_mask = await asyncio.to_thread(prepare_mask, det.mask, cur_img.size, dilation=u_dil)
                unit_mask = ImageChops.lighter(unit_mask, det_eff_mask)
                ad_combined_mask = ImageChops.lighter(ad_combined_mask, det_eff_mask)
                has_ad_mask = True
                any_applied = True
                applied_count += 1

            if any_applied:
                um_info = await asyncio.to_thread(
                    input_store.save_image,
                    unit_mask,
                    prefix=f"admask_u{slot}",
                    as_mask=True,
                )
                ad_mask_layers.append({
                    "unit": slot,
                    "label": f"Unit {slot}",
                    "model": short,
                    "url": um_info["url"],
                    "detected": applied_count,
                })
                unit_meta["detected"] = applied_count
                applied_meta.append(unit_meta)
            else:
                ad_mask_layers.append({
                    "unit": slot,
                    "label": f"Unit {slot}",
                    "model": short,
                    "url": None,
                    "detected": 0,
                })
                applied_meta.append(unit_meta)

        final_mask_url = stage1_mask_url
        mask_layers: list[dict] = []
        if stage1_mask_url:
            mask_layers.append({"unit": 0, "label": mode, "model": "", "url": stage1_mask_url, "detected": 1})
        if has_ad_mask:
            ad_m_info = await asyncio.to_thread(input_store.save_image, ad_combined_mask, prefix="admask", as_mask=True)
            final_mask_url = ad_m_info["url"]
        if ad_mask_layers:
            mask_layers.extend(ad_mask_layers)

        final_params = {
            **saved_base,
            **stage1_params_extra,
            "seed": base_seed,
            "width": cur_img.width,
            "height": cur_img.height,
        }
        if s2["hires_meta"]:
            final_params["hires"] = s2["hires_meta"]
        if applied_meta:
            final_params["adetailer"] = applied_meta
        final_bytes = await asyncio.to_thread(image_to_png_bytes, cur_img)
        await save_image(
            final_bytes,
            final_params,
            extra={
                "before_url": before_url or stage1_before_url,
                "mask_url": final_mask_url,
                "mask_layers": mask_layers if mask_layers else None,
                "adetailer_applied": any((m.get("detected") or 0) > 0 for m in applied_meta),
                "hires_applied": bool(s2["hires_meta"]),
            },
        )
        saved_count += 1

    return {"saved": saved_count, "warnings": warnings}


async def execute_xyplot(
    *,
    job_id: str,
    backends: dict,
    default_backend_id: str,
    profile_id: str | None,
    profile: dict,
    spec: dict,
    input_store,
    adetailer_dirs: list[Path],
    sam_dirs: list[Path] | None = None,
    backend_resources: dict,
    prepare_backend,
    record_loaded,
    estimate_bytes_fn,
    model_sig_fn,
    prompt_store_fn,
    set_stage,
    on_progress,
    on_preview,
    save_image,
    emit_event,
    cancel_event: asyncio.Event,
) -> dict:
    """X/Y/Z Plot 全体を 1 つのパイプラインジョブとして実行し、グリッド画像を合成保存する。"""
    plan = spec["xy_plan"]
    xy_opts = spec.get("xy_opts") or {}
    save_grid = bool(xy_opts.get("save_grid", True))
    draw_legend = bool(xy_opts.get("draw_legend", True))
    cell_save_mode = str(xy_opts.get("cell_save_mode") or "temp").lower()
    if cell_save_mode not in ("none", "temp", "save"):
        cell_save_mode = "temp"
    expand_per_cell = bool(xy_opts.get("expand_per_cell", False))
    # 1 軸だけのとき結合画像を折り返して並べる（既定オン）
    wrap_single = bool(xy_opts.get("wrap_single", True))

    axes = plan["axes"]
    nx, ny, nz = plan["dims"]
    total = plan["total"]
    cells = plan["cells"]

    await emit_event("xy_start", {
        "job_id": job_id,
        "dims": [nx, ny, nz],
        "total": total,
        # 全パターン生成は画面の XYZ Plot の設定ではなく、ここで決めた折り返しで表を並べる
        "wrap_single": wrap_single if xy_opts.get("pattern") else None,
        "axes": {
            k: {
                "type": axes[k]["type"],
                "title": axes[k]["title"],
                "labels": axes[k]["labels"],
            }
            for k in ("x", "y", "z")
        },
    })

    # grids[z][y][x] = PIL.Image | None
    grids: list[list[list[Image.Image | None]]] = [
        [[None for _ in range(nx)] for _ in range(ny)] for _ in range(nz)
    ]
    warnings: list[str] = []
    saved_total = 0
    done_count = 0
    interrupted = False

    base_submit = dict(spec["submit_params"])
    base_saved = dict(spec["saved_params"])
    base_i2i = dict(spec.get("i2i") or {})
    base_ad = dict(spec.get("adetailer") or {"enabled": False, "units": []})
    base_mode = spec.get("mode") or "txt2img"

    # ワイルドカード軸があるときは、セルごとにその行に決めてから展開する。
    # 「セルごとに展開」がオフなら、ほかのランダムな部分がセルどうしでそろうよう同じ種で展開する
    wild_axis = xy_mod.has_wildcard_axis(plan)
    wild_seed = None if expand_per_cell else int(xy_opts.get("wild_seed") or 0)
    pstore_data = prompt_store_fn(profile_id) if ((expand_per_cell or wild_axis) and prompt_store_fn) else None
    last_bid: str | None = None
    last_sig: tuple | None = None

    for idx, cell in enumerate(cells):
        if cancel_event.is_set():
            interrupted = True
            break

        sp, sv, c_i2i, c_prof, bid = xy_mod.apply_cell(
            base_submit, base_saved, base_i2i, profile, default_backend_id, cell
        )
        sp["batch_size"] = 1
        sv["batch_size"] = 1

        # セルごとの動的プロンプト展開（「セルごとに展開」がオンのとき・ワイルドカード軸があるとき）
        c_ad = base_ad
        if pstore_data is not None:
            pins = xy_mod.cell_pins(cell)

            def _expand(raw: str) -> str:
                out, w = pexp.expand(raw, pstore_data, pexp.WildcardPins(pins, wild_seed))
                warnings.extend(x for x in w if x not in warnings)
                return out

            for pkey, tkey in (("positive", "template"), ("negative", "negative_template")):
                # 展開前のテンプレートは sp にある（Prompt S/R・追記・LoRA 重みの軸を当てたあとのもの）
                raw_t = sp.get(pkey) or ""
                if pexp.has_dynamic(raw_t):
                    sv[tkey] = raw_t
                    sp[pkey] = sv[pkey] = _expand(raw_t)
                else:
                    # Prompt S/R などで展開するものがなくなったセルに、元のテンプレート（Template:）を残さない
                    sv[tkey] = None
            if wild_axis and base_ad.get("units"):
                # ADetailer のユニットのプロンプトにも同じ行を当てる（generate.py では展開せずに渡してある）
                units = []
                for u in base_ad["units"]:
                    u2 = dict(u)
                    if u2.get("enabled"):
                        for src, dst in (("prompt", "expanded_prompt"), ("negative_prompt", "expanded_negative")):
                            raw_u = str(u2.get(src) or "")
                            u2[dst] = _expand(raw_u) if pexp.has_dynamic(raw_u) else raw_u
                    units.append(u2)
                c_ad = {**base_ad, "units": units}

        backend = backends.get(bid)
        if not backend:
            raise BackendError(tr("server.common.unknownBackend", name=bid), 400)

        sig = model_sig_fn(profile_id, sp, c_prof)
        if (bid != last_bid or sig != last_sig) and prepare_backend is not None:
            m_bytes = await asyncio.to_thread(estimate_bytes_fn, profile_id, sp, c_prof)
            ok = await prepare_backend(bid, sig, m_bytes)
            if not ok:
                interrupted = True
                break
        else:
            m_bytes = 0

        res_map = backend_resources.get(bid) or {}
        cell_tag = f"[XY {idx + 1}/{total} · {backend.label}]"

        async def _cell_stage(msg: str):
            await set_stage(f"{cell_tag} {msg}" if msg else cell_tag)

        captured: list[tuple[bytes, dict, str | None]] = []

        async def _cell_save(raw: bytes, params: dict, *, save_mode_override: str | None = None, extra: dict | None = None):
            # ADetailer の元画像は xyplot のセル本体とは分けて扱う
            if extra and extra.get("is_before"):
                if cell_save_mode == "none":
                    return None
                return await save_image(raw, params, save_mode_override=save_mode_override or "temp", extra=extra)
            url = None
            if cell_save_mode != "none":
                url = await save_image(
                    raw,
                    params,
                    save_mode_override=cell_save_mode,
                    extra={**(extra or {}), "xy_cell": True, "xy_job_id": job_id},
                )
            captured.append((raw, params, url))
            return url

        cell_spec = {
            "mode": base_mode,
            "submit_params": sp,
            "saved_params": sv,
            "i2i": c_i2i,
            "adetailer": c_ad,
        }
        if spec.get("hires"):
            # 全パターン生成は Hires.fix も使う（X/Y/Z は spec に hires を入れないので今までどおり使わない）
            cell_spec["hires"] = spec["hires"]

        await _cell_stage(tr("server.pipeline.generating"))
        try:
            res = await execute_pipeline(
                backend=backend,
                profile=c_prof,
                spec=cell_spec,
                input_store=input_store,
                adetailer_dirs=adetailer_dirs,
                sam_dirs=sam_dirs,
                available_models=res_map.get("models"),
                available_loras=res_map.get("loras"),
                available_modules=res_map.get("modules"),
                set_stage=_cell_stage,
                on_progress=on_progress,
                on_preview=on_preview,
                save_image=_cell_save,
                cancel_event=cancel_event,
            )
        except StepInterrupted:
            interrupted = True
            break

        for w in res.get("warnings") or []:
            if w not in warnings:
                warnings.append(w)

        if record_loaded is not None:
            record_loaded(bid, sig, m_bytes, sp.get("checkpoint", ""))
        last_bid, last_sig = bid, sig

        if captured:
            raw_bytes, c_params, c_url = captured[-1]
            pil_im = await asyncio.to_thread(bytes_to_image, raw_bytes)
            grids[cell["z_idx"]][cell["y_idx"]][cell["x_idx"]] = pil_im
            done_count += 1
            if cell_save_mode != "none":
                saved_total += 1
            # ライブ表表示用にセル画像 URL が無い（残さない設定の）場合は input_store に一時保存して表示可能にする
            view_url = c_url
            if not view_url:
                info = await asyncio.to_thread(input_store.save_image, pil_im, prefix="xycell")
                view_url = info["url"]
            await emit_event("xy_cell", {
                "job_id": job_id,
                "x_idx": cell["x_idx"],
                "y_idx": cell["y_idx"],
                "z_idx": cell["z_idx"],
                "url": view_url,
                "temp": cell_save_mode == "temp",
                "ephemeral": cell_save_mode == "none",
                "params": c_params,
                "done": done_count,
                "total": total,
            })

    # 結合グリッド画像の合成・保存（途中中断でも1枚以上できていれば合成）
    if save_grid and done_count > 0:
        await set_stage(tr("server.pipeline.composingGridImage"))
        x_ax, y_ax, z_ax = axes["x"], axes["y"], axes["z"]
        for zi in range(nz):
            has_any = any(grids[zi][yi][xi] is not None for yi in range(ny) for xi in range(nx))
            if not has_any:
                continue
            z_banner = ""
            if z_ax["type"] != "none" and zi < len(z_ax["labels"]):
                z_banner = f"{z_ax['title']}: {z_ax['labels'][zi]}"
            grid_im = await asyncio.to_thread(
                xy_mod.render_grid_image,
                grids[zi],
                x_labels=x_ax["labels"],
                y_labels=y_ax["labels"],
                x_title=x_ax["title"] if x_ax["type"] != "none" else "",
                y_title=y_ax["title"] if y_ax["type"] != "none" else "",
                z_banner=z_banner,
                draw_legend=draw_legend,
                wrap_single=wrap_single,
            )
            grid_bytes = await asyncio.to_thread(image_to_png_bytes, grid_im)
            grid_params = {
                **base_saved,
                "width": grid_im.width,
                "height": grid_im.height,
                "batch_size": 1,
                "xy_plot": xy_mod.xy_summary_text(plan, z_idx=zi if z_ax["type"] != "none" else None),
            }
            grid_url = await save_image(
                grid_bytes,
                grid_params,
                extra={"xy_grid": True, "xy_job_id": job_id, "z_idx": zi},
            )
            saved_total += 1
            await emit_event("xy_grid", {
                "job_id": job_id,
                "z_idx": zi,
                "url": grid_url,
                "params": grid_params,
            })

    if interrupted:
        raise StepInterrupted()

    return {"saved": saved_total, "warnings": warnings}
