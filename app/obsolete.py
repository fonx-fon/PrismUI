"""版から消えたファイルの片付け（docs/self-update.md 5.2）

zip を上書き展開して更新すると、前の版にあって今の版にないファイルが残る。
リリースのときに作る app/obsolete-files.txt（過去の版で配ったファイルとその中身の SHA256）を見て、
残っていて中身も配ったときのままのものだけを .cache/obsolete/<今の版>/ に移す（消さない）。

- ログは server.py などと同じく英語で窓に出す（applog がファイルにも残す）
- server.py の先頭で、ほかの本体モジュールを import する前に呼ぶ。app/ の中の古い .py が読み込まれる前に片付けるため
- 本体のほかのモジュール（util など）は import しない。それ自体が整理で動くことがあるため。標準ライブラリと paths だけを使う
- 中身が違うもの（利用者が書き換えた・同じ名前で置いた）は触らない
"""
import hashlib
import shutil
import tomllib
from pathlib import Path, PurePosixPath

from paths import APP_DIR, ROOT

LIST_PATH = APP_DIR / "obsolete-files.txt"
STORE = ROOT / ".cache" / "obsolete"
KEEP = 3   # .cache/obsolete/ に残す回数


def _version() -> str:
    try:
        return tomllib.loads((APP_DIR / "pyproject.toml").read_text(encoding="utf-8"))["project"]["version"]
    except Exception:
        return "unknown"


def _read_list() -> dict[str, set[str]]:
    """パス（PrismUI フォルダからの相対・/ 区切り）→ 配ったときの中身の SHA256"""
    out: dict[str, set[str]] = {}
    for line in LIST_PATH.read_text(encoding="utf-8").splitlines():
        digest, _, rel = line.partition("\t")
        if digest and rel:
            out.setdefault(rel, set()).add(digest.lower())
    return out


def _target(rel: str) -> Path | None:
    """一覧のパスを PrismUI フォルダの中の実際のパスにする。外を指すもの・一覧自身は None"""
    p = PurePosixPath(rel)
    if p.is_absolute() or not p.parts or ".." in p.parts or ":" in p.parts[0]:
        return None
    path = ROOT.joinpath(*p.parts)
    if path.resolve() == LIST_PATH.resolve():
        return None
    return path


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _prune_store():
    """古い版の退避から消し、直近 KEEP 回分だけ残す"""
    try:
        dirs = sorted((d for d in STORE.iterdir() if d.is_dir()), key=lambda d: d.stat().st_mtime, reverse=True)
    except OSError:
        return
    for d in dirs[KEEP:]:
        shutil.rmtree(d, ignore_errors=True)


def _tidy_dirs(moved: list[Path]):
    """.py を移したフォルダの __pycache__ を消し、空になったフォルダを消す（PrismUI フォルダ自身は残す）"""
    for d in {p.parent for p in moved if p.suffix == ".py"}:
        shutil.rmtree(d / "__pycache__", ignore_errors=True)
    root = ROOT.resolve()
    for d in sorted({p.parent for p in moved}, key=lambda d: len(d.parts), reverse=True):
        while d.resolve() != root and d.is_dir():
            try:
                d.rmdir()   # 空のときだけ消える
            except OSError:
                break
            d = d.parent


def cleanup(log=print) -> dict:
    """片付ける。一覧がない（開発中・git で入れた）ときは何もしない。失敗しても起動は止めない"""
    result = {"moved": [], "kept": []}
    if not LIST_PATH.is_file():
        return result
    try:
        entries = _read_list()
    except Exception as e:
        log(f"[PrismUI] Could not read {LIST_PATH.name}: {e}")
        return result
    dest_root = STORE / _version()
    moved: list[Path] = []
    for rel, digests in sorted(entries.items()):
        path = _target(rel)
        if path is None or not path.is_file():
            continue
        try:
            if _sha256(path) not in digests:
                result["kept"].append(rel)
                continue
            dest = dest_root.joinpath(*PurePosixPath(rel).parts)
            dest.parent.mkdir(parents=True, exist_ok=True)
            if dest.exists():
                dest.unlink()
            shutil.move(str(path), str(dest))
            moved.append(path)
            result["moved"].append(rel)
        except OSError as e:
            log(f"[PrismUI] Could not move an old file {rel}: {e}")
    if moved:
        _tidy_dirs(moved)
        _prune_store()
        log(f"[PrismUI] Moved {len(moved)} files left from an older version to {dest_root}")
    if result["kept"]:
        log(f"[PrismUI] Kept files from an older version that were changed: {', '.join(result['kept'])}")
    return result
