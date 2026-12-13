"""版から消えたファイルの片付け（obsolete.py）と、ワークフロー雛形の置き場の合わせ方"""
import hashlib
import os
import time
from pathlib import Path

import pytest

import obsolete
from backends.base import BackendError
from backends.comfy import ComfyBackend


def _sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


@pytest.fixture
def root(tmp_path, monkeypatch):
    """PrismUI フォルダの代わり。app/ と一覧を置き、obsolete の場所をここに向ける"""
    app = tmp_path / "app"
    app.mkdir()
    (app / "pyproject.toml").write_text('[project]\nversion = "9.9.9"\n', encoding="utf-8")
    monkeypatch.setattr(obsolete, "ROOT", tmp_path)
    monkeypatch.setattr(obsolete, "APP_DIR", app)
    monkeypatch.setattr(obsolete, "LIST_PATH", app / "obsolete-files.txt")
    monkeypatch.setattr(obsolete, "STORE", tmp_path / ".cache" / "obsolete")
    return tmp_path


def _write(root: Path, rel: str, data: bytes) -> Path:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)
    return p


def _list(root: Path, entries: list[tuple[str, bytes]]):
    lines = "".join(f"{_sha(data)}\t{rel}\n" for rel, data in entries)
    (root / "app" / "obsolete-files.txt").write_text(lines, encoding="utf-8")


def test_no_list_does_nothing(root):
    old = _write(root, "server.py", b"old")
    assert obsolete.cleanup(log=lambda m: None) == {"moved": [], "kept": []}
    assert old.exists()


def test_moves_only_files_with_shipped_content(root):
    _write(root, "server.py", b"old server")
    _write(root, "workflows/txt2img.json", b"edited by user")
    _write(root, "workflows/mine.json", b"user workflow")
    _list(root, [("server.py", b"old server"), ("workflows/txt2img.json", b"shipped"),
                 ("workflows/txt2img.json", b"shipped in another version"), ("gone.py", b"x")])
    r = obsolete.cleanup(log=lambda m: None)
    assert r["moved"] == ["server.py"]
    assert r["kept"] == ["workflows/txt2img.json"]
    assert not (root / "server.py").exists()
    assert (root / ".cache/obsolete/9.9.9/server.py").read_bytes() == b"old server"
    assert (root / "workflows/txt2img.json").exists()
    assert (root / "workflows/mine.json").exists()


def test_moves_inside_app_and_tidies_dirs(root):
    _write(root, "app/old_mod.py", b"m")
    _write(root, "app/pkg/a.py", b"a")
    _write(root, "app/pkg/__pycache__/a.cpython-312.pyc", b"c")
    _write(root, "__pycache__/server.cpython-312.pyc", b"c")
    _write(root, "server.py", b"s")
    _list(root, [("app/old_mod.py", b"m"), ("app/pkg/a.py", b"a"), ("server.py", b"s")])
    r = obsolete.cleanup(log=lambda m: None)
    assert sorted(r["moved"]) == ["app/old_mod.py", "app/pkg/a.py", "server.py"]
    assert not (root / "app/pkg").exists()           # __pycache__ を消して空になったので消える
    assert not (root / "__pycache__").exists()       # 直下の __pycache__ も消える
    assert (root / "app").is_dir()                   # 本体のフォルダは残る
    assert root.is_dir()


def test_ignores_outside_paths_and_list_itself(root, tmp_path_factory):
    outside = tmp_path_factory.mktemp("outside") / "secret.txt"
    outside.write_bytes(b"s")
    lst = root / "app" / "obsolete-files.txt"
    rel_outside = Path("..", outside.parent.name, outside.name).as_posix()
    lst.write_text(f"{_sha(b's')}\t{rel_outside}\n{_sha(b'x')}\tapp/obsolete-files.txt\n", encoding="utf-8")
    r = obsolete.cleanup(log=lambda m: None)
    assert r == {"moved": [], "kept": []}
    assert outside.exists() and lst.exists()


def test_keeps_only_recent_stores(root):
    store = root / ".cache" / "obsolete"
    now = time.time()
    for i in range(5):   # 0.0.0 が一番古い。時刻ははっきりずらす（Windows のフォルダの時刻は粗いため）
        d = store / f"0.0.{i}"
        d.mkdir(parents=True)
        os.utime(d, (now - 1000 + i * 100, now - 1000 + i * 100))
    _write(root, "server.py", b"s")
    _list(root, [("server.py", b"s")])
    obsolete.cleanup(log=lambda m: None)
    assert sorted(d.name for d in store.iterdir()) == ["0.0.3", "0.0.4", "9.9.9"]


def test_prune_keeps_current_even_if_old(root):
    """今の版の退避が前からあって、奥にだけ移したとき（フォルダの時刻が古いまま）でも消さない"""
    store = root / ".cache" / "obsolete"
    (store / "9.9.9" / "routes").mkdir(parents=True)
    old = time.time() - 5000
    os.utime(store / "9.9.9", (old, old))
    for i in range(4):
        (store / f"1.0.{i}").mkdir(parents=True)
    _write(root, "routes/x.py", b"x")
    _list(root, [("routes/x.py", b"x")])
    obsolete.cleanup(log=lambda m: None)
    assert (store / "9.9.9" / "routes" / "x.py").exists()
    assert len(list(store.iterdir())) == obsolete.KEEP


@pytest.mark.parametrize("rel", ["..\\outside_secret.txt", "\\outside_secret.txt", "C:/outside_secret.txt",
                                 "../outside_secret.txt", "/outside_secret.txt"])
def test_rejects_paths_leaving_root(root, rel):
    out = root.parent / "outside_secret.txt"
    out.write_bytes(b"s")
    try:
        (root / "app" / "obsolete-files.txt").write_text(f"{_sha(b's')}\t{rel}\n", encoding="utf-8")
        assert obsolete.cleanup(log=lambda m: None)["moved"] == []
        assert out.exists()
    finally:
        out.unlink(missing_ok=True)


def test_bad_names_do_not_stop_startup(root):
    _write(root, "server.py", b"s")
    lines = f"abc\tbad\x00name.py\nabc\tbad*name?.py\n{_sha(b's')}\tserver.py\n"
    (root / "app" / "obsolete-files.txt").write_text(lines, encoding="utf-8")
    assert obsolete.cleanup(log=lambda m: None)["moved"] == ["server.py"]


def test_workflow_user_dir_wins(tmp_path):
    user, bundled = tmp_path / "user", tmp_path / "bundled"
    user.mkdir()
    bundled.mkdir()
    (bundled / "txt2img.json").write_text('{"from": "bundled"}', encoding="utf-8")
    (bundled / "anima.json").write_text('{"from": "bundled"}', encoding="utf-8")
    (user / "txt2img.json").write_text('{"from": "user"}', encoding="utf-8")
    b = ComfyBackend(None, lambda: "", None, (user, bundled))
    assert b._load_workflow("txt2img") == {"from": "user"}
    assert b._load_workflow("anima") == {"from": "bundled"}
    with pytest.raises(BackendError):
        b._load_workflow("nothing")
