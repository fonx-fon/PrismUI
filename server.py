"""customUI hub — ComfyUI / Forge Neo と Ollama をまとめて扱う自作画面のサーバー

アプリの組み立て（起動・終了処理、ルートの登録、静的ファイル配信）だけを持つ。
設定は settings.py、共有オブジェクトは services.py、API は routes/ 以下。
"""
import asyncio
import mimetypes
from contextlib import asynccontextmanager

import uvicorn
from fastapi import FastAPI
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


@asynccontextmanager
async def lifespan(_app):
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


app = FastAPI(title="customUI hub", lifespan=lifespan)

# API ルート（パスの重なりはないので順不同。静的ファイルの mount より前に登録すること）
for r in (system, models, downloads, models_manage, inputs_ad, generate, sozai, images, tags, config):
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
    print(f"customUI hub: http://{host}:{port}")
    uvicorn.run(app, host=host, port=port)
