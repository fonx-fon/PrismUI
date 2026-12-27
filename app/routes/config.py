"""設定画面の読み書き"""
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from gen import savename
from prompt import tagdb
from gen.gallery import is_safe_temp_dir
from services import autostart_backend, gallery, hub, invalidate_ckpt_map, purge_trash
from core.settings import (
    CFG,
    OLD_OUTPUT_DIR,
    DEFAULT_FORGE,
    PROFILE_DEFS,
    active_profile_id,
    adetailer_dirs,
    backend_enabled,
    civitai_api_key,
    clamp_int,
    dl_template_profile_cfg,
    output_root,
    profile_defs_ui,
    save_cfg,
    tag_profile_cfg,
    wildcard_root,
    ensure_wildcard_root,
    wildcards_cfg_value,
)
from core.i18n import tr

router = APIRouter()

# ---------- 設定 ----------
@router.get("/api/config")
async def get_config():
    c = {k: v for k, v in CFG.items() if k != "civitai_api_key"}  # キーそのものは画面に返さない
    return {
        **c,
        "output_dir": str(output_root()),
        "temp_dir": CFG.get("temp_dir") or "",
        "temp_dir_default": str(output_root() / "_temp"),
        "wildcards_dir": str(wildcard_root()),
        "adetailer_dir": CFG.get("adetailer_dir") or "",
        "adetailer_dirs_auto": [str(d) for d in adetailer_dirs()],
        "civitai_key_set": bool(civitai_api_key()),
        "profile_defs": profile_defs_ui(),
    }


class ProfileCfg(BaseModel):
    checkpoint_dir: str = ""
    lora_dir: str = ""
    vae_dir: str = ""
    text_encoder_dir: str = ""
    vae: str | None = None            # None のときは今の選択のまま（生成画面で選ぶ）
    text_encoder: str | None = None
    comfy_workflow: str = "txt2img"
    tag_style: dict | None = None     # None のときは今の設定のまま
    dl_template: dict[str, str] | None = None  # None のときは今の設定のまま


class ConfigReq(BaseModel):
    backend: str | None = None
    profile: str | None = None
    comfy: str
    forge: str = DEFAULT_FORGE
    ollama: str
    profiles: dict[str, ProfileCfg] | None = None
    checkpoint_dir: str = ""
    lora_dir: str = ""
    output_dir: str = ""
    temp_dir: str = ""
    wildcards_dir: str = ""
    save_dir_pattern: str | None = None
    save_name_pattern: str | None = None
    gen_time_in_png: bool | None = None
    adetailer_dir: str | None = None
    civitai_api_key: str | None = None  # None のときは変更しない
    civitai_dl_template: dict[str, str] | None = None
    auto_vram: bool | None = None
    llm_enabled: bool | None = None
    update_check: bool | None = None
    open_browser: bool | None = None
    auto_vram_ollama: bool | None = None
    llm_keep_alive: str | None = None
    auto_vram_margin_gb: float | None = None
    trash_keep_days: int | None = None
    temp_on_start: str | None = None
    tag_min_count: int | None = None
    tag_categories: list[int] | None = None


