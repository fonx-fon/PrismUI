"""PrismUI — ComfyUI / Forge Neo と Ollama をまとめて扱う自作画面のサーバー

アプリの組み立て（起動・終了処理、ルートの登録、静的ファイル配信）だけを持つ。
設定は settings.py、共有オブジェクトは services.py、API は routes/ 以下。
"""
import asyncio
import mimetypes
from contextlib import asynccontextmanager

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import RedirectResponse
from fastapi.staticfiles import StaticFiles

import llm
from routes import (
    config,
    downloads,
    generate,
    images,
    inputs_ad,
    models,
    models_manage,
    sozai,
    system,
    tags,
    ui_state,
)
from services import (
    downloader,
    http,
    hub,
    input_store,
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


@asynccontextmanager
async def lifespan(_app):
    asyncio.get_running_loop().set_exception_handler(quiet_connection_reset)
    # 起動時に前回の一時保存画像と一時サムネイルキャッシュ・古い入力画像を掃除する
    startup_cleanup()
    input_store.cleanup(keep_ids=hub.active_input_ids())
    hub.start()
    downloader.start()
    purge_task = asyncio.create_task(trash_purge_loop())
    yield
    purge_task.cancel()
    await downloader.stop()
    await hub.stop()


app = FastAPI(title="PrismUI", lifespan=lifespan)

# 画面の状態（テーマ・入力中のプロンプトなど）はブラウザの localStorage に保存され、
# localStorage は「localhost」と「127.0.0.1」で別物になる。どちらで開いても同じ状態になるよう、
# 127.0.0.1 で画面を開いたときは localhost へ転送する（API・WebSocket は転送しない）
PAGE_PATHS = ("/", "/index.html")


@app.middleware("http")
async def redirect_loopback_ip(request: Request, call_next):
    if request.method in ("GET", "HEAD") and request.url.hostname == "127.0.0.1" and request.url.path in PAGE_PATHS:
        # 307：一時的な転送（ブラウザに覚えさせない。設定を変えたときに困らないように）
        return RedirectResponse(str(request.url.replace(hostname="localhost")), status_code=307)
    return await call_next(request)


# API ルート（パスの重なりはないので順不同。静的ファイルの mount より前に登録すること）
for r in (system, models, downloads, models_manage, inputs_ad, generate, sozai, images, tags, config, ui_state):
    app.include_router(r.router)


# ---------- LLM（Ollama）機能 ----------
llm.setup(http=http, ollama_url=ollama, userdata=USERDATA_DIR,
          profile_kind=lambda pid: "anima" if (pid or active_profile_id()) == "anima" else "sdxl")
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

if __name__ == "__main__":
    host, port = CFG.get("host", "127.0.0.1"), CFG.get("port", 7861)
    # この PC だけで使う設定なら localhost で案内する（上の転送と同じ理由。下に出る uvicorn の 127.0.0.1 も転送される）
    shown = "localhost" if host in ("127.0.0.1", "localhost") else host
    print(f"PrismUI: http://{shown}:{port}  ← ここを開いてください")
    # アクセスログ（1リクエスト1行）は画面を開いているだけで流れ続け、エラーが埋もれるので標準では出さない。
    # 調べたいときは userdata/config.json に "access_log": true を書く（エラーと起動時の案内はどちらでも出る）
    uvicorn.run(app, host=host, port=port, access_log=bool(CFG.get("access_log", False)))
