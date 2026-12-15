"""生成リクエストの受け付けとキュー操作"""
import random

from fastapi import APIRouter, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from PIL import Image
from pydantic import BaseModel

from gen import detector
from gen import outpaint as outpaint_mod
from gen import pipeline as pipe_mod
from prompt import promptexpand as pexp
from system import selfupdate
from gen import spectrum as spectrum_mod
from gen import xyplot as xy_mod
from backends import BackendError
from gen.jobs import model_sig
from modellib.modelscan import estimate_model_bytes
from services import engine_pending, get_backend, hub, input_store
from core.settings import CFG, PROFILE_DEFS, adetailer_dirs, backend_enabled, get_profile, pstore, sam_dirs
from core.i18n import tr

router = APIRouter()

# ---------- 生成 ----------
class GenReq(BaseModel):
    count: int = 1  # バッチ回数（この数だけキューに積む。シードは1ずつずらす）
    save_mode: str = "save"  # "save"（通常保存） / "temp"（一時保存）
    mode: str = "txt2img"  # "txt2img" | "img2img" | "inpaint" | "outpaint" | "adetailer" | "upscale"
    backend: str | None = None
    profile: str | None = None
    workflow: str | None = None
    positive: str = ""
    negative: str = ""
    width: int | None = None
    height: int | None = None
    steps: int | None = None
    cfg: float | None = None
    seed: int | None = None
    sampler_name: str | None = None
    scheduler: str | None = None
    batch_size: int | None = None
    checkpoint: str | None = None
    i2i: dict | None = None
    hires: dict | None = None
    adetailer: dict | None = None
    xyplot: dict | None = None
    all_patterns: bool = False  # 全パターン生成（1 つ選ぶランダム要素を総当たりにする。X/Y/Z が有効なときは使わない）
    spectrum: dict | None = None  # Spectrum（高速化）。spectrum.normalize で範囲内に収める
    clip_skip: int | None = None  # A1111 と同じ数え方（1 = 最後の層）。使えないプロファイルでは捨てる


def normalize_clip_skip(value, pid: str) -> int | None:
    """ClipSkip を 1〜12 に収める。CLIP を使わないプロファイル（Anima）や値がないときは None（送らない・書かない）"""
    if not PROFILE_DEFS.get(pid, {}).get("clip_skip") or value is None:
        return None
    try:
        return max(1, min(12, int(value)))
    except (TypeError, ValueError):
        return None


@router.get("/api/outpaint/method")
async def outpaint_method(backend: str | None = None, profile: str | None = None, refresh: bool = False):
    """Outpaint をどの方式で描くか（画面の案内用）。reference: 参考画像方式 / inpaint: ふつうの方式。
    参考画像方式が使えるのに LoRA がないときは lora_missing と、ダウンロードする Civitai のモデル ID を返す。
    refresh は LoRA を入れた・消したあと（バックエンドの LoRA 一覧を読み直す。重いので、そのときだけ）"""
    b = get_backend(backend)
    _pid, prof = get_profile(profile)
    capable = await b.supports_reference(prof)
    lora = await b.find_lora(outpaint_mod.is_extend_lora, refresh=refresh) if capable else None
    return {
        "method": "reference" if lora else "inpaint",
        "lora_missing": bool(capable and not lora),
        "lora_model_id": outpaint_mod.EXTEND_LORA_MODEL_ID,
    }


def _all_patterns(base: dict, count: int) -> tuple[list[dict], list[str]]:
    pats, warns, over = xy_mod.expand_patterns(base.get("positive") or "", base.get("negative") or "", count, pstore())
    if over:
        raise ValueError(tr("server.generate.tooManyPatterns", n=len(pats), count=count, max=xy_mod.MAX_CELLS))
    return pats, warns


