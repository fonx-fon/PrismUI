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
    assert asyncio.run(run(200, {"message": "x"}))["latest"] == ""
