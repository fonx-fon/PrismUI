"""I2I（img2img / Inpaint）および After Detailer の 2 段階パイプライン実行エンジン。

1段目（txt2img / img2img / inpaint、または単発時は既存画像読込）
  ↓
2段目（CPU YOLO 検出 → cropstitch クロップ → バックエンド標準 Inpaint → フェザリング合成）
を 1 つのジョブとして直列実行し、進捗・プレビュー・中断・元画像比較を統一管理する。
"""
import asyncio
from pathlib import Path

import detector
from backends.base import BackendError, StepInterrupted
from cropstitch import (
    bytes_to_image,
    compute_target_size,
    image_to_png_bytes,
    plan_crop,
    prepare_mask,
    stitch_crop,
)
from PIL import Image, ImageChops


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


async def execute_pipeline(
    *,
    backend,
    profile: dict,
    spec: dict,
    input_store,
    adetailer_dirs: list[Path],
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
    ad = spec.get("adetailer") or {}

    ad_units_raw = [
        (int(u.get("unit") or (idx + 1)), u)
        for idx, u in enumerate(ad.get("units") or [])
        if u.get("enabled") and (u.get("model") or "").strip()
    ]
    ad_active = bool(ad.get("enabled") or mode == "adetailer") and len(ad_units_raw) > 0
    if mode == "adetailer" and not ad_active:
        raise BackendError("After Detailer の有効なユニット（検出モデル）がありません", 400)

    # 2段目で使う検出モデルとランタイムを先に検証（1段目を無駄に走らせないため）
    resolved_units: list[tuple[int, dict, Path]] = []
    if ad_active:
        rt = detector.runtime_status()
        if not rt["available"]:
            raise BackendError(rt["error"] or "検出ランタイムが利用できません", 400)
        for slot, u in ad_units_raw:
            mp = detector.find_model_path(u["model"], adetailer_dirs)
            if not mp:
                raise BackendError(
                    f"After Detailer の検出モデル「{u['model']}」が見つかりません。"
                    "設定の「モデル・フォルダ」で検出モデルフォルダを確認してください",
                    400,
                )
            resolved_units.append((slot, u, mp))

    warnings: list[str] = []
    stage1_results: list[tuple[Image.Image, int]] = []
    stage1_params_extra: dict = {}
    stage1_before_url: str | None = None
    stage1_mask_url: str | None = None

    if cancel_event.is_set():
        raise StepInterrupted()

    # ---------- 1段目 ----------
    if mode == "adetailer":
        img_id = i2i.get("image_id")
        if not img_id:
            raise BackendError("After Detailer を掛ける対象画像が指定されていません", 400)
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

    elif mode == "txt2img":
        await set_stage("[1/2] txt2img 生成中…" if ad_active else "txt2img 生成中…")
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
            raise BackendError("img2img の入力画像を選んでください", 400)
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

        await set_stage("[1/2] img2img 生成中…" if ad_active else "img2img 生成中…")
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
            raise BackendError("inpaint の入力画像を選んでください", 400)
        if not mask_id:
            raise BackendError("マスクが描かれていません。修正したい箇所を塗ってください", 400)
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
            raise BackendError("マスクが空です。修正したい箇所を塗ってください", 400)

        in_bytes = await asyncio.to_thread(image_to_png_bytes, plan.crop_image)
        mask_bytes = await asyncio.to_thread(image_to_png_bytes, plan.crop_mask)

        await set_stage("[1/2] inpaint 生成中…" if ad_active else "inpaint 生成中…")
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
    else:
        raise BackendError(f"未対応の生成モードです: {mode}", 400)

    # ---------- 2段目（After Detailer なしならそのまま保存） ----------
    saved_count = 0
    if not ad_active:
        for img, s in stage1_results:
            p_out = {**saved_base, **stage1_params_extra, "seed": s, "width": img.width, "height": img.height}
            raw_out = await asyncio.to_thread(image_to_png_bytes, img)
            await save_image(
                raw_out,
                p_out,
                extra={"before_url": stage1_before_url, "mask_url": stage1_mask_url},
            )
            saved_count += 1
        return {"saved": saved_count, "warnings": warnings}

    keep_before = (ad.get("keep_before") or "temp").lower()
    if keep_before not in ("none", "temp", "save"):
        keep_before = "temp"

    total_imgs = len(stage1_results)
    for img_idx, (base_img, base_seed) in enumerate(stage1_results):
        if cancel_event.is_set():
            raise StepInterrupted()

        before_url = (i2i.get("source_url") or f"/api/inputs/{i2i.get('image_id')}") if mode == "adetailer" else None
        if mode != "adetailer" and keep_before in ("temp", "save"):
            before_params = {**saved_base, **stage1_params_extra, "seed": base_seed}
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

        for u_idx, (slot, u, model_path) in enumerate(resolved_units):
            if cancel_event.is_set():
                raise StepInterrupted()
            short = _short_model(u["model"])
            await set_stage(f"[2/2] {img_prefix}ADetailer ({short}) 検出中…")
            dets = await asyncio.to_thread(
                detector.detect,
                cur_img,
                model_path,
                confidence=float(u.get("confidence", 0.3)),
                max_detections=int(u.get("max_detections", 4)),
                sort_by=u.get("sort_by", "area"),
                min_area_ratio=float(u.get("min_area_ratio", 0.001)),
            )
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
            if not dets:
                warnings.append(f"ADetailer（Unit {slot}: {short}）は対象を検出できませんでした")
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
                await set_stage(f"[2/2] {img_prefix}ADetailer ({short} {d_idx + 1}/{len(dets)}) 補正中…")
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
            mask_layers.append({"unit": 0, "label": "inpaint", "model": "", "url": stage1_mask_url, "detected": 1})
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
            },
        )
        saved_count += 1

    return {"saved": saved_count, "warnings": warnings}
