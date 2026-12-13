"""アプリ内アップデート（docs/self-update.md 6 章）

流れ: 押される → 生成・導入・ダウンロードが動いていないか確かめてロックを取る → 配布 zip をダウンロード →
SHA256 を照合 → .cache/update/new/ に展開して中身を確かめる → 新しい版の apply.ps1 を .cache/update/ に写す →
ready.json を書く → 終了コード 42 でサーバーを終える → start.bat が apply.ps1 で app/ を入れ替えて起動し直す

- 更新は PrismUI を動かしている PC の画面からだけ受け付ける（engines.local_problem と同じ確かめ方）
- start.bat から起動したとき（PRISMUI_LAUNCHER=1）だけ使える。PrismUI フォルダに .git があるときは使わない（git pull を案内）
- 照合の値（アセットの digest か .sha256）が取れないときは進めない
- 開発中の確かめ用: 環境変数 PRISMUI_UPDATE_ZIP に手元の zip を指定すると、GitHub の代わりにそれを使う
  （照合の値は隣の <zip>.sha256、版は zip の中の app/pyproject.toml）
"""
import asyncio
import hashlib
import json
import os
import re
import shutil
import time
import tomllib
import zipfile
from pathlib import Path, PurePosixPath

import httpx
from fastapi import HTTPException

from system import updatecheck
from core.i18n import tr
from paths import ROOT

EXIT_CODE = 42                       # start.bat に「更新を当てて起動し直す」を伝える終了コード（uvicorn の 3 と分ける）
WORK = ROOT / ".cache" / "update"
NEW = WORK / "new"
READY = WORK / "ready.json"
APPLY = WORK / "apply.ps1"
PREFIX = "PrismUI/"
TOP_FILES = ("start.bat", "README.md", "README.en.md", "LICENSE")   # 直下の配布ファイル（app/ と一緒に入れ替える）
TEST_ZIP_ENV = "PRISMUI_UPDATE_ZIP"

# 画面に出す進み具合。phase: idle / prepare（配布 zip の情報を問い合わせ中）/ download / verify / extract / restart / error
state: dict = {"phase": "idle", "done": 0, "total": 0, "version": "", "error": ""}
restart_requested = False
_task: asyncio.Task | None = None
_stop_server = None                  # server.py が渡す。呼ぶとサーバーが普段どおり終わる


def set_stopper(fn):
    global _stop_server
    _stop_server = fn


def updating() -> bool:
    return state["phase"] in ("prepare", "download", "verify", "extract", "restart")


def ensure_not_updating():
    """生成・エンジン導入・ダウンロードの受け付けで呼ぶ。更新中は断る"""
    if updating():
        raise HTTPException(409, tr("server.update.updating"))


def unavailable_reason() -> str | None:
    """アプリ内アップデートを出さない理由（文言のキー）。出せるなら None"""
    if os.environ.get("PRISMUI_LAUNCHER") != "1":
        return "server.update.noLauncher"
    if (ROOT / ".git").exists():
        return "server.update.gitInstall"
    return None


def clear_leftovers():
    """起動時に呼ぶ。サーバーが 42 で終われなかった・入れ替えを使わなかったなどで残った準備を消す。
    start.bat は起動の前に apply.ps1 を動かすので、起動した時点で残っているものはもう使わない"""
    shutil.rmtree(NEW, ignore_errors=True)
    shutil.rmtree(WORK / "dl", ignore_errors=True)
    READY.unlink(missing_ok=True)


# ---------- 更新の情報 ----------
def _zip_version(zip_path: Path) -> str:
    with zipfile.ZipFile(zip_path) as z:
        data = z.read(PREFIX + "app/pyproject.toml").decode("utf-8")
    return str(tomllib.loads(data)["project"]["version"])


async def _status(http: httpx.AsyncClient, force: bool = False) -> dict:
    """updatecheck の結果（配布 zip の URL・照合の値を含む）。PRISMUI_UPDATE_ZIP があればその zip で作る"""
    test_zip = os.environ.get(TEST_ZIP_ENV)
    if test_zip:
        p = Path(test_zip).resolve()
        try:
            latest = _zip_version(p)
        except Exception:
            latest = ""
        st = {"enabled": True, "current": updatecheck.CURRENT, "latest": latest,
              "newer": updatecheck.is_newer(latest), "url": updatecheck.RELEASES_URL,
              "zip_url": p.as_uri() if p.is_file() else "", "zip_size": p.stat().st_size if p.is_file() else 0,
              "zip_sha256": _read_sha256_file(Path(test_zip + ".sha256")), "sha256_url": ""}
    else:
        st = await updatecheck.status(http, force=force)
    return st


