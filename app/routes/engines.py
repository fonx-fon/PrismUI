"""PrismUI で入れるエンジン（ComfyUI / Forge Neo）の導入・起動・停止・ログ・アンインストール（docs/engine-install.md）"""
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

import applog
from system import engines
from system import selfupdate
from system.engines import manager
from core.i18n import tr
from services import autostart_backend, hub
from core.settings import CFG, ENGINE_IDS, save_cfg
from core.util import reveal_in_explorer

router = APIRouter()

def _require_local(request: Request):
    """入れる・起動する・消す操作は、この PC で開いた PrismUI の画面からだけ許す（engines.local_problem）"""
    key = engines.local_problem(request)
    if key:
        raise HTTPException(403, tr(key))


def _eid(eid: str) -> str:
    if eid not in ENGINE_IDS:
        raise HTTPException(404, tr("server.common.unknownBackend", name=eid))
    return eid


@router.get("/api/engines")
async def engines_state(request: Request):
    return {**manager.snapshot(), "local": engines.local_problem(request) is None}


@router.get("/api/engines/preflight")
async def engines_preflight(which: str = Query("comfy,forge", alias="engines")):
    selected = [e for e in which.split(",") if e in ENGINE_IDS] or list(ENGINE_IDS)
    return await run_in_threadpool(engines.preflight, selected)


class InstallReq(BaseModel):
    engines: list[str]


@router.post("/api/engines/install")
async def engines_install(req: InstallReq, request: Request):
    _require_local(request)
    selfupdate.ensure_not_updating()
    # 入れる入口は実験的機能のフラグ（config.json の engine_install）で閉じている。画面を通さずに呼ばれても入れない
    if not CFG.get("engine_install", False):
        raise HTTPException(403, tr("server.engines.installDisabled"))
    # 入り終わっているものは入れ直さない（作り直しの git clean で、あとから足したノードなどを消さないため）
    selected = [e for e in ENGINE_IDS if e in req.engines and not engines.is_installed(e)]
    if not selected:
        raise HTTPException(400, tr("server.engines.noneSelected"))
    pf = await run_in_threadpool(engines.preflight, selected)
    if not pf["ok"]:
        raise HTTPException(400, tr("server.engines.preflightFailed"))
    selfupdate.ensure_not_updating()   # 事前の確かめのあいだに更新が始まっていないか
    try:
        return manager.start_install(selected)
    except RuntimeError as e:
        raise HTTPException(409, str(e)) from e


@router.post("/api/engines/{eid}/start")
async def engine_start(eid: str, request: Request):
    _require_local(request)
    _eid(eid)
    if manager.installing(eid):
        raise HTTPException(409, tr("server.engines.busyInstalling"))
    try:
        return await manager.start(eid)
    except RuntimeError as e:
        raise HTTPException(400, str(e)) from e


@router.post("/api/engines/{eid}/stop")
async def engine_stop(eid: str, request: Request):
    _require_local(request)
    _eid(eid)
    if manager.installing(eid):
        raise HTTPException(409, tr("server.engines.busyInstalling"))
    return await manager.stop(eid)


@router.post("/api/engines/{eid}/uninstall")
async def engine_uninstall(eid: str, request: Request):
    _require_local(request)
    _eid(eid)
    try:
        return await manager.uninstall(eid)
    except (RuntimeError, OSError) as e:
        raise HTTPException(409, str(e)) from e


class EnginesCfgReq(BaseModel):
    autostart: bool | None = None


@router.put("/api/engines")
async def engines_config(req: EnginesCfgReq, request: Request):
    """エンジン全体の設定。autostart: PrismUI の起動時・バックエンドの切り替え時に起動する（14・15 章）"""
    _require_local(request)
    if req.autostart is not None:
        CFG["engines_autostart"] = bool(req.autostart)
        save_cfg()
    await manager.notify()
    return manager.snapshot()


class EngineCfgReq(BaseModel):
    enabled: bool | None = None
    port: int | None = None
    args: list[str] | None = None


@router.put("/api/engines/{eid}")
async def engine_config(eid: str, req: EngineCfgReq, request: Request):
    """使う／使わない・ポート・足す起動引数。ポートと引数は次に起動したときから効く"""
    _require_local(request)
    _eid(eid)
    ec = CFG["engines"][eid]
    prev_backend = CFG.get("backend")
    if req.enabled is not None:
        en = dict(CFG["backends_enabled"])
        en[eid] = bool(req.enabled)
        if not any(en.values()):
            raise HTTPException(400, tr("server.engines.needOneBackend"))
        CFG["backends_enabled"] = en
        if not en.get(CFG.get("backend")):
            CFG["backend"] = next(k for k in ENGINE_IDS if en[k])
    url_changed = False
    if req.port is not None:
        if not 1024 <= req.port <= 65535:
            raise HTTPException(400, tr("server.engines.badPort"))
        other = {CFG["engines"][o]["port"] for o in ENGINE_IDS if o != eid and CFG["engines"][o]["managed"]}
        if req.port in other:
            raise HTTPException(400, tr("server.engines.portTaken", port=req.port))
        if req.port != ec["port"]:
            ec["port"] = req.port
            # 動いている間は今のポートのまま。URL は次に起動したときに start() が合わせる
            if ec["managed"] and manager.procs[eid].state not in ("starting", "ready", "stopping"):
                CFG[eid] = f"http://127.0.0.1:{req.port}"
                url_changed = True
    if req.args is not None:
        ec["args"] = [a.strip() for a in req.args if a.strip()]
    save_cfg()
    if url_changed:
        await hub.reconnect(eid)
    if CFG.get("backend") != prev_backend:   # 「使わない」にしたので、もう片方へ切り替わった
        await autostart_backend(request)
    await manager.notify()
    # backend: 今のバックエンドを「使わない」にしたとき、どちらへ切り替わったか（画面が一覧を読み直す）
    return {**manager.snapshot(), "backend": CFG.get("backend")}


@router.get("/api/engines/{eid}/log")
async def engine_log(eid: str, lines: int = 80):
    """ログの末尾（エンジンの名前か install）"""
    if eid != "install":
        _eid(eid)
    p = manager.procs[eid].log_path if eid in manager.procs else None
    if eid == "install" and manager.install_state.get("log"):
        p = applog.LOG_DIR / manager.install_state["log"]
    p = p or applog.latest_log(eid)
    text = await run_in_threadpool(applog.tail, p, max(10, min(lines, 1000)))
    return {"name": p.name if p else "", "text": text}


@router.post("/api/engines/open-logs")
async def engine_open_logs(request: Request):
    _require_local(request)
    applog.LOG_DIR.mkdir(parents=True, exist_ok=True)
    reveal_in_explorer(applog.LOG_DIR)
    return {"ok": True, "path": str(applog.LOG_DIR)}
