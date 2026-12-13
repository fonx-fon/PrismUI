"""かんたん設定（ウィザード）と接続の確認"""
import asyncio

from fastapi import APIRouter, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from system import setupwiz
from modellib.modelscan import scan_items
from routes.system import _ollama_status
from services import autostart_backend, gallery, http, hub, invalidate_ckpt_map
from core.settings import (
    CFG,
    DEFAULT_WILDCARDS_DIR,
    OLD_OUTPUT_DIR,
    PROFILE_DEFS,
    backend_enabled,
    llm_enabled,
    ollama,
    output_root,
    save_cfg,
    wildcard_root,
    ensure_wildcard_root,
    wildcards_cfg_value,
)

router = APIRouter()

DIR_KEYS = ("checkpoint_dir", "lora_dir", "vae_dir", "text_encoder_dir")


def setup_needed() -> bool:
    """どのプロファイルにもモデルのフォルダがなければ、まだ設定していないとみなす"""
    return not any((p.get("checkpoint_dir") or "").strip() for p in CFG.get("profiles", {}).values())


@router.get("/api/setup/state")
async def setup_state():
    return {"needed": setup_needed()}


@router.get("/api/setup/candidates")
async def setup_candidates():
    return {"candidates": await run_in_threadpool(setupwiz.candidates)}


class DetectReq(BaseModel):
    path: str


async def _ollama_reachable() -> bool:
    if not ollama():
        return False
    try:
        r = await http.get(f"{ollama()}/api/tags", timeout=3)
        return r.status_code == 200
    except Exception:
        return False


@router.post("/api/setup/detect")
async def setup_detect(req: DetectReq):
    res, reachable = await asyncio.gather(run_in_threadpool(setupwiz.detect, req.path), _ollama_reachable())
    # LLM を使うかの初期値：もう使っているなら今の設定、まだならいま Ollama につながるか
    res["update_check"] = bool(CFG.get("update_check", True))
    res["llm"] = {"enabled": llm_enabled() and (reachable or not setup_needed()), "reachable": reachable, "url": CFG.get("ollama", "")}
    if res.get("ok"):
        # 保存先とワイルドカード：今の場所と既定の場所も候補に入れる（見つかったものの前に）
        res["output_dir"] = str(output_root())
        res["output_default"] = str(OLD_OUTPUT_DIR)
        res["wildcards_dir"] = str(wildcard_root())
        res["wildcards_default"] = str(DEFAULT_WILDCARDS_DIR)
        res["wildcards_count"] = await run_in_threadpool(setupwiz.count_wildcards, wildcard_root())
    return res


class ApplyReq(BaseModel):
    profiles: dict[str, dict[str, str]] = {}
    comfy: str | None = None
    forge: str | None = None
    backend: str | None = None
    llm_enabled: bool | None = None
    ollama: str | None = None
    update_check: bool | None = None
    output_dir: str | None = None
    wildcards_dir: str | None = None


