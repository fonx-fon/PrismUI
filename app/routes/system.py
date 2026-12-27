"""状態・バックエンド／プロファイル切替・画像の中継・中断・VRAM 解放・WebSocket"""
import asyncio
import json
import subprocess
import sys

from fastapi import APIRouter, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import Response
from pydantic import BaseModel

from system import engines
from system import selfupdate
from prompt import tagdb
from system import vram
from services import (
    active_backend_id,
    autostart_backend,
    comfy_backend,
    downloader,
    forge_backend,
    get_backend,
    http,
    hub,
    invalidate_ckpt_map,
    ollama_loaded,
    unload_ollama_models,
)
from paths import APP_DIR
from core.settings import (
    CFG,
    PROFILE_DEFS,
    active_profile_id,
    backend_enabled,
    workflow_names,
    comfy_url,
    forge_url,
    llm_advanced,
    llm_enabled,
    ollama,
    output_root,
    save_cfg,
    temp_root,
    wildcard_root,
)
from core.i18n import tr
from core.util import reveal_in_explorer

router = APIRouter()

# ---------- 状態・バックエンド／プロファイル切替 ----------
async def _ollama_status():
    if not llm_enabled():
        return {"ok": False, "disabled": True, "models": [], "vram_used_self": 0}
    if not ollama():
        return {"ok": False, "models": [], "vram_used_self": 0, "error": tr("server.common.urlNotSet")}
    try:
        r = await http.get(f"{ollama()}/api/ps", timeout=5)
        r.raise_for_status()
        models = r.json().get("models", []) or []
        api_vram = sum(int(m.get("size_vram") or 0) for m in models if isinstance(m, dict))
        proc_used = await asyncio.to_thread(vram.process_vram, ollama())
        used_vram = max(api_vram, proc_used) if proc_used is not None else api_vram
        return {"ok": True, "models": [m["name"] for m in models if isinstance(m, dict) and m.get("name")], "vram_used_self": used_vram}
    except Exception as e:
        return {"ok": False, "models": [], "vram_used_self": 0, "error": str(e)}


def _meta_payload():
    bid = active_backend_id()
    pid = active_profile_id()
    return {
        "backend": bid,
        "profile": pid,
        "auto_vram": bool(CFG.get("auto_vram", False)),
        "llm_enabled": llm_enabled(),
        "llm_advanced": llm_advanced(),
        "auto_vram_ollama": bool(CFG.get("auto_vram_ollama", True)),
        "auto_vram_margin_gb": float(CFG.get("auto_vram_margin_gb", 2.0)),
        "backends": [{"id": b.id, "label": b.label, "capabilities": b.capabilities()}
                     for b in hub.backends.values() if backend_enabled(b.id)],
        "backends_enabled": dict(CFG.get("backends_enabled") or {}),
        "profiles": [
            {
                "id": k,
                "label": v.get("label") or k,
                "vae": v.get("vae") or "",
                "text_encoder": v.get("text_encoder") or "",
                "comfy_workflow": v.get("comfy_workflow") or "txt2img",
                "gen_defaults": PROFILE_DEFS.get(k, {}).get("gen_defaults", {}),
                "clip_skip": bool(PROFILE_DEFS.get(k, {}).get("clip_skip")),
                "dit": bool(PROFILE_DEFS.get(k, {}).get("dit")),
                "tag_style": v.get("tag_style") or {"underscore": False, "escape": True},
            }
            for k, v in CFG["profiles"].items()
        ],
        "tag_categories": CFG.get("tag_categories") or list(tagdb.CATEGORIES),
    }


@router.get("/api/status")
async def status(request: Request):
    has_local = any(vram.is_local_url(u) for u in (comfy_url(), forge_url(), ollama()))
    async def _gpu_mem():
        return await asyncio.to_thread(vram.gpu_memory) if has_local else None

    async def _backend_status(b):
        # 「使わない」にしたバックエンドには問い合わせない（URL は残してある）
        if not backend_enabled(b.id):
            return {"ok": False, "disabled": True}
        return await b.status()
    st_comfy, st_forge, st_ollama, gpu = await asyncio.gather(
        _backend_status(comfy_backend),
        _backend_status(forge_backend),
        _ollama_status(),
        _gpu_mem(),
    )
    meta = _meta_payload()
    st_active = st_forge if meta["backend"] == "forge" else st_comfy
    # PrismUI で管理しているエンジンの状態。startable: 止まっていても生成を押せば起動して待つ（この PC からのときだけ。14 章）
    local = engines.local_problem(request) is None
    eng = {eid: {"state": engines.manager.state_of(eid), "startable": local and engines.manager.startable(eid)}
           for eid in engines.manager.procs}
    return {**meta, "gpu": gpu, "active": st_active, "comfy": st_comfy, "forge": st_forge, "ollama": st_ollama,
            "engines": eng}


class BackendSwitchReq(BaseModel):
    backend: str


@router.put("/api/backend")
async def switch_backend(req: BackendSwitchReq, request: Request):
    if req.backend not in hub.backends or not backend_enabled(req.backend):
        raise HTTPException(400, tr("server.common.unknownBackend", name=req.backend))
    changed = CFG.get("backend") != req.backend
    CFG["backend"] = req.backend
    save_cfg()
    if changed:   # 切り替えた先が PrismUI で管理しているエンジンなら、その場で起動を始める（14 章）
        await autostart_backend(request)
    return {"ok": True, **_meta_payload()}


