"""画面の状態（入力中のプロンプト・生成設定・ADetailer・テーマなど）の保存

ブラウザの localStorage はブラウザ・URL（localhost / 127.0.0.1・ポート）ごとに別物なので、
開き方が変わると「消えた」ように見える。消えると困るものは userdata/ui_state.json に持つ。
どのキーを保存するかは画面側（static/js/core/dom.js の SYNC_KEYS）が決める。
"""
import json
import re

from fastapi import APIRouter, HTTPException, Request

from core import i18n
from core.settings import UI_STATE_PATH
from core.util import atomic_write_json
from core.i18n import tr

router = APIRouter()

MAX_BODY = 4 * 1024 * 1024  # 入力中のプロンプトや ADetailer 設定が入る程度。画像などは入れない
KEY_RE = re.compile(r"^[A-Za-z0-9_:.\-]{1,100}$")


def _load() -> dict | None:
    """保存済みの状態。まだ無い（または壊れている）ときは None"""
    try:
        d = json.loads(UI_STATE_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    st = d.get("state") if isinstance(d, dict) else None
    return st if isinstance(st, dict) else None


@router.get("/api/ui-state")
async def get_ui_state():
    st = _load()
    return {"exists": st is not None, "state": st or {}}


@router.post("/api/ui-state")
async def update_ui_state(request: Request):
    """{"set": {キー: 値}, "delete": [キー]} を今の状態に重ねて保存する。
    画面を閉じる直前の送信（navigator.sendBeacon）でも使うので POST で受ける"""
    raw = await request.body()
    if len(raw) > MAX_BODY:
        raise HTTPException(413, tr("server.uiState.uiStateTooLarge"))
    try:
        body = json.loads(raw or b"{}")
    except ValueError:
        raise HTTPException(400, tr("server.uiState.couldNotReadUIState"))
    if not isinstance(body, dict):
        raise HTTPException(400, tr("server.uiState.uiStateHasInvalidFormat"))
    sets = body.get("set") or {}
    dels = body.get("delete") or []
    if not isinstance(sets, dict) or not isinstance(dels, list):
        raise HTTPException(400, tr("server.uiState.uiStateHasInvalidFormat"))
    bad = [k for k in [*sets, *dels] if not isinstance(k, str) or not KEY_RE.match(k)]
    if bad:
        raise HTTPException(400, tr("server.uiState.keyCanTSaved", name=repr(bad[0])))

    # 読み込み〜保存の間に await を挟まないので、同時に届いても混ざらない
    st = _load() or {}
    st.update(sets)
    for k in dels:
        st.pop(k, None)
    atomic_write_json(UI_STATE_PATH, {"version": 1, "state": st})
    i18n.set_lang(st.get("lang"))  # サーバーのメッセージの言語も揃える
    return {"ok": True, "count": len(st)}
