"""アプリ内アップデート（selfupdate.py）の展開・確かめ・断る条件と、updatecheck の配布 zip の読み取り"""
import zipfile
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from system import selfupdate
from system import updatecheck


def _zip(path, entries: dict[str, bytes]):
    with zipfile.ZipFile(path, "w") as z:
        for name, data in entries.items():
            z.writestr(name, data)
    return path


def _release(version="2.0.0", extra=None):
    e = {
        "PrismUI/start.bat": b"@echo off\r\n",
        "PrismUI/README.md": b"readme",
        "PrismUI/LICENSE": b"license",
        "PrismUI/app/server.py": b"print('new')\n",
        "PrismUI/app/pyproject.toml": f'[project]\nname = "prismui"\nversion = "{version}"\n'.encode(),
        "PrismUI/app/scripts/apply.ps1": b"# apply\n",
        "PrismUI/app/routes/x.py": b"x",
        "PrismUI/docs/ignored.md": b"not distributed in app",
    }
    e.update(extra or {})
    return e


def test_extract_release_places_app_and_top_files(tmp_path):
    z = _zip(tmp_path / "r.zip", _release())
    dest = tmp_path / "new"
    selfupdate.extract_release(z, dest, "2.0.0")
    assert (dest / "app" / "server.py").read_bytes() == b"print('new')\n"
    assert (dest / "app" / "routes" / "x.py").exists()
    assert (dest / "start.bat").exists() and (dest / "LICENSE").exists()
    assert not (dest / "docs").exists()   # app/ と直下の配布ファイルだけ


def test_extract_release_clears_previous_attempt(tmp_path):
    dest = tmp_path / "new"
    (dest / "app").mkdir(parents=True)
    (dest / "app" / "stale.py").write_text("old")
    selfupdate.extract_release(_zip(tmp_path / "r.zip", _release()), dest, "2.0.0")
    assert not (dest / "app" / "stale.py").exists()


@pytest.mark.parametrize("bad", ["PrismUI/../evil.txt", "PrismUI/app/../../evil.txt", "/abs.txt",
                                 "PrismUI\\..\\evil.txt", "C:/evil.txt", "Other/app/server.py"])
def test_extract_release_rejects_paths_outside(tmp_path, bad):
    z = _zip(tmp_path / "r.zip", _release(extra={bad: b"evil"}))
    with pytest.raises(ValueError):
        selfupdate.extract_release(z, tmp_path / "new", "2.0.0")
    assert not (tmp_path / "evil.txt").exists()


def test_extract_release_checks_version(tmp_path):
    z = _zip(tmp_path / "r.zip", _release(version="1.9.0"))
    with pytest.raises(ValueError):
        selfupdate.extract_release(z, tmp_path / "new", "2.0.0")


@pytest.mark.parametrize("missing", ["PrismUI/app/server.py", "PrismUI/app/scripts/apply.ps1"])
def test_extract_release_needs_core_files(tmp_path, missing):
    e = _release()
    del e[missing]
    with pytest.raises(ValueError):
        selfupdate.extract_release(_zip(tmp_path / "r.zip", e), tmp_path / "new", "2.0.0")


def test_parse_sha256():
    h = "AB" * 32
    assert selfupdate._parse_sha256(f"{h}  PrismUI-2.0.0.zip\n") == h.lower()
    assert selfupdate._parse_sha256("not a hash") == ""
    assert selfupdate._parse_sha256("") == ""


def test_zip_asset_reads_digest_and_sha_file():
    assets = [
        {"name": "PrismUI-2.0.0.zip", "browser_download_url": "https://x/z.zip", "size": 10, "digest": "sha256:ABCD"},
        {"name": "PrismUI-2.0.0.zip.sha256", "browser_download_url": "https://x/z.zip.sha256"},
        {"name": "PrismUI-1.0.0.zip", "browser_download_url": "https://x/old.zip"},
    ]
    a = updatecheck._zip_asset(assets, "2.0.0")
    assert a == {"zip_url": "https://x/z.zip", "zip_size": 10, "zip_sha256": "abcd",
                 "sha256_url": "https://x/z.zip.sha256"}
    assert updatecheck._zip_asset([], "2.0.0")["zip_url"] == ""


def _busy_env(jobs=(), dls=(), installing=False):
    hub = SimpleNamespace(jobs={i: {"status": s} for i, s in enumerate(jobs)})
    dl = SimpleNamespace(tasks={i: {"status": s} for i, s in enumerate(dls)})
    em = SimpleNamespace(installing=lambda: installing)
    return hub, dl, em


