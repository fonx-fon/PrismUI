"""アプリ内アップデート（selfupdate.py）の展開・確かめ・断る条件と、updatecheck の配布 zip の読み取り"""
import zipfile
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

import selfupdate
import updatecheck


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