@router.put("/api/config")
async def put_config(req: ConfigReq, request: Request):
    prev_backend = CFG.get("backend")
    out_candidate = Path(req.output_dir.strip() or OLD_OUTPUT_DIR)
    temp_str = req.temp_dir.strip()
    if temp_str:
        if not is_safe_temp_dir(Path(temp_str), out_candidate):
            raise HTTPException(
                400,
                tr("server.config.temporaryFolderCanTImage"),
            )

    # PrismUI が起動を管理しているエンジンの URL はポートから決まるので、ここでは変えない（エンジンの欄で変える）
    managed = {eid for eid, ec in (CFG.get("engines") or {}).items() if ec.get("managed")}
    comfy_changed = "comfy" not in managed and CFG.get("comfy", "") != req.comfy.strip()
    if "comfy" not in managed:
        CFG["comfy"] = req.comfy.strip()
    if "forge" not in managed:
        CFG["forge"] = req.forge.strip()
    CFG["ollama"] = req.ollama.strip()
    if req.backend in hub.backends and backend_enabled(req.backend):
        CFG["backend"] = req.backend
    if req.llm_enabled is not None:
        CFG["llm_enabled"] = bool(req.llm_enabled)
    if req.update_check is not None:
        CFG["update_check"] = bool(req.update_check)
    if req.open_browser is not None:
        CFG["open_browser"] = bool(req.open_browser)
    if req.auto_vram is not None:
        CFG["auto_vram"] = bool(req.auto_vram)
    if req.auto_vram_ollama is not None:
        CFG["auto_vram_ollama"] = bool(req.auto_vram_ollama)
    if req.llm_keep_alive is not None and req.llm_keep_alive in ("", "0", "1m", "5m", "30m"):
        CFG["llm_keep_alive"] = req.llm_keep_alive
    if req.auto_vram_margin_gb is not None:
        CFG["auto_vram_margin_gb"] = round(max(0.0, min(float(req.auto_vram_margin_gb), 32.0)), 2)
    purge_now = False
    if req.trash_keep_days is not None:
        new_days = clamp_int(req.trash_keep_days, 0, 0, 3650)
        purge_now = new_days != CFG.get("trash_keep_days")
        CFG["trash_keep_days"] = new_days
    if req.temp_on_start in ("delete", "trash"):
        CFG["temp_on_start"] = req.temp_on_start

    if req.profiles is not None:
        for pid, meta in PROFILE_DEFS.items():
            pc = req.profiles.get(pid)
            if not pc:
                continue
            old = CFG["profiles"].get(pid, {})
            old_dl = old.get("dl_template") if isinstance(old.get("dl_template"), dict) else {}
            merged_dl = {**old_dl, **pc.dl_template} if pc.dl_template is not None else old.get("dl_template")
            CFG["profiles"][pid] = {
                "label": meta["label"],
                "checkpoint_dir": pc.checkpoint_dir.strip(),
                "lora_dir": pc.lora_dir.strip(),
                "vae_dir": pc.vae_dir.strip(),
                "text_encoder_dir": pc.text_encoder_dir.strip() if meta["needs_components"] else "",
                "vae": (pc.vae if pc.vae is not None else old.get("vae", meta["default_vae"])).strip(),
                "text_encoder": (pc.text_encoder if pc.text_encoder is not None else old.get("text_encoder", meta["default_text_encoder"])).strip()
                if meta["needs_components"] else "",
                "comfy_workflow": pc.comfy_workflow.strip() or meta["comfy_workflow"],
                "forge_preset": meta["forge_preset"],
                # 送られてこなかった項目（タグ補完・DL サブフォルダの設定など）は今の値を引き継ぐ
                **tag_profile_cfg({"tag_style": pc.tag_style if pc.tag_style is not None else old.get("tag_style")}),
                **dl_template_profile_cfg(pid, {"dl_template": merged_dl}),
            }
    else:
        # 旧形式のリクエスト互換
        pid = active_profile_id()
        CFG["profiles"][pid]["checkpoint_dir"] = req.checkpoint_dir.strip()
        CFG["profiles"][pid]["lora_dir"] = req.lora_dir.strip()

    if req.profile and req.profile in CFG["profiles"]:
        CFG["profile"] = req.profile
    elif CFG.get("profile") not in CFG["profiles"]:
        CFG["profile"] = next(iter(CFG["profiles"]))

    CFG["output_dir"] = req.output_dir.strip()
    CFG["temp_dir"] = temp_str
    CFG["wildcards_dir"] = wildcards_cfg_value(req.wildcards_dir)
    ensure_wildcard_root()
    if req.save_dir_pattern is not None:
        CFG["save_dir_pattern"] = req.save_dir_pattern.strip()
    if req.save_name_pattern is not None:
        CFG["save_name_pattern"] = req.save_name_pattern.strip() or savename.DEFAULT_NAME
    if req.gen_time_in_png is not None:
        CFG["gen_time_in_png"] = bool(req.gen_time_in_png)
    if req.adetailer_dir is not None:
        CFG["adetailer_dir"] = req.adetailer_dir.strip()
    if req.civitai_api_key is not None:
        CFG["civitai_api_key"] = req.civitai_api_key.strip()
    if req.civitai_dl_template is not None:
        # 旧形式リクエスト互換（プロファイル個別指定がなかったときのフォールバック）
        for pid, prof in CFG["profiles"].items():
            if not (req.profiles and req.profiles.get(pid) and req.profiles[pid].dl_template is not None):
                old_dl = prof.get("dl_template") if isinstance(prof.get("dl_template"), dict) else {}
                prof.update(dl_template_profile_cfg(pid, {"dl_template": {**old_dl, **req.civitai_dl_template}}))
    if req.tag_min_count is not None:
        CFG["tag_min_count"] = clamp_int(req.tag_min_count, tagdb.DEFAULT_MIN_COUNT, 1, 100000)
    if req.tag_categories is not None:
        CFG["tag_categories"] = [c for c in tagdb.CATEGORIES if c in req.tag_categories]

    invalidate_ckpt_map()
    gallery.invalidate()
    save_cfg()
    purged = await run_in_threadpool(purge_trash) if purge_now else 0

    warn = []
    for pid, prof in CFG["profiles"].items():
        lbl = prof.get("label") or pid
        for flabel, key in ((tr("server.config.checkpointFolder"), "checkpoint_dir"), (tr("server.config.loraFolder"), "lora_dir")):
            d = (prof.get(key) or "").strip()
            if d and not Path(d).is_dir():
                warn.append(tr("server.config.notFound", lbl=lbl, flabel=flabel, d=d))

    if comfy_changed:
        await hub.reconnect("comfy")
    if CFG.get("backend") != prev_backend:
        await autostart_backend(request)
    return {"ok": True, "warnings": warn, "purged": purged}


# ---------- 保存する名前の見本 ----------
class SaveNameReq(BaseModel):
    dir: str = ""
    name: str = ""


SAMPLE_PARAMS = {"seed": 1234567890, "positive": "1girl, solo, long hair, smile, outdoors", "width": 832, "height": 1216,
                 "sampler_name": "euler_ancestral", "steps": 28, "cfg": 5, "checkpoint": "model.safetensors"}


@router.post("/api/savename/preview")
async def savename_preview(req: SaveNameReq):
    """設定欄の書き方で保存したらどんな名前になるか。いちばん新しい保存画像の設定を見本にする"""
    newest = max(gallery.items.items(), key=lambda kv: kv[1].get("mtime", 0), default=(None, None))[1]
    params = (newest or {}).get("params") or SAMPLE_PARAMS
    vals = savename.values(params, profile=PROFILE_DEFS.get(active_profile_id(), {}).get("label", ""),
                           backend=hub.backends[CFG["backend"]].label if CFG.get("backend") in hub.backends else "")
    folder = output_root().joinpath(*savename.dir_parts(req.dir, vals))
    num = await run_in_threadpool(savename.next_number, folder, req.name or savename.DEFAULT_NAME, vals) if folder.is_dir() else 0
    return {"path": savename.preview(req.dir, req.name, vals, num), "tokens": list(savename.TOKENS)}