async def info(http: httpx.AsyncClient, force: bool = False, local_block: str | None = None) -> dict:
    """/api/update の中身。新しい版の確認の結果に、アプリ内で更新できるか（can_apply）と今の進み具合を足す。
    local_block: この PC の画面からでないときの文言のキー（engines.local_problem。押しても断られるので出さない）"""
    st = await _status(http, force=force)
    why = unavailable_reason() or local_block
    out = {k: v for k, v in st.items() if k not in ("zip_url", "zip_size", "zip_sha256", "sha256_url")}
    out["can_apply"] = bool(st.get("enabled") and st.get("newer") and st.get("zip_url") and not why)
    out["apply_block"] = tr(why) if why else ""
    out["progress"] = dict(state)
    return out


def _read_sha256_file(p: Path) -> str:
    try:
        return _parse_sha256(p.read_text(encoding="utf-8"))
    except OSError:
        return ""


def _parse_sha256(text: str) -> str:
    """「<64桁の16進> [ファイル名]」の形（sha256sum の出力）から値を取り出す"""
    m = re.match(r"\s*([0-9a-fA-F]{64})\b", text or "")
    return m.group(1).lower() if m else ""


# ---------- 展開と確かめ ----------
def extract_release(zip_path: Path, dest: Path, version: str):
    """配布 zip の PrismUI/app/ と直下の配布ファイルを dest に展開する（dest/app/・dest/start.bat など）

    zip の中のパスが dest の外を指すもの・おかしなものがあれば中止する。展開したら、
    app/server.py と app/pyproject.toml があり、版が version と同じかを確かめる
    """
    shutil.rmtree(dest, ignore_errors=True)
    dest.mkdir(parents=True)
    root = dest.resolve()
    with zipfile.ZipFile(zip_path) as z:
        for info in z.infolist():
            name = info.filename
            if "\\" in name or "\x00" in name or ":" in name:
                raise ValueError(tr("server.update.badZip"))
            p = PurePosixPath(name)
            if p.is_absolute() or ".." in p.parts or not name.startswith(PREFIX):
                raise ValueError(tr("server.update.badZip"))
            rel = PurePosixPath(*p.parts[1:]) if len(p.parts) > 1 else None
            if rel is None or not (rel.parts[0] == "app" or (len(rel.parts) == 1 and rel.name in TOP_FILES)):
                continue
            target = dest.joinpath(*rel.parts)
            if root not in target.resolve().parents:
                raise ValueError(tr("server.update.badZip"))
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with z.open(info) as src, target.open("wb") as out:
                shutil.copyfileobj(src, out)
    app = dest / "app"
    if not (app / "server.py").is_file() or not (app / "pyproject.toml").is_file():
        raise ValueError(tr("server.update.badZip"))
    got = tomllib.loads((app / "pyproject.toml").read_text(encoding="utf-8"))["project"]["version"]
    if str(got) != version:
        raise ValueError(tr("server.update.versionMismatch", got=got, want=version))
    if not (app / "scripts" / "apply.ps1").is_file():
        raise ValueError(tr("server.update.badZip"))


# ---------- 実行 ----------
def busy_reason(hub, downloader, engine_manager) -> str | None:
    """更新を始められない理由（文言のキー）"""
    if any(j.get("status") in ("queued", "waiting", "running") for j in hub.jobs.values()):
        return "server.update.busyQueue"
    if engine_manager.installing():
        return "server.update.busyInstall"
    if any(t.get("status") in ("pending", "downloading", "verifying") for t in downloader.tasks.values()):
        return "server.update.busyDownload"
    return None


