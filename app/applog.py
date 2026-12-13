"""ログをファイルに残す（logs/）。PrismUI 自身の出力と、エンジン・導入作業のログ

- 起動ごとに <種類>-<日時>.log を作り、種類ごとに直近の数回分だけ残す（エラーの出た回が次の起動で消えないように）
- PrismUI 自身は窓（start.bat）にも今までどおり出し、同じものをファイルにも書く
"""
import re
import sys
import threading
import time
from pathlib import Path

from paths import ROOT

LOG_DIR = ROOT / "logs"
KEEP = 5   # 種類ごとに残す数
_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")   # 色付けの制御文字（uv などが出す）


def _sorted(kind: str) -> list[Path]:
    """新しい順。同じ秒の 2 個目（-2.log）は 1 個目（.log）より新しい"""
    pat = re.compile(rf"{re.escape(kind)}-(\d{{8}}-\d{{6}})(?:-(\d+))?\.log$")

    def key(p: Path):
        m = pat.match(p.name)
        return (m.group(1), int(m.group(2) or 1)) if m else ("", 0)

    return sorted(LOG_DIR.glob(f"{kind}-*.log"), key=key, reverse=True)


def _prune(kind: str, keep: int):
    try:
        files = _sorted(kind)
    except OSError:
        return
    for old in files[keep:]:
        try:
            old.unlink()
        except OSError:
            pass


def new_log_path(kind: str, keep: int = KEEP) -> Path:
    """新しいログファイルの場所を決め、古いものを消す（今回の分を含めて keep 個残す）"""
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    _prune(kind, keep - 1)
    path = LOG_DIR / f"{kind}-{time.strftime('%Y%m%d-%H%M%S')}.log"
    n = 1
    while path.exists():   # 同じ秒に 2 回作ったとき
        n += 1
        path = LOG_DIR / f"{kind}-{time.strftime('%Y%m%d-%H%M%S')}-{n}.log"
    return path


def latest_log(kind: str) -> Path | None:
    try:
        files = _sorted(kind)
    except OSError:
        return None
    return files[0] if files else None


def tail(path: Path | None, lines: int = 80, max_bytes: int = 256 * 1024) -> str:
    """ファイルの末尾 lines 行（大きいファイルでも最後の max_bytes だけ読む）"""
    if not path:
        return ""
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - max_bytes))
            data = f.read()
    except OSError:
        return ""
    text = _ANSI.sub("", data.decode("utf-8", "replace").replace("\r\n", "\n"))
    # 進捗バー（\r で上書きする行）は最後の状態だけ残す
    out = [ln.rsplit("\r", 1)[-1] for ln in text.split("\n")]
    return "\n".join(out[-lines:])


class _Tee:
    """書いたものを元の出力（窓）とファイルの両方に出す"""

    def __init__(self, orig, f, lock):
        self._orig = orig
        self._f = f
        self._lock = lock   # 標準出力と標準エラーで同じファイルを使うので、同じロックで守る

    def write(self, s):
        try:
            with self._lock:
                self._f.write(s)
                self._f.flush()
        except Exception:
            pass
        if self._orig is not None:
            return self._orig.write(s)
        return len(s)

    def flush(self):
        try:
            with self._lock:
                self._f.flush()
        except Exception:
            pass
        if self._orig is not None:
            self._orig.flush()

    def __getattr__(self, name):
        return getattr(self._orig, name)


def tee_std(kind: str = "prismui") -> Path | None:
    """標準出力・標準エラーをファイルにも書くようにする。サーバーの起動時に 1 回だけ呼ぶ"""
    try:
        path = new_log_path(kind)
        f = open(path, "a", encoding="utf-8", errors="replace", buffering=1)
    except OSError:
        return None
    lock = threading.Lock()
    sys.stdout = _Tee(sys.stdout, f, lock)
    sys.stderr = _Tee(sys.stderr, f, lock)
    return path
