"""新しい版の確認：GitHub の最新リリースと手元のバージョンを比べる

- 問い合わせは1日1回まで。結果は .cache/update.json に覚えておく
- 送るのは普通にページを開くのと同じ情報だけ（認証なし・利用者の情報は付けない）
- 知らせるだけで、自動では更新しない。更新は利用者が押したときに selfupdate.py が行う
- 配布 zip の URL と SHA256（アセットの digest、なければ .sha256 のアセット）もここで覚えておく
"""
import json
import re
import time
import tomllib

import httpx

from paths import APP_DIR, ROOT
from core.settings import CFG

REPO = "fonx-fon/PrismUI"
API_URL = f"https://api.github.com/repos/{REPO}/releases/latest"
RELEASES_URL = f"https://github.com/{REPO}/releases/latest"
CACHE = ROOT / ".cache" / "update.json"
INTERVAL = 24 * 3600
RETRY_AFTER_ERROR = 3600  # つながらなかったときは1時間後にもう一度


def _read_version() -> str:
    try:
        return tomllib.loads((APP_DIR / "pyproject.toml").read_text(encoding="utf-8"))["project"]["version"]
    except Exception:
        return "0"


CURRENT = _read_version()


def _ver_tuple(v: str) -> tuple[int, ...]:
    """'v1.2.3' / '1.2' → (1, 2, 3) / (1, 2, 0)。数字でないところ（-beta など）は無視"""
    nums = [int(x) for x in re.findall(r"\d+", (v or "").split("-")[0])[:3]]
    return tuple(nums + [0] * (3 - len(nums)))


def is_newer(latest: str, current: str = CURRENT) -> bool:
    return bool(latest) and _ver_tuple(latest) > _ver_tuple(current)


def enabled() -> bool:
    return bool(CFG.get("update_check", True))


def _load_cache() -> dict:
    try:
        return json.loads(CACHE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _save_cache(d: dict):
    try:
        CACHE.parent.mkdir(parents=True, exist_ok=True)
        CACHE.write_text(json.dumps(d, ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass


async def _fetch(http: httpx.AsyncClient) -> dict:
    try:
        r = await http.get(
            API_URL, timeout=8,
            headers={"Accept": "application/vnd.github+json", "User-Agent": "PrismUI"},
        )
    except Exception:
        return {"checked_at": time.time(), "ok": False}
    if r.status_code == 404:  # まだリリースがない
        return {"checked_at": time.time(), "ok": True, "latest": "", "url": RELEASES_URL}
    if r.status_code != 200:
        return {"checked_at": time.time(), "ok": False}
    d = r.json()
    latest = str(d.get("tag_name") or "").lstrip("vV")
    return {
        "checked_at": time.time(),
        "ok": True,
        "latest": latest,
        "url": d.get("html_url") or RELEASES_URL,
        **_zip_asset(d.get("assets") or [], latest),
    }


def _zip_asset(assets: list, latest: str) -> dict:
    """リリースのアセットから配布 zip（PrismUI-<版>.zip）の URL と、照合に使う値を取り出す"""
    name = f"PrismUI-{latest}.zip"
    out = {"zip_url": "", "zip_size": 0, "zip_sha256": "", "sha256_url": ""}
    for a in assets:
        if not isinstance(a, dict):
            continue
        if a.get("name") == name:
            out["zip_url"] = str(a.get("browser_download_url") or "")
            out["zip_size"] = int(a.get("size") or 0)
            digest = str(a.get("digest") or "")
            if digest.lower().startswith("sha256:"):
                out["zip_sha256"] = digest.split(":", 1)[1].strip().lower()
        elif a.get("name") == name + ".sha256":
            out["sha256_url"] = str(a.get("browser_download_url") or "")
    return out


async def status(http: httpx.AsyncClient, force: bool = False) -> dict:
    base = {"enabled": enabled(), "current": CURRENT}
    if not base["enabled"]:
        return {**base, "latest": "", "newer": False, "url": RELEASES_URL}
    c = _load_cache()
    age = time.time() - float(c.get("checked_at") or 0)
    stale = age > (INTERVAL if c.get("ok") else RETRY_AFTER_ERROR)
    if force or stale:
        fresh = await _fetch(http)
        # つながらなかったときは、前に分かった最新版を残しておく
        if not fresh["ok"] and c.get("latest"):
            fresh = {**c, "checked_at": fresh["checked_at"], "ok": False}
        c = fresh
        _save_cache(c)
    latest = c.get("latest") or ""
    return {**base, "latest": latest, "newer": is_newer(latest), "url": c.get("url") or RELEASES_URL,
            "zip_url": c.get("zip_url") or "", "zip_size": c.get("zip_size") or 0,
            "zip_sha256": c.get("zip_sha256") or "", "sha256_url": c.get("sha256_url") or ""}
