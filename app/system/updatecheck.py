"""新しい版の確認：GitHub の最新リリースと手元のバージョンを比べる

- 問い合わせは1日1回まで。結果は .cache/update.json に覚えておく
- 送るのは普通にページを開くのと同じ情報だけ（認証なし・利用者の情報は付けない）
- 知らせるだけで、自動では更新しない。更新は利用者が押したときに selfupdate.py が行う
- 配布 zip の URL と SHA256（アセットの digest、なければ .sha256 のアセット）もここで覚えておく
- リリースノート（本文の Markdown）も覚えておく。版を飛ばした人に間の版の分も見せるため、
  最新だけでなく直近の一覧（RELEASES_PER_PAGE 件）を 1 回の問い合わせで取る
"""
import json
import re
import time
import tomllib

import httpx

from paths import APP_DIR, ROOT
from core.settings import CFG

REPO = "fonx-fon/PrismUI"
RELEASES_PER_PAGE = 10
API_URL = f"https://api.github.com/repos/{REPO}/releases?per_page={RELEASES_PER_PAGE}"
RELEASES_URL = f"https://github.com/{REPO}/releases/latest"
CACHE = ROOT / ".cache" / "update.json"
INTERVAL = 24 * 3600
RETRY_AFTER_ERROR = 3600  # つながらなかったときは1時間後にもう一度
NOTES_MAX = 20000  # 1 つの版のノートの長さの上限（文字数）
# ノートのうち、ここから下は画面に出さない（ダウンロードの案内と、自動で付く Full Changelog）
_NOTES_CUT = re.compile(r"^(#{1,6}\s*(ダウンロード|Download)\b|\*\*Full Changelog\*\*)", re.I | re.M)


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
    if r.status_code != 200:
        return {"checked_at": time.time(), "ok": False}
    try:
        items = r.json()
    except ValueError:
        return {"checked_at": time.time(), "ok": False}
    if not isinstance(items, list):  # 想定外の答え（プロキシなど）。覚えている最新版を空で上書きしない
        return {"checked_at": time.time(), "ok": False}
    rels = _releases(items)
    if not rels:  # まだリリースがない
        return {"checked_at": time.time(), "ok": True, "latest": "", "url": RELEASES_URL, "releases": []}
    top = rels[0]
    return {
        "checked_at": time.time(),
        "ok": True,
        "latest": top["version"],
        "url": top["url"] or RELEASES_URL,
        **_zip_asset(top.pop("assets"), top["version"]),
        "releases": [{k: v for k, v in x.items() if k != "assets"} for x in rels],
    }


def _releases(items: list) -> list[dict]:
    """一覧から下書き・プレリリースを除き、版の新しい順に並べる（/releases/latest と同じものが先頭に来る）"""
    out = []
    for d in items:
        if not isinstance(d, dict) or d.get("draft") or d.get("prerelease"):
            continue
        v = str(d.get("tag_name") or "").lstrip("vV")
        if not v:
            continue
        out.append({"version": v, "url": str(d.get("html_url") or ""),
                    "body": trim_notes(str(d.get("body") or "")),
                    "assets": d["assets"] if isinstance(d.get("assets"), list) else []})
    out.sort(key=lambda x: _ver_tuple(x["version"]), reverse=True)
    return out


def trim_notes(body: str) -> str:
    """リリースノートから画面に出す部分を取り出す（ダウンロードの案内から下を落とす）"""
    body = body.replace("\r\n", "\n")
    m = _NOTES_CUT.search(body)
    if m:
        body = body[:m.start()]
    return body.strip()[:NOTES_MAX]


def notes_for(c: dict, current: str = CURRENT) -> tuple[list[dict], dict | None]:
    """覚えている一覧から（今より新しい版のノート（新しい順）, 今の版のノート）を返す"""
    newer, cur = [], None
    for x in c.get("releases") or []:
        if not isinstance(x, dict):
            continue
        v = str(x.get("version") or "")
        item = {"version": v, "url": str(x.get("url") or ""), "body": str(x.get("body") or "")}
        if is_newer(v, current):
            newer.append(item)
        elif cur is None and _ver_tuple(v) == _ver_tuple(current):
            cur = item
    return newer, cur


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
    # 1.6.0 までのキャッシュにはノートがないので、一度だけ問い合わせ直す
    # （つながらなかったときの分は RETRY_AFTER_ERROR に任せる。毎回問い合わせないように）
    stale = stale or (bool(c.get("ok")) and "releases" not in c)
    if force or stale:
        fresh = await _fetch(http)
        # つながらなかったときは、前に分かった最新版を残しておく
        if not fresh["ok"] and c.get("latest"):
            fresh = {**c, "checked_at": fresh["checked_at"], "ok": False}
        c = fresh
        _save_cache(c)
    latest = c.get("latest") or ""
    newer, cur = notes_for(c)
    return {**base, "latest": latest, "newer": is_newer(latest), "url": c.get("url") or RELEASES_URL,
            "zip_url": c.get("zip_url") or "", "zip_size": c.get("zip_size") or 0,
            "zip_sha256": c.get("zip_sha256") or "", "sha256_url": c.get("sha256_url") or "",
            "notes": newer, "current_notes": cur}