class ProfileSwitchReq(BaseModel):
    profile: str


@router.put("/api/profile")
async def switch_profile(req: ProfileSwitchReq):
    if req.profile not in CFG["profiles"]:
        raise HTTPException(400, tr("server.common.unknownProfile", name=req.profile))
    CFG["profile"] = req.profile
    invalidate_ckpt_map()
    save_cfg()
    return {"ok": True, **_meta_payload()}


@router.get("/api/workflows")
async def list_workflows():
    return {"workflows": workflow_names()}


@router.get("/api/backend/modules")
async def backend_modules(backend: str | None = None):
    b = get_backend(backend or "forge")
    return {"modules": await b.list_modules() or [], "backend": b.id}


@router.get("/api/view")
async def view(filename: str, subfolder: str = "", type: str = "output"):
    r = await comfy_backend.view(filename, subfolder, type)
    if r.status_code != 200:
        raise HTTPException(r.status_code, tr("server.common.imageNotFound"))
    return Response(
        r.content,
        media_type=r.headers.get("content-type", "image/png"),
        headers={"Cache-Control": "max-age=86400"},
    )


@router.post("/api/interrupt")
async def interrupt():
    await get_backend().interrupt_active()
    return {"ok": True}


# ---------- 解放 ----------
@router.post("/api/free/backend")
async def free_active_backend():
    b = get_backend()
    return await b.free_memory()


@router.post("/api/free/comfy")
async def free_comfy():
    return await comfy_backend.free_memory()


@router.post("/api/free/forge")
async def free_forge():
    return await forge_backend.free_memory()


@router.post("/api/free/ollama")
async def free_ollama():
    names = await unload_ollama_models(wait=8.0)
    vram.invalidate()
    # 待っても降りないもの（Ollama がまだ処理を続けている）は画面で知らせる
    try:
        remaining = [n for n in await ollama_loaded() if n in names]
    except Exception:
        remaining = []
    return {"ok": True, "unloaded": names, "remaining": remaining}


# ---------- 進捗・プレビュー・キューの配信（共通 WebSocket） ----------
@router.websocket("/ws")
async def ws_clients(ws: WebSocket):
    await ws.accept()
    hub.clients.add(ws)
    try:
        await ws.send_text(json.dumps({"type": "hub_queue", "data": hub.summary()}, ensure_ascii=False))
        while True:
            await ws.receive_text()
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        hub.clients.discard(ws)


# ---------- 新しい版の確認（1日1回まで GitHub に問い合わせ、結果は覚えておく） ----------
@router.get("/api/update")
async def update_status(request: Request, force: bool = False):
    return await selfupdate.info(http, force=force, local_block=engines.local_problem(request))


# ---------- アプリ内アップデート（docs/self-update.md 6 章）。この PC の画面からだけ ----------
@router.post("/api/update/apply")
async def update_apply(request: Request):
    key = engines.local_problem(request)
    if key:
        raise HTTPException(403, tr(key))
    return await selfupdate.start(http, hub.broadcast, hub, downloader, engines.manager)


# ---------- フォルダを開く（決まったフォルダだけ。パスは受け取らない） ----------
class OpenFolderReq(BaseModel):
    which: str


@router.post("/api/open-folder")
async def open_folder(req: OpenFolderReq):
    roots = {"outputs": output_root, "temp": temp_root, "wildcards": wildcard_root}
    if req.which not in roots:
        raise HTTPException(400, tr("server.openFolder.unknown"))
    d = roots[req.which]()
    try:
        d.mkdir(parents=True, exist_ok=True)
        reveal_in_explorer(d)
    except OSError as e:
        raise HTTPException(500, tr("server.openFolder.failed", d=str(d), msg=str(e))) from e
    return {"ok": True, "path": str(d)}


# ---------- フォルダを選ぶ（OS 標準の選択画面） ----------
# ブラウザからはフォルダのフルパスが取れないので、PrismUI を動かしている PC で選択画面を開く。
# 別の PC から開いた画面では、選択画面がこの PC に出てしまって分からないので使わせない
LOOPBACK = ("127.0.0.1", "::1", "localhost")
_pick_lock = asyncio.Lock()


def _is_local(request: Request) -> bool:
    return bool(request.client) and request.client.host in LOOPBACK


@router.get("/api/pick-folder")
async def pick_folder_available(request: Request):
    return {"available": _is_local(request)}


class PickFolderReq(BaseModel):
    initial: str = ""
    title: str = ""


@router.post("/api/pick-folder")
async def pick_folder(req: PickFolderReq, request: Request):
    if not _is_local(request):
        raise HTTPException(403, tr("server.pickFolder.notLocal"))
    if _pick_lock.locked():
        raise HTTPException(409, tr("server.pickFolder.alreadyOpen"))
    async with _pick_lock:
        flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
        proc = await asyncio.create_subprocess_exec(
            sys.executable, str(APP_DIR / "system" / "folderpick.py"), req.initial, req.title,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, creationflags=flags,
        )
        out, err = await proc.communicate()
    if proc.returncode != 0:
        raise HTTPException(500, tr("server.pickFolder.failed", msg=(err.decode("utf-8", "replace").strip().splitlines() or ["?"])[-1]))
    try:
        path = json.loads(out.decode("utf-8").strip() or '""')
    except ValueError:
        path = ""
    return {"path": path if isinstance(path, str) else ""}
