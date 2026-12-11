"""PrismUI — ComfyUI / Forge Neo と Ollama をまとめて扱う自作画面のサーバー

アプリの組み立て（起動・終了処理、ルートの登録、静的ファイル配信）だけを持つ。
設定は settings.py、共有オブジェクトは services.py、API は routes/ 以下。
"""
import asyncio
import logging
import mimetypes
import webbrowser
from contextlib import asynccontextmanager

import applog

if __name__ == "__main__":
    # 窓（start.bat）に出るものをファイル（logs/）にも残す。エラーを後から追えるように
    applog.tee_std("prismui")

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import RedirectResponse
from fastapi.staticfiles import StaticFiles

import engines
import llm
from routes import (
    config,
    downloads,
    engines as engines_routes,
    generate,
    images,
    inputs_ad,
    models,
    models_manage,
    param_presets,
    setup,
    sozai,
    system,
    tags,
    ui_state,
)
from services import (
    autostart_backend,
    downloader,
    http,
    hub,
    input_store,
    prepare_vram_for_llm,
    startup_cleanup,
    trash_purge_loop,
)
from settings import BASE, CFG, USERDATA_DIR, active_profile_id, ollama


def quiet_connection_reset(loop, context):
    """Windows（Proactor）で、ブラウザが先に切った接続を後片付けするときの ConnectionResetError だけを黙らせる。
    リクエストの処理は終わっていて害はないが、再読み込みやタブを閉じるたびに長いトレースバックが出るため。
    それ以外の例外はこれまでどおり表示する"""
    exc = context.get("exception")
    where = f"{context.get('handle', '')} {context.get('message', '')}"
    if isinstance(exc, ConnectionResetError) and "_call_connection_lost" in where:
        return
    loop.default_exception_handler(context)


async def open_browser_when_ready():
    """設定がオンなら、サーバーがつながるようになってから既定のブラウザで画面を開く"""
    if not CFG.get("open_browser", True):
        return
    host, port = CFG.get("host", "127.0.0.1"), CFG.get("port", 7870)
    # lifespan の起動処理は待ち受けを始める前に走るので、つながるまで待ってから開く
    probe = "127.0.0.1" if host in ("", "0.0.0.0", "::", "localhost") else host
    for _ in range(120):   # 最長 30 秒
        try:
            _r, w = await asyncio.open_connection(probe, port)
            w.close()
            break
        except OSError:
            await asyncio.sleep(0.25)
    else:
        return
    # 127.0.0.1 は localhost へ転送されるので、最初から localhost で開く
    url_host = "localhost" if probe in ("127.0.0.1", "::1") else host
    await asyncio.to_thread(webbrowser.open, f"http://{url_host}:{port}/")


@asynccontextmanager
async def lifespan(_app):
    asyncio.get_running_loop().set_exception_handler(quiet_connection_reset)
    # 起動時に前回の一時保存画像と一時サムネイルキャッシュ・古い入力画像を掃除する
    startup_cleanup()
    input_store.cleanup(keep_ids=hub.active_input_ids())
    hub.start()
    downloader.start()
    # 今のバックエンドが PrismUI で管理しているエンジンなら、それだけを起動する（docs/engine-install.md 14 章）
    autostart_task = asyncio.create_task(autostart_backend())
    purge_task = asyncio.create_task(trash_purge_loop())
    browser_task = asyncio.create_task(open_browser_when_ready())
    yield
    browser_task.cancel()
    purge_task.cancel()
    autostart_task.cancel()
    await downloader.stop()
    engines.manager.shutdown()   # PrismUI で起動したエンジンも止める（落ちたときもジョブが閉じて止まる）
    await hub.stop()


app = FastAPI(title="PrismUI", lifespan=lifespan)

# 画面の状態（テーマ・入力中のプロンプトなど）はブラウザの localStorage に保存され、
# localStorage は「localhost」と「127.0.0.1」で別物になる。どちらで開いても同じ状態になるよう、
# 127.0.0.1 で画面を開いたときは localhost へ転送する（API・WebSocket は転送しない）
PAGE_PATHS = ("/", "/index.html")


class RedirectLoopbackIp:
    """画面のページを 127.0.0.1 で開かれたら localhost へ転送する。
    @app.middleware("http")（BaseHTTPMiddleware）で書くと、画面側が接続を切ったこと（LLM の停止など）が
    API に伝わらなくなるので、素の ASGI ミドルウェアで書く"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope["method"] in ("GET", "HEAD") and scope["path"] in PAGE_PATHS:
            request = Request(scope)
            if request.url.hostname == "127.0.0.1":
                # 307：一時的な転送（ブラウザに覚えさせない。設定を変えたときに困らないように）
                await RedirectResponse(str(request.url.replace(hostname="localhost")), status_code=307)(scope, receive, send)
                return
        await self.app(scope, receive, send)


app.add_middleware(RedirectLoopbackIp)


# API ルート（パスの重なりはないので順不同。静的ファイルの mount より前に登録すること）
for r in (system, models, downloads, models_manage, inputs_ad, generate, sozai, param_presets, images, tags, config, ui_state, setup,
          engines_routes):
    app.include_router(r.router)


# ---------- LLM（Ollama）機能 ----------
llm.setup(http=http, ollama_url=ollama, userdata=USERDATA_DIR,
          profile_kind=lambda pid: "anima" if (pid or active_profile_id()) == "anima" else "sdxl",
          keep_alive=lambda: str(CFG.get("llm_keep_alive", "") or ""), before_run=prepare_vram_for_llm)
app.include_router(llm.router)


# Windows 環境の一部で .js が text/plain と判定され ES Modules がブロックされるのを防ぐ
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/css", ".css")


class NoCacheStaticFiles(StaticFiles):
    async def get_response(self, path: str, scope):
        res = await super().get_response(path, scope)
        if res.status_code == 200:
            res.headers["Cache-Control"] = "no-cache"
        return res


app.mount("/", NoCacheStaticFiles(directory=BASE / "static", html=True), name="static")

def _quiet_ws_log(record: logging.LogRecord) -> bool:
    """WebSocket の接続・切断の知らせ（画面を開く・更新するたびに出る）を捨てる"""
    # 捨てるのは例外の付かない INFO だけ。警告やエラーは同じ文でも残す
    if record.levelno != logging.INFO or record.exc_info:
        return True
    msg = record.getMessage()
    accepted = ' - "WebSocket ' in msg and msg.endswith('" [accepted]')
    return not (accepted or msg in ("connection open", "connection closed"))


if __name__ == "__main__":
    host, port = CFG.get("host", "127.0.0.1"), CFG.get("port", 7870)
    # アクセスログ（1リクエスト1行）は画面を開いているだけで流れ続け、エラーが埋もれるので標準では出さない。
    # 調べたいときは userdata/config.json に "access_log": true を書く（エラーと起動時の案内はどちらでも出る）
    # WebSocket の接続の知らせはアクセスログではなく uvicorn.error から出るので、同じ設定でまとめて止める
    access_log = bool(CFG.get("access_log", False))
    if not access_log:
        logging.getLogger("uvicorn.error").addFilter(_quiet_ws_log)
    uvicorn.run(app, host=host, port=port, access_log=access_log)