@router.post("/api/setup/apply")
async def setup_apply(req: ApplyReq, request: Request):
    """ウィザードで決めた項目だけを今の設定に上書きする（ほかの設定はそのまま）"""
    prev_backend = CFG.get("backend")
    for pid, dirs in req.profiles.items():
        if pid not in PROFILE_DEFS or pid not in CFG["profiles"]:
            continue
        prof = CFG["profiles"][pid]
        for k in DIR_KEYS:
            if k == "text_encoder_dir" and not PROFILE_DEFS[pid]["needs_components"]:
                continue
            if k in dirs:
                prof[k] = str(dirs[k] or "").strip()
    # PrismUI が起動を管理しているエンジンの URL はポートから決まるので変えない
    managed = {eid for eid, ec in (CFG.get("engines") or {}).items() if ec.get("managed")}
    if "comfy" in managed:
        req.comfy = None
    if "forge" in managed:
        req.forge = None
    comfy_changed = req.comfy is not None and req.comfy.strip() != CFG.get("comfy", "")
    if req.comfy is not None and req.comfy.strip():
        CFG["comfy"] = req.comfy.strip()
    if req.forge is not None and req.forge.strip():
        CFG["forge"] = req.forge.strip()
    if req.backend in hub.backends and backend_enabled(req.backend):
        CFG["backend"] = req.backend
    if req.llm_enabled is not None:
        CFG["llm_enabled"] = bool(req.llm_enabled)
    if req.update_check is not None:
        CFG["update_check"] = bool(req.update_check)
    if req.ollama is not None and req.ollama.strip():
        CFG["ollama"] = req.ollama.strip()
    # 保存先は既定でも書いておく（どこに出るかを設定に残す）。ワイルドカードは既定なら空欄
    if req.output_dir is not None and req.output_dir.strip():
        CFG["output_dir"] = req.output_dir.strip().strip('"')
    if req.wildcards_dir is not None:
        CFG["wildcards_dir"] = wildcards_cfg_value(req.wildcards_dir)
        ensure_wildcard_root()
    invalidate_ckpt_map()
    gallery.invalidate()
    save_cfg()
    if comfy_changed:
        await hub.reconnect("comfy")
    if CFG.get("backend") != prev_backend:
        await autostart_backend(request)
    return {"ok": True}


async def _comfy_argv(url: str) -> list[str] | None:
    try:
        r = await http.get(f"{url}/system_stats", timeout=5)
        r.raise_for_status()
        argv = (r.json().get("system") or {}).get("argv")
        return [str(a) for a in argv] if isinstance(argv, list) else None
    except Exception:
        return None


async def _check_backend(b, local: dict[str, tuple[list, str | None]]) -> dict:
    st = await b.status()
    res = {
        "id": b.id,
        "label": b.label,
        "url": b.url(),
        "ok": bool(st.get("ok")),
        "error": st.get("error") or "",
        "issues": [],
        "profiles": {},
    }
    if st.get("hint"):
        res["issues"].append("forge_no_api")
    if not res["ok"]:
        return res
    if b.id == "comfy":
        argv = await _comfy_argv(b.url())
        if argv is not None:
            pm = next((argv[i + 1] for i, a in enumerate(argv[:-1]) if a == "--preview-method"), None)
            pm = pm or next((a.split("=", 1)[1] for a in argv if a.startswith("--preview-method=")), None)
            if not pm or pm == "none":
                res["issues"].append("comfy_no_preview")
    for pid, (items, err) in local.items():
        if err is not None:
            continue
        prof = CFG["profiles"][pid]
        b_models = await b.list_models(prof)
        if b_models is None:
            res["profiles"][pid] = {"local": len(items), "matched": None, "missing": []}
            continue
        missing = [it["name"] for it in items if not b.resolve_model(it["name"], b_models)]
        res["profiles"][pid] = {"local": len(items), "matched": len(items) - len(missing), "missing": missing[:5]}
    return res


@router.get("/api/setup/check")
async def setup_check():
    """各バックエンドにつながるか、モデルのフォルダが同じ中身を見ているかを調べる"""
    local: dict[str, tuple[list, str | None]] = {}
    folders = {}
    for pid, prof in CFG.get("profiles", {}).items():
        if not (prof.get("checkpoint_dir") or "").strip():
            folders[pid] = {"set": False, "error": None, "count": 0}
            continue
        items, err = await run_in_threadpool(scan_items, "checkpoint_dir", pid)
        local[pid] = (items, err)
        folders[pid] = {"set": True, "error": err, "count": len(items)}
    backends, ost = await asyncio.gather(
        asyncio.gather(*(_check_backend(b, local) for b in hub.backends.values() if backend_enabled(b.id))),
        _ollama_status(),
    )
    return {
        "needed": setup_needed(),
        "folders": folders,
        "backends": list(backends),
        "ollama": {"enabled": llm_enabled(), "ok": ost.get("ok", False), "url": CFG.get("ollama", ""), "error": ost.get("error", "")},
    }