def _require_enabled(b) -> None:
    """設定で「使わない」にしたバックエンドでは生成しない（PUT /api/backend が切り替えを断るのと同じ）"""
    if not backend_enabled(b.id):
        raise HTTPException(400, tr("server.generate.backendDisabled", label=b.label))


@router.post("/api/generate")
async def generate(req: GenReq, request: Request):
    selfupdate.ensure_not_updating()
    b = get_backend(req.backend)
    _require_enabled(b)
    pid, prof = get_profile(req.profile)
    base = req.model_dump()
    count = max(1, min(base.pop("count") or 1, 100))
    save_mode = "temp" if base.pop("save_mode", "save") == "temp" else "save"
    gen_mode = (base.pop("mode", "txt2img") or "txt2img").lower()
    if gen_mode not in ("txt2img", "img2img", "inpaint", "outpaint", "adetailer", "upscale"):
        raise HTTPException(400, tr("server.generate.unknownGenerationMode", gen_mode=gen_mode))
    i2i_req = dict(base.pop("i2i", None) or {})
    hires_req = dict(base.pop("hires", None) or {})
    ad_req = dict(base.pop("adetailer", None) or {})
    xy_req = dict(base.pop("xyplot", None) or {})
    xy_active = bool(xy_req.get("enabled"))
    pat_req = bool(base.pop("all_patterns", False))
    base.pop("backend", None)
    base.pop("profile", None)
    base["spectrum"] = spectrum_mod.normalize(base.get("spectrum"))
    base["clip_skip"] = normalize_clip_skip(base.get("clip_skip"), pid)
    if not base.get("workflow"):
        base["workflow"] = prof.get("comfy_workflow") or "txt2img"

    hires_active = (gen_mode == "upscale") or (bool(hires_req.get("enabled")) and gen_mode in ("txt2img", "img2img"))
    hires_refine = bool(hires_req.get("refine", True)) if gen_mode == "upscale" else True
    ad_units_in = [dict(u) for u in (ad_req.get("units") or []) if isinstance(u, dict)]
    ad_active = bool(ad_req.get("enabled") or gen_mode == "adetailer") and any(
        u.get("enabled") and (u.get("model") or "").strip() for u in ad_units_in
    )
    needs_diffusion = not (gen_mode == "upscale" and not hires_refine and not ad_active)
    # 全パターン生成は X/Y/Z が有効なときと、プロンプトを使わない Upscale（再描画も ADetailer もなし）では使わない
    pat_active = pat_req and not xy_active and needs_diffusion
    use_pipeline = (gen_mode != "txt2img") or hires_active or ad_active or xy_active or pat_active

    hr_up_name = str(hires_req.get("upscaler") or "Lanczos").strip()
    needs_backend = needs_diffusion or (hires_active and not pipe_mod.is_builtin_upscaler(hr_up_name))
    pre_warnings: list[str] = []
    # 入力画像・マスク・ADetailer モデルの事前チェック（キューに積む前に即時エラー返却）
    if gen_mode in ("img2img", "inpaint", "outpaint", "adetailer", "upscale"):
        img_id = i2i_req.get("image_id")
        if not img_id:
            raise HTTPException(400, tr("server.generate.noInputImageSet"))
        if not input_store.get_path(img_id):
            raise HTTPException(404, tr("server.ad.inputImageNotFound"))
    if gen_mode == "inpaint":
        mask_id = i2i_req.get("mask_id")
        if not mask_id:
            raise HTTPException(400, tr("server.generate.noMaskDrawnPaintArea"))
        if not input_store.get_path(mask_id):
            raise HTTPException(404, tr("server.generate.noMaskDrawnPaintArea"))
    if gen_mode == "outpaint":
        # 広げる幅がすべて 0 なら、キューに積む前に止める（丸めたあとで 0 になる場合も含む）
        def _pads_any() -> bool:
            with Image.open(input_store.get_path(i2i_req.get("image_id"))) as im:
                w, h = im.size
            return outpaint_mod.normalize_pads(i2i_req.get("outpaint"), w, h).any
        if not await run_in_threadpool(_pads_any):
            raise HTTPException(400, tr("server.pipeline.outpaintNoArea"))
    if gen_mode == "adetailer" and not ad_active:
        raise HTTPException(400, tr("server.common.afterDetailerHasNoEnabled"))
    if ad_active:
        rt = detector.runtime_status()
        if not rt["available"]:
            raise HTTPException(400, rt["error"] or tr("server.generate.afterDetailerDetectionRuntimeNot"))
        dirs = adetailer_dirs()
        sdirs = sam_dirs()
        for u in ad_units_in:
            if u.get("enabled") and (u.get("model") or "").strip():
                if not detector.find_model_path(u["model"], dirs):
                    raise HTTPException(
                        400,
                        tr("server.generate.afterDetailerDetectionModelNot", model=u['model']),
                    )
                if u.get("use_sam"):
                    try:
                        detector.resolve_sam_target(str(u.get("sam_model") or "sam2.1_t.pt"), sdirs)
                    except ValueError as e:
                        raise HTTPException(400, str(e))

    # 全パターン生成: 何通りになるかの確かめもバックエンドに問い合わせないので、起動・接続の確かめより先に行う
    patterns: list[dict] = []
    if pat_active:
        try:
            patterns, pat_warns = await run_in_threadpool(_all_patterns, base, count)
        except ValueError as e:
            raise HTTPException(400, str(e))
        pre_warnings += [x for x in pat_warns if x not in pre_warnings]

    # バックエンドに問い合わせない確かめが済んでから、PrismUI で管理しているエンジンがまだ使えないときは起動を始め、生成はキューで待たせる（docs/engine-install.md 14 章）。
    # そのあいだはバックエンドに問い合わせられないので、モデルなどの確かめはキューで流すときに回す。
    # 起動していないときは、モデルや超解像が「見つからない」と誤って出る前に接続できないと伝える
    # （X/Y/Z は軸ごとに使うバックエンドが変わるので、その中で個別に確かめる）
    pending = needs_backend and not xy_active and await engine_pending(b, request)
    if needs_backend and not xy_active and not pending and not (await b.status()).get("ok"):
        raise HTTPException(502, tr("server.generate.cannotConnectCheckRunningURL", label=b.label))

    # 以下はバックエンドに問い合わせる確かめ。X/Y/Z ではこのバックエンドを起動しないので、つながっているときだけ確かめる
    # （Hires.fix は X/Y/Z では使わない）
    if gen_mode == "outpaint" and not pending and (not xy_active or (await b.status()).get("ok")):
        if await b.supports_reference(prof) and await b.find_lora(outpaint_mod.is_extend_lora) is None:
            pre_warnings.append(tr("server.generate.outpaintExtendLoraMissing"))
    if hires_active and not xy_active:
        hr_up = str(hires_req.get("upscaler") or "Lanczos").strip()
        if not pipe_mod.is_builtin_upscaler(hr_up) and not pending:
            avail_ups = await b.list_upscalers()
            if not avail_ups:
                raise HTTPException(502, tr("server.hires.upscalerNotFound", label=b.label, model=hr_up))
            from backends.mapping import match_backend_model
            if not match_backend_model(hr_up, avail_ups):
                raise HTTPException(400, tr("server.hires.upscalerNotFound", label=b.label, model=hr_up))

    # ---------- X/Y/Z Plot 専用パス（全パターン生成も、パターンを X 軸にした X/Y/Z として流す） ----------
    if xy_active or pat_active:
        s0 = base.get("seed")
        first_seed = s0 if (s0 is not None and s0 >= 0) else random.randint(0, 2**32 - 1)
        try:
            if pat_active:
                # バッチ回数は「1 パターンあたりの枚数」。シードはパターンをまたいで同じにし、回数ごとに 1 ずつずらす
                xy_plan = xy_mod.build_pattern_plan(patterns, [first_seed + i for i in range(count)])
            else:
                xy_plan = xy_mod.build_plan(xy_req, base_seed=first_seed)
        except ValueError as e:
            raise HTTPException(400, str(e))
        axis_types = {ax["type"] for ax in xy_plan["axes"].values()}
        # Clip skip を使わないプロファイル（Anima）では、軸にしても何も変わらないので断る
        if "clip_skip" in axis_types and normalize_clip_skip(1, pid) is None:
            raise HTTPException(400, tr("server.xyplot.clipSkipNotForProfile"))
        wild_axis = "wildcard" in axis_types

        # 計画内で使われるバックエンド・チェックポイント・VAE の集合を抽出
        used_bids: list[str] = []
        used_ckpts: set[str] = set()
        has_vae_axis = any(xy_plan["axes"][k]["type"] == "vae" for k in ("x", "y", "z"))
        if req.checkpoint:
            used_ckpts.add(req.checkpoint)
        for ax in xy_plan["axes"].values():
            if ax["type"] == "backend":
                for v in ax["values"]:
                    if v not in used_bids:
                        used_bids.append(v)
            elif ax["type"] == "checkpoint":
                for v in ax["values"]:
                    if v:
                        used_ckpts.add(v)
        if not used_bids:
            used_bids = [b.id]

        # 対象バックエンドすべての接続・モデル・LoRA・モジュールを事前検証＆取得
        # 「使わない」方は、どのバックエンドにも問い合わせる前に断る
        for bid in used_bids:
            _require_enabled(get_backend(bid))
        backend_resources: dict[str, dict] = {}
        wait_engines: list[str] = []
        for bid in used_bids:
            tb = get_backend(bid)
            if await engine_pending(tb, request):
                # 起動が終わってから流す。一覧は None にしておくと、流すときにバックエンドから取る
                wait_engines.append(bid)
                backend_resources[bid] = {"models": None, "loras": None, "modules": None}
                continue
            t_models = await tb.list_models(prof) if used_ckpts else None
            if used_ckpts:
                t_models = await tb.ensure_models(used_ckpts, prof, t_models)  # 入れたばかりのチェックポイントも見せる
                if t_models is None:
                    raise HTTPException(502, tr("server.generate.cannotConnectCheckRunningURL", label=tb.label))
                for ck in used_ckpts:
                    if not tb.resolve_model(ck, t_models):
                        if tb.models_stale:
                            # 入れたばかりで、生成中のため読み直させられなかった → 流すときに読み直して引き当てる
                            t_models = None
                            break
                        raise HTTPException(
                            400,
                            tr("server.generate.cannotSeeCheckModelFolder", label=tb.label, checkpoint=ck),
                        )
            t_loras = await tb.list_loras()
            need_mods = tb.id == "forge" and (bool(prof.get("vae") or prof.get("text_encoder")) or has_vae_axis)
            t_mods = await tb.list_modules() if need_mods else None
            backend_resources[bid] = {"models": t_models, "loras": t_loras, "modules": t_mods}

        # 最初のセルのバックエンド・モデルを初期ジョブメタに設定
        first_cell = xy_plan["cells"][0]
        first_sp, _, _, first_prof, first_bid = xy_mod.apply_cell(base, base, i2i_req, prof, b.id, first_cell)
        sig = model_sig(pid, first_sp, first_prof)
        m_bytes = await run_in_threadpool(estimate_model_bytes, pid, first_sp, first_prof)

        st, warnings = pstore(), list(pre_warnings)
        p = dict(base)
        p["seed"] = first_seed
        p["batch_size"] = 1
        expand_per_cell = bool(xy_req.get("expand_per_cell", False))
        templates = {}
        for key in ("positive", "negative"):
            if pexp.has_dynamic(p[key]):
                templates[key] = p[key]
                # 全パターンはセルごとに展開済みのものに差し替える。ワイルドカード軸はセルごとに行を決めて展開する
                if not expand_per_cell and not pat_active and not wild_axis:
                    p[key], w = pexp.expand(p[key], st)
                    warnings += [x for x in w if x not in warnings]

        ad_for_job = None
        if ad_active:
            exp_units = []
            for u in ad_units_in:
                u2 = dict(u)
                # ワイルドカード軸があるときは、セルごとに同じ行を当てて展開する（pipeline.execute_xyplot）
                if u2.get("enabled") and not wild_axis:
                    upos = str(u2.get("prompt") or "")
                    uneg = str(u2.get("negative_prompt") or "")
                    if pexp.has_dynamic(upos):
                        upos, w = pexp.expand(upos, st)
                        warnings += [x for x in w if x not in warnings]
                    if pexp.has_dynamic(uneg):
                        uneg, w = pexp.expand(uneg, st)
                        warnings += [x for x in w if x not in warnings]
                    u2["expanded_prompt"] = upos
                    u2["expanded_negative"] = uneg
                exp_units.append(u2)
            ad_for_job = {**ad_req, "enabled": True, "units": exp_units}

        if wild_axis:
            # 軸のワイルドカードがどのプロンプトにも出てこないと、全部同じ絵になる。最初のセルの行で試しに展開して確かめる
            first_pins = xy_mod.cell_pins(xy_plan["cells"][0])
            texts = [p.get("positive") or "", p.get("negative") or ""]
            if ad_for_job:
                texts += [str(u.get(k) or "") for u in ad_for_job["units"] if u.get("enabled") for k in ("prompt", "negative_prompt")]
            hits: set[str] = set()
            for tx in texts:
                if pexp.has_dynamic(tx):
                    rng = pexp.WildcardPins(first_pins)
                    pexp.expand(tx, st, rng)
                    hits |= rng.hits
            for name in first_pins:
                if name not in hits:
                    w = tr("server.xyplot.wildcardNotInPrompt", name=name)
                    if w not in warnings:
                        warnings.append(w)

        saved_params = {
            k: p.get(k)
            for k in (
                "positive", "negative", "width", "height", "steps", "cfg",
                "sampler_name", "scheduler", "batch_size", "checkpoint", "seed", "spectrum", "clip_skip",
            )
        }
        saved_params.update(
            mode=gen_mode,
            backend=first_bid,
            profile=pid,
            template=templates.get("positive"),
            negative_template=templates.get("negative"),
            xy_plot=xy_mod.xy_summary_text(xy_plan),
        )
        pipe_spec = {
            "mode": gen_mode,
            "submit_params": dict(p),
            "saved_params": dict(saved_params),
            "i2i": dict(i2i_req),
            "adetailer": ad_for_job or {"enabled": False, "units": []},
            "xy_plan": xy_plan,
            # 全パターン生成は 1 枚ずつもふだんの生成と同じに残す（保存 / 一時保存）。まとめた画像も作る
            "xy_opts": {
                "save_grid": True,
                "draw_legend": True,
                "cell_save_mode": save_mode,
                "expand_per_cell": False,
                "wrap_single": True,
                "pattern": True,
            } if pat_active else {
                "save_grid": bool(xy_req.get("save_grid", True)),
                "draw_legend": bool(xy_req.get("draw_legend", True)),
                "cell_save_mode": xy_req.get("cell_save_mode", "temp"),
                "expand_per_cell": expand_per_cell,
                "wrap_single": bool(xy_req.get("wrap_single", True)),
                # ワイルドカード軸で、軸以外のランダムな部分をセルどうしでそろえるための種
                "wild_seed": random.randint(0, 2**32 - 1),
            },
            "backend_resources": backend_resources,
        }
        if pat_active and hires_active:
            pipe_spec["hires"] = dict(hires_req)
        first_res = backend_resources.get(first_bid) or {}
        selfupdate.ensure_not_updating()   # 入口のあとの await のあいだに更新が始まっていないか（積む直前にもう一度）
        jid = hub.enqueue_pipeline(
            first_bid,
            pid,
            pipe_spec,
            prof,
            saved_params,
            sig=sig,
            model_bytes=m_bytes,
            save_mode=save_mode,
            available_models=first_res.get("models"),
            available_loras=first_res.get("loras"),
            available_modules=first_res.get("modules"),
            wait_engines=wait_engines,
        )
        await hub.send_queue()
        return {
            "jobs": [{"id": jid, "seed": first_seed}],
            "seed": first_seed,
            "missing": [],
            "warnings": warnings,
            "backend": first_bid,
            "profile": pid,
            "mode": gen_mode,
            "xy_total": xy_plan["total"],
        }

    # バッチ回数ぶんのループ前にバックエンド側のモデル・LoRA・追加モジュール一覧をまとめて取得
    # （起動を待つときは取らない。None なら、流すときにバックエンドから取る）
    has_forge_mods = bool(prof.get("vae") or prof.get("text_encoder"))
    if pending:
        avail_models = avail_loras = avail_modules = None
    else:
        avail_models = await b.list_models(prof) if (req.checkpoint and needs_diffusion) else None
        avail_loras = await b.list_loras() if needs_diffusion else []
        avail_modules = await b.list_modules() if (b.id == "forge" and has_forge_mods and needs_diffusion) else None

    # 起動を待つ生成は、VRAM 自動管理がオフでも共通キューを通す（その場で送るとつながらない）
    managed = bool(CFG.get("auto_vram", False)) or pending
    wait_engines = [b.id] if pending else []
    if needs_diffusion and (managed or use_pipeline) and req.checkpoint and not pending:
        if avail_models is None:
            raise HTTPException(502, tr("server.generate.cannotConnectCheckRunningURL", label=b.label))
        avail_models = await b.ensure_models([req.checkpoint], prof, avail_models)  # 入れたばかりのチェックポイントも見せる
        if b.models_stale and not b.resolve_model(req.checkpoint, avail_models):
            # 入れたばかりで、生成中のため読み直させられなかった → 流すときに読み直して引き当てる
            avail_models = None
        elif not b.resolve_model(req.checkpoint, avail_models):
            raise HTTPException(
                400,
                tr("server.generate.cannotSeeCheckModelFolder", label=b.label, checkpoint=req.checkpoint),
            )

    sig = model_sig(pid, base, prof)
    m_bytes = await run_in_threadpool(estimate_model_bytes, pid, base, prof)

    st, warnings, missing, jobs_out = pstore(), list(pre_warnings), [], []
    first_seed = None
    if managed or use_pipeline:
        s0 = base.get("seed")
        first_seed = s0 if (s0 is not None and s0 >= 0) else random.randint(0, 2**32 - 1)

    for i in range(count):
        p = dict(base)
        if first_seed is not None:
            p["seed"] = first_seed + i  # A1111と同じく1ずつずらす

        # 辞書・ワイルドカード・{a|b} を展開（1件ずつ別々に。バックエンド変換より前）
        templates = {}
        for key in ("positive", "negative"):
            if pexp.has_dynamic(p[key]):
                templates[key] = p[key]
                p[key], w = pexp.expand(p[key], st)
                warnings += [x for x in w if x not in warnings]

        # ADetailer 各ユニットの専用プロンプトも展開
        ad_for_job = None
        if ad_active:
            exp_units = []
            for u in ad_units_in:
                u2 = dict(u)
                if u2.get("enabled"):
                    upos = str(u2.get("prompt") or "")
                    uneg = str(u2.get("negative_prompt") or "")
                    if pexp.has_dynamic(upos):
                        upos, w = pexp.expand(upos, st)
                        warnings += [x for x in w if x not in warnings]
                    if pexp.has_dynamic(uneg):
                        uneg, w = pexp.expand(uneg, st)
                        warnings += [x for x in w if x not in warnings]
                    u2["expanded_prompt"] = upos
                    u2["expanded_negative"] = uneg
                exp_units.append(u2)
            ad_for_job = {**ad_req, "enabled": True, "units": exp_units}

        def _build_saved(saved_p):
            params = {
                k: saved_p.get(k)
                for k in (
                    "positive",
                    "negative",
                    "width",
                    "height",
                    "steps",
                    "cfg",
                    "sampler_name",
                    "scheduler",
                    "batch_size",
                    "checkpoint",
                    "seed",
                    "spectrum",
                    "clip_skip",
                )
            }
            params.update(
                mode=gen_mode,
                backend=b.id,
                profile=pid,
                template=templates.get("positive"),
                negative_template=templates.get("negative"),
            )
            return params

        if use_pipeline:
            saved_params = _build_saved(p)
            pipe_spec = {
                "mode": gen_mode,
                "submit_params": dict(p),
                "saved_params": dict(saved_params),
                "i2i": dict(i2i_req),
                "hires": dict(hires_req) if hires_active else {"enabled": False},
                "adetailer": ad_for_job or {"enabled": False, "units": []},
            }
            selfupdate.ensure_not_updating()
            jid = hub.enqueue_pipeline(
                b.id,
                pid,
                pipe_spec,
                prof,
                saved_params,
                sig=sig,
                model_bytes=m_bytes,
                save_mode=save_mode,
                available_models=avail_models,
                available_loras=avail_loras,
                available_modules=avail_modules,
                wait_engines=wait_engines,
            )
            jobs_out.append({"id": jid, "seed": p["seed"]})
            continue

        if managed:
            saved_params = _build_saved(p)
            selfupdate.ensure_not_updating()
            jid = hub.enqueue_managed(
                b.id,
                pid,
                p,
                prof,
                saved_params,
                sig=sig,
                model_bytes=m_bytes,
                save_mode=save_mode,
                available_models=avail_models,
                available_loras=avail_loras,
                available_modules=avail_modules,
                wait_engines=wait_engines,
            )
            jobs_out.append({"id": jid, "seed": p["seed"]})
            continue

        def _register(job_id, number, saved_p, meta):
            merged_meta = dict(meta or {})
            merged_meta["model_sig"] = list(sig)
            merged_meta["model_bytes"] = m_bytes
            merged_meta["save_mode"] = save_mode
            hub.add(job_id, b.id, pid, number, _build_saved(saved_p), merged_meta)

        selfupdate.ensure_not_updating()
        try:
            res = await b.submit(
                p,
                prof,
                _register,
                available_models=avail_models,
                available_loras=avail_loras,
                available_modules=avail_modules,
            )
        except BackendError as e:
            if not jobs_out:
                raise HTTPException(e.status_code, str(e))
            warnings.append(tr("server.generate.couldNotQueueItemLater", n=i + 1, e=e))
            break

        if first_seed is None:
            first_seed = res["seed"]
        missing += [x for x in res.get("missing", []) if x not in missing]
        jobs_out.append({"id": res["id"], "seed": res["seed"]})

    await hub.send_queue()
    return {
        "jobs": jobs_out,
        "seed": first_seed,
        "missing": missing,
        "warnings": warnings,
        "backend": b.id,
        "profile": pid,
        "mode": gen_mode,
    }


# ---------- キュー ----------
@router.get("/api/queue")
async def get_queue():
    return hub.summary()


@router.delete("/api/queue/{prompt_id}")
async def cancel_job(prompt_id: str):
    if not await hub.cancel(prompt_id):
        raise HTTPException(404, tr("server.generate.alreadyFinished"))
    return {"ok": True}


@router.delete("/api/queue")
async def cancel_all():
    await hub.cancel_all()
    return {"ok": True}
