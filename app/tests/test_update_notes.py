"""新しい版の確認（updatecheck.py）のリリースの一覧・ノートの読み取り"""
import asyncio

import httpx

from system import updatecheck


def _rel(tag, body="", draft=False, prerelease=False, assets=None):
    return {"tag_name": tag, "html_url": f"https://x/{tag}", "body": body,
            "draft": draft, "prerelease": prerelease, "assets": assets or []}


def test_trim_notes_drops_download_and_changelog():
    body = "## 変更点\r\n\r\n- a\r\n\r\n## ダウンロード / Download\r\n\r\nzip\r\n\r\n**Full Changelog**: https://x"
    assert updatecheck.trim_notes(body) == "## 変更点\n\n- a"
    assert updatecheck.trim_notes("- a\n\n**Full Changelog**: https://x") == "- a"
    assert updatecheck.trim_notes("## Download\nzip") == ""
    assert updatecheck.trim_notes("- a") == "- a"


def test_releases_ignore_bad_assets():
    assert updatecheck._releases([_rel("v1.0.0") | {"assets": 3}])[0]["assets"] == []


def test_releases_skip_draft_prerelease_and_sort():
    items = [_rel("v1.6.0"), _rel("v2.0.0-beta", prerelease=True), _rel("v1.10.0"),
             _rel("v1.9.0", draft=True), "junk", _rel("")]
    vs = [x["version"] for x in updatecheck._releases(items)]
    assert vs == ["1.10.0", "1.6.0"]


def test_notes_for_splits_newer_and_current():
    c = {"releases": [{"version": "1.8.0", "url": "u8", "body": "b8"},
                      {"version": "1.7.0", "url": "u7", "body": "b7"},
                      {"version": "1.6.0", "url": "u6", "body": "b6"},
                      {"version": "1.5.0", "url": "u5", "body": "b5"}]}
    newer, cur = updatecheck.notes_for(c, current="1.6.0")
    assert [x["version"] for x in newer] == ["1.8.0", "1.7.0"]
    assert cur == {"version": "1.6.0", "url": "u6", "body": "b6"}
    newer, cur = updatecheck.notes_for({}, current="1.6.0")
    assert newer == [] and cur is None


def _client(status, payload):
    return httpx.AsyncClient(transport=httpx.MockTransport(lambda req: httpx.Response(status, json=payload)))


def test_fetch_takes_latest_from_list():
    zip_asset = {"name": "PrismUI-1.7.0.zip", "browser_download_url": "https://x/z.zip", "size": 3}
    items = [_rel("v1.6.0", "## 変更点\n- old"), _rel("v1.7.0", "## 変更点\n- new\n## Download\nzip", assets=[zip_asset])]

    async def run():
        async with _client(200, items) as http:
            return await updatecheck._fetch(http)

    d = asyncio.run(run())
    assert d["ok"] and d["latest"] == "1.7.0" and d["url"] == "https://x/v1.7.0"
    assert d["zip_url"] == "https://x/z.zip"
    assert d["releases"][0] == {"version": "1.7.0", "url": "https://x/v1.7.0", "body": "## 変更点\n- new"}
    assert all("assets" not in x for x in d["releases"])


def test_fetch_no_release_and_error():
    async def run(status, payload):
        async with _client(status, payload) as http:
            return await updatecheck._fetch(http)

    d = asyncio.run(run(200, []))
    assert d["ok"] and d["latest"] == "" and d["releases"] == []
    assert asyncio.run(run(500, {}))["ok"] is False
    assert asyncio.run(run(200, {"message": "x"}))["ok"] is False
    assert asyncio.run(run(200, None))["ok"] is False


# ---------- status() のキャッシュ（前の版からの移行・つながらないとき） ----------
def _status_env(monkeypatch, tmp_path, cache):
    import json
    p = tmp_path / "update.json"
    if cache is not None:
        p.write_text(json.dumps(cache), encoding="utf-8")
    monkeypatch.setattr(updatecheck, "CACHE", p)
    monkeypatch.setattr(updatecheck, "enabled", lambda: True)
    return p


def _status(responses):
    """responses を順に返すサーバーで status() を呼び、問い合わせた回数を返す"""
    calls = []

    def handler(req):
        calls.append(req.url)
        status, payload = responses[min(len(calls), len(responses)) - 1]
        return httpx.Response(status, json=payload)

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            return await updatecheck.status(http)

    return asyncio.run(run()), calls


def test_status_old_cache_is_fetched_once(monkeypatch, tmp_path):
    import time
    old = {"checked_at": time.time(), "ok": True, "latest": "1.6.0", "url": "u"}  # 1.6.0 までの形（releases なし）
    _status_env(monkeypatch, tmp_path, old)
    st, calls = _status([(200, [_rel("v1.6.0", "## 変更点\n- a")])])
    assert len(calls) == 1 and st["latest"] == "1.6.0"
    _, calls = _status([(200, [])])
    assert calls == []  # 2 回目は覚えたものを使う


def test_status_old_cache_fetch_error_does_not_retry_every_time(monkeypatch, tmp_path):
    import time
    old = {"checked_at": time.time(), "ok": True, "latest": "1.6.0", "url": "u"}
    _status_env(monkeypatch, tmp_path, old)
    st, calls = _status([(500, {})])
    assert len(calls) == 1 and st["latest"] == "1.6.0"  # 前に分かった最新版は残る
    _, calls = _status([(500, {})])
    assert calls == []  # 次は RETRY_AFTER_ERROR まで待つ


def test_status_keeps_cache_when_answer_is_not_a_list(monkeypatch, tmp_path):
    import time
    c = {"checked_at": time.time() - 2 * updatecheck.INTERVAL, "ok": True, "latest": "1.6.0", "url": "u",
         "releases": [{"version": "1.6.0", "url": "u", "body": "b"}]}
    _status_env(monkeypatch, tmp_path, c)
    st, calls = _status([(200, {"message": "x"})])
    assert len(calls) == 1 and st["latest"] == "1.6.0"
    _, calls = _status([(200, [])])
    assert calls == []