async def start(http: httpx.AsyncClient, broadcast, hub, downloader, engine_manager) -> dict:
    """更新を始める。断るときは HTTPException。始めたら進み具合は WebSocket（type: update）で知らせる"""
    global _task
    if updating():
        raise HTTPException(409, tr("server.update.alreadyRunning"))
    why = unavailable_reason() or busy_reason(hub, downloader, engine_manager)
    if why:
        raise HTTPException(409, tr(why))
    # 問い合わせ（await）の前にロックを取る。待っているあいだの 2 回目の更新や、生成・導入・ダウンロードを断るため
    state.update(phase="prepare", done=0, total=0, version="", error="")
    try:
        st = await _status(http, force=True)
        if not (st.get("newer") and st.get("zip_url")):
            raise HTTPException(409, tr("server.update.notAvailable"))
        # ロックを取る前に入口を通っていたものが、待っているあいだに積まれていないか
        why = busy_reason(hub, downloader, engine_manager)
        if why:
            raise HTTPException(409, tr(why))
    except BaseException:
        state.update(phase="idle")
        raise
    state.update(phase="download", total=int(st.get("zip_size") or 0), version=st["latest"])
    _task = asyncio.create_task(_run(http, broadcast, st))
    return dict(state)


async def _emit(broadcast):
    try:
        await broadcast({"type": "update", "data": dict(state)})
    except Exception:
        pass


async def _run(http: httpx.AsyncClient, broadcast, st: dict):
    global restart_requested
    version = st["latest"]
    dl = WORK / "dl" / f"PrismUI-{version}.zip"
    try:
        await _emit(broadcast)
        want = st.get("zip_sha256") or ""
        if not want and st.get("sha256_url"):
            r = await http.get(st["sha256_url"], timeout=30, follow_redirects=True)
            r.raise_for_status()
            want = _parse_sha256(r.text)
        if not want:
            raise RuntimeError(tr("server.update.noDigest"))
        got = await _download(http, broadcast, st["zip_url"], dl)
        state.update(phase="verify")
        await _emit(broadcast)
        if got != want:
            raise RuntimeError(tr("server.update.digestMismatch"))
        state.update(phase="extract")
        await _emit(broadcast)
        await asyncio.to_thread(_prepare, dl, version)
        state.update(phase="restart")
        await _emit(broadcast)
        restart_requested = True
        await asyncio.sleep(0.5)   # 知らせが画面に届くのを少し待つ
        if _stop_server:
            _stop_server()
    except Exception as e:
        shutil.rmtree(NEW, ignore_errors=True)
        READY.unlink(missing_ok=True)
        state.update(phase="error", error=str(e) or e.__class__.__name__)
        await _emit(broadcast)
    finally:
        if state["phase"] != "restart":
            shutil.rmtree(WORK / "dl", ignore_errors=True)


async def _download(http: httpx.AsyncClient, broadcast, url: str, dest: Path) -> str:
    """ダウンロードして SHA256 を返す。file:// は開発中の確かめ用（PRISMUI_UPDATE_ZIP）"""
    dest.parent.mkdir(parents=True, exist_ok=True)
    h = hashlib.sha256()
    if url.startswith("file:"):
        src = Path(os.environ.get(TEST_ZIP_ENV, ""))
        data = await asyncio.to_thread(src.read_bytes)
        h.update(data)
        await asyncio.to_thread(dest.write_bytes, data)
        state.update(done=len(data), total=len(data))
        return h.hexdigest()
    last = 0.0
    async with http.stream("GET", url, timeout=httpx.Timeout(30, read=120), follow_redirects=True,
                           headers={"User-Agent": "PrismUI"}) as r:
        r.raise_for_status()
        total = int(r.headers.get("content-length") or 0)
        if total:
            state["total"] = total
        with dest.open("wb") as f:
            async for chunk in r.aiter_bytes(1024 * 256):
                f.write(chunk)
                h.update(chunk)
                state["done"] += len(chunk)
                if time.monotonic() - last > 0.3:
                    last = time.monotonic()
                    await _emit(broadcast)
    return h.hexdigest()


def _prepare(zip_path: Path, version: str):
    """展開・確かめ・apply.ps1 の写し・ready.json（すべてそろってから最後に印を書く）"""
    READY.unlink(missing_ok=True)
    extract_release(zip_path, NEW, version)
    shutil.copyfile(NEW / "app" / "scripts" / "apply.ps1", APPLY)
    READY.write_text(json.dumps({"from": updatecheck.CURRENT, "to": version, "at": time.strftime("%Y-%m-%d %H:%M:%S")},
                                ensure_ascii=False), encoding="utf-8")