def test_busy_reason():
    assert selfupdate.busy_reason(*_busy_env(jobs=["done", "error"], dls=["done", "failed"])) is None
    assert selfupdate.busy_reason(*_busy_env(jobs=["running"])) == "server.update.busyQueue"
    assert selfupdate.busy_reason(*_busy_env(jobs=["queued"])) == "server.update.busyQueue"
    assert selfupdate.busy_reason(*_busy_env(installing=True)) == "server.update.busyInstall"
    assert selfupdate.busy_reason(*_busy_env(dls=["downloading"])) == "server.update.busyDownload"


def test_unavailable_reason(tmp_path, monkeypatch):
    monkeypatch.setattr(selfupdate, "ROOT", tmp_path)
    monkeypatch.delenv("PRISMUI_LAUNCHER", raising=False)
    assert selfupdate.unavailable_reason() == "server.update.noLauncher"
    monkeypatch.setenv("PRISMUI_LAUNCHER", "1")
    assert selfupdate.unavailable_reason() is None
    (tmp_path / ".git").mkdir()
    assert selfupdate.unavailable_reason() == "server.update.gitInstall"


def test_lock_refuses_while_updating(monkeypatch):
    monkeypatch.setitem(selfupdate.state, "phase", "download")
    with pytest.raises(HTTPException) as e:
        selfupdate.ensure_not_updating()
    assert e.value.status_code == 409
    monkeypatch.setitem(selfupdate.state, "phase", "error")
    selfupdate.ensure_not_updating()


def _start_env(monkeypatch, status, during=None):
    """start() を GitHub に問い合わせずに動かす。during は問い合わせのあいだに呼ぶ（そのあいだのロックを見る）"""
    import asyncio
    monkeypatch.setenv("PRISMUI_LAUNCHER", "1")
    monkeypatch.setattr(selfupdate, "ROOT", __import__("pathlib").Path(__file__).parent / "_no_git_here")
    monkeypatch.setitem(selfupdate.state, "phase", "idle")
    seen = {}

    async def fake_status(http, force=False):
        seen["phase_during"] = selfupdate.state["phase"]
        if during:
            during()
        await asyncio.sleep(0)
        return status

    async def fake_run(http, broadcast, st):
        seen["run"] = st["latest"]

    monkeypatch.setattr(selfupdate, "_status", fake_status)
    monkeypatch.setattr(selfupdate, "_run", fake_run)
    return seen


def _run_start(env):
    import asyncio

    async def go():
        r = await selfupdate.start(None, None, *env)
        await asyncio.sleep(0)
        return r
    return asyncio.run(go())


GOOD = {"newer": True, "zip_url": "https://x/z.zip", "zip_size": 5, "latest": "2.0.0"}


def test_start_locks_before_asking(monkeypatch):
    seen = _start_env(monkeypatch, GOOD)
    r = _run_start(_busy_env())
    assert seen["phase_during"] == "prepare"          # 問い合わせのあいだもロックしている
    assert r["phase"] == "download" and r["version"] == "2.0.0" and r["total"] == 5
    assert seen["run"] == "2.0.0"


def test_start_rechecks_busy_after_asking(monkeypatch):
    hub, dl, em = _busy_env()
    seen = _start_env(monkeypatch, GOOD, during=lambda: hub.jobs.update({9: {"status": "queued"}}))
    with pytest.raises(HTTPException) as e:
        _run_start((hub, dl, em))
    assert e.value.status_code == 409
    assert selfupdate.state["phase"] == "idle"         # 断ったらロックを外す
    assert "run" not in seen


def test_start_unlocks_when_nothing_to_apply(monkeypatch):
    _start_env(monkeypatch, {"newer": False, "zip_url": ""})
    with pytest.raises(HTTPException):
        _run_start(_busy_env())
    assert selfupdate.state["phase"] == "idle"


def test_second_start_refused_while_preparing(monkeypatch):
    errors = []

    def second():
        import asyncio
        try:
            asyncio.get_running_loop()   # 同じループの中で 2 回目が来たときと同じ判定
            selfupdate.ensure_not_updating()
        except HTTPException as e:
            errors.append(e.status_code)
    _start_env(monkeypatch, GOOD, during=second)
    _run_start(_busy_env())
    assert errors == [409]


def test_clear_leftovers(tmp_path, monkeypatch):
    work = tmp_path / ".cache" / "update"
    for name in ("new/app", "dl", "backup-1.0.0-20260101-000000/app"):
        (work / name).mkdir(parents=True)
    (work / "ready.json").write_text("{}")
    (work / "last-backup.txt").write_text("x")
    monkeypatch.setattr(selfupdate, "WORK", work)
    monkeypatch.setattr(selfupdate, "NEW", work / "new")
    monkeypatch.setattr(selfupdate, "READY", work / "ready.json")
    selfupdate.clear_leftovers()
    assert sorted(p.name for p in work.iterdir()) == ["backup-1.0.0-20260101-000000", "last-backup.txt"]
