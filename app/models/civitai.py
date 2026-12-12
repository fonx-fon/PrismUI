"""Civitai API の呼び出し（APIキーの付与と、エラーを画面に出せる日本語にする処理をまとめる）"""
import os

import httpx
from core.i18n import tr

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
    not_found: str = "",
    timeout: float = 30,
):
    """GET して JSON を返す。失敗したら CivitaiError（status_code は HTTP の返し方の目安）"""
    url = f"{(api_base or API_BASE).rstrip('/')}/{path.lstrip('/')}"
    try:
        r = await client.get(url, params=params, headers=auth_headers(api_key), timeout=timeout)
    except httpx.HTTPError as e:
        raise CivitaiError(tr("server.civitai.cannotConnectCivitai", name=e.__class__.__name__), 502)
    if r.status_code == 404:
        raise CivitaiError(not_found or tr("server.civitai.modelNotFoundDeletedPrivate"), 404)
    if r.status_code in (401, 403):
        raise CivitaiError(tr("server.civitai.civitaiAPIKeyInvalidLacks"), 403)
    if r.status_code == 429:
        raise CivitaiError(tr("server.civitai.hitCivitaiRateLimitWait"), 429)
    if r.status_code != 200:
        raise CivitaiError(tr("server.civitai.cannotFetchCivitaiHttp", status_code=r.status_code), 502)
    try:
        return r.json()
    except ValueError:
        raise CivitaiError(tr("server.civitai.couldNotReadCivitaiResponse"), 502)
