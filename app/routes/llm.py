"""LLM 機能（Ollama：タグ→自然文・説明文から作る・プロンプト整理）の API。

Ollama への依頼、プリセットの設定と履歴の保存は prompt/llm.py で行い、ここでは画面とのやりとりだけを書く
"""
from fastapi import APIRouter, Request
from pydantic import BaseModel

from prompt import llm

router = APIRouter()


class LlmCfgReq(BaseModel):
    funcs: dict
    categories: list[str]


class LlmCommonReq(BaseModel):
    model: str = ""
    think: bool = False


class RunReq(BaseModel):
    func: str
    text: str
    profile: str | None = None
    preset_id: str | None = None
    preset: dict | None = None    # LLM タブの「試す」：保存前の内容で実行
    mode: str | None = None       # organize: keep / regroup


@router.get("/api/llm/models")
async def api_models():
    return {"models": await llm.list_models()}


@router.get("/api/llm/config")
async def api_get_cfg():
    return llm.config_view()


@router.put("/api/llm/config")
async def api_put_cfg(req: LlmCfgReq):
    llm.update_config(req.funcs, req.categories)
    return {"ok": True}


@router.put("/api/llm/common")
async def api_put_common(req: LlmCommonReq):
    """どの機能でも使うモデル・考える設定（スタジオの ✦ LLM メニューで選ぶ）"""
    llm.update_common(req.model, req.think)
    return {"ok": True}


@router.get("/api/llm/history")
async def api_hist():
    return {"items": llm.history()}


@router.delete("/api/llm/history")
async def api_hist_clear():
    llm.clear_history()
    return {"ok": True}


@router.post("/api/llm/run")
async def api_run(req: RunReq, request: Request):
    """画面の「停止」（接続の切断）に気づいたら、Ollama への依頼も打ち切る"""
    return await llm.run_watching(request.is_disconnected, **req.model_dump())
