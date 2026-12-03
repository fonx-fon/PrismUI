"""Civitai API の呼び出し（APIキーの付与と、エラーを画面に出せる日本語にする処理をまとめる）"""
import os

import httpx

API_BASE = os.environ.get("HUB_CIVITAI_API", "https://civitai.com/api/v1")


class CivitaiError(Exception):
    def __init__(self, message: str, status_code: int = 502):
        super().__init__(message)
        self.status_code = status_code


def auth_headers(api_key: str | None) -> dict[str, str]:
    return {"Authorization": f"Bearer {api_key}"} if api_key else {}


async def get_json(
    client: httpx.AsyncClient,
    path: str,
    *,
    api_key: str | None = None,
    params: dict | None = None,
    api_base: str | None = None,
    not_found: str = "モデルが見つかりません（削除されたか、非公開です）",
    timeout: float = 30,
):
    """GET して JSON を返す。失敗したら CivitaiError（status_code は HTTP の返し方の目安）"""
    url = f"{(api_base or API_BASE).rstrip('/')}/{path.lstrip('/')}"
    try:
        r = await client.get(url, params=params, headers=auth_headers(api_key), timeout=timeout)
    except httpx.HTTPError as e:
        raise CivitaiError(f"Civitai に接続できません: {e.__class__.__name__}", 502)
    if r.status_code == 404:
        raise CivitaiError(not_found, 404)
    if r.status_code in (401, 403):
        raise CivitaiError("Civitai の APIキーが無効か、アクセス権限がありません", 403)
    if r.status_code == 429:
        raise CivitaiError("Civitai の回数制限にかかりました。少し待ってから試してください", 429)
    if r.status_code != 200:
        raise CivitaiError(f"Civitai から取得できません（HTTP {r.status_code}）", 502)
    try:
        return r.json()
    except ValueError:
        raise CivitaiError("Civitai の応答を読み取れませんでした", 502)
