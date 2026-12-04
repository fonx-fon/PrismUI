"""I2I（img2img / Inpaint）および After Detailer の 2 段階パイプライン実行エンジン。

1段目（txt2img / img2img / inpaint、または単発時は既存画像読込）
  ↓
2段目（CPU YOLO 検出 → cropstitch クロップ → バックエンド標準 Inpaint → フェザリング合成）
を 1 つのジョブとして直列実行し、進捗・プレビュー・中断・元画像比較を統一管理する。
"""
import asyncio
from pathlib import Path

import detector
import promptexpand as pexp
import xyplot as xy_mod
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
from i18n import tr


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
        raise BackendError(tr("server.common.afterDetailerHasNoEnabled"), 400)

    # 2段目で使う検出モデルとランタイムを先に検証（1段目を無駄に走らせないため）
    resolved_units: list[tuple[int, dict, Path]] = []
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
            raise BackendError(tr("server.pipeline.noImageGivenRunAfter"), 400)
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
        await set_stage(tr("server.pipeline.n12GeneratingTxt2img") if ad_active else tr("server.pipeline.generatingTxt2img"))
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

        await set_stage(tr("server.pipeline.n12GeneratingImg2img") if ad_active else tr("server.pipeline.generatingImg2img"))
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
    else:
        raise BackendError(tr("server.pipeline.unsupportedGenerationMode", mode=mode), 400)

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

    axes = plan["axes"]
    nx, ny, nz = plan["dims"]
    total = plan["total"]
    cells = plan["cells"]

    await emit_event("xy_start", {
        "job_id": job_id,
        "dims": [nx, ny, nz],
        "total": total,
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

    pstore_data = prompt_store_fn() if (expand_per_cell and prompt_store_fn) else None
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

        # セルごとの動的プロンプト展開（オプションON時）
        if expand_per_cell and pstore_data is not None:
            for pkey, tkey in (("positive", "template"), ("negative", "negative_template")):
                raw_t = sv.get(tkey) or sp.get(pkey) or ""
                if pexp.has_dynamic(raw_t):
                    sv[tkey] = raw_t
                    expanded, w = pexp.expand(raw_t, pstore_data)
                    sp[pkey] = expanded
                    sv[pkey] = expanded
                    warnings += [x for x in w if x not in warnings]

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
            "adetailer": base_ad,
        }

        await _cell_stage(tr("server.pipeline.generating"))
        try:
            res = await execute_pipeline(
                backend=backend,
                profile=c_prof,
                spec=cell_spec,
                input_store=input_store,
                adetailer_dirs=adetailer_dirs,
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
