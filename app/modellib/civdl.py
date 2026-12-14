"""Civitai からのモデルダウンロード（キュー・分割並列ダウンロード・情報ファイル／プレビューの保存）

Difuport（Rust/Tauri）の download.rs / civitai.rs と同じ流れを Python で:
  - キューに積んだものを1件ずつ順番に落とす
  - サーバーが Range に対応していれば、いくつかに分けて並列に落とす（遅い回線・遠いCDNでも速い）
  - 一時ファイル（.part）に書いて、終わったら SHA256 を確かめてから本来の名前に変える
  - 横に StabilityMatrix 形式の .cm-info.json とプレビュー画像（.preview.*）を置く
    → 既存のモデル一覧・詳細画面（トリガーワード・サンプル画像）がそのまま使える
"""
import asyncio
import hashlib
import json
import re
import time
import uuid
from pathlib import Path

import httpx
from core.i18n import tr

CIVITAI_HOSTS = ("civitai.com", "www.civitai.com", "civitai.red", "www.civitai.red", "civitai.green", "www.civitai.green")
CHUNK = 16 * 1024 * 1024        # 1つの区切りの大きさ
PARALLEL = 4                    # 同時に落とす区切りの数
EMIT_EVERY = 0.4                # 画面に進捗を送る間隔（秒）


class DownloadError(Exception):
    pass


def normalize_host(host: str | None) -> str | None:
    """Civitai のホスト名を正規化（www. を外す。対応外なら None）"""
    h = (host or "").strip().lower()
    if h not in CIVITAI_HOSTS:
        return None
    return h.removeprefix("www.")


def parse_host(text: str) -> str | None:
    """入力された URL から Civitai のホスト名を取り出す（ID のみ・非対応なら None）"""
    s = (text or "").strip()
    if not s or re.fullmatch(r"\d+", s):
        return None
    m_host = re.match(r"(?:https?://)?([^/?#]+)", s)
    return normalize_host(m_host.group(1) if m_host else None)


def resolve_host(host: str | None, nsfw: bool = False) -> str:
    """ブラウザで開くときの Civitai ホストを決める（.red 指定や NSFW は civitai.red）"""
    h = normalize_host(host)
    if h == "civitai.red" or nsfw:
        return "civitai.red"
    if h == "civitai.green":
        return "civitai.green"
    return "civitai.com"


def parse_ref(text: str) -> tuple[int | None, int | None]:
    """URL・ID から (model_id, version_id)。
    https://civitai.com/models/123/name?modelVersionId=456 / civitai.red/models/123 / 123 / api/download/models/456 など"""
    s = (text or "").strip()
    if re.fullmatch(r"\d+", s):
        return int(s), None
    if not parse_host(s):
        return None, None
    mid = re.search(r"/models/(\d+)", s)
    vid = re.search(r"[?&]modelVersionId=(\d+)", s) or re.search(r"/api/download/models/(\d+)", s) \
        or re.search(r"/model-versions/(\d+)", s)
    if "/api/download/models/" in s:
        return None, int(vid.group(1)) if vid else None
    return (int(mid.group(1)) if mid else None), (int(vid.group(1)) if vid else None)


def safe_name(name: str) -> str:
    """ファイル名に使えない文字を除く（フォルダは作らせない）"""
    n = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", (name or "").strip()).strip(" .")
    return n[:200]


def safe_subdir(sub: str) -> str:
    """保存先フォルダからの相対パス（.. や絶対パスは不可）"""
    parts = [p for p in re.split(r"[\\/]+", (sub or "").strip()) if p and p != "."]
    if any(p == ".." or ":" in p for p in parts):
        raise DownloadError(tr("server.civdl.invalidSaveFolderName"))
    return "/".join(safe_name(p) for p in parts)


def cm_info(model: dict, version: dict, file: dict, host: str | None = None) -> dict:
    """StabilityMatrix の .cm-info.json と同じ形（modelinfo.py が読める）"""
    info = {
        "ModelId": model.get("id"),
        "ModelName": model.get("name"),
        "ModelDescription": model.get("description") or "",
        "Nsfw": bool(model.get("nsfw")),
        "Tags": model.get("tags") or [],
        "ModelType": (model.get("type") or "").upper(),
        "VersionId": version.get("id"),
        "VersionName": version.get("name"),
        "VersionDescription": version.get("description") or "",
        "BaseModel": version.get("baseModel"),
        "FileMetadata": file.get("metadata") or {},
        "Hashes": file.get("hashes") or {},
        "TrainedWords": version.get("trainedWords") or [],
        "Stats": model.get("stats") or {},
        "Source": 0,
        "_fetched_by": "PrismUI",
    }
    if h := normalize_host(host):
        info["_host"] = h
    return info


class Downloader:
    def __init__(self, broadcast, api_key, state_path: Path, on_done=None, after_done=None):
        self.broadcast = broadcast          # async (msg) -> None
        self.api_key = api_key              # () -> str | None
        self.state_path = state_path
        self.on_done = on_done              # (task) -> None（スレッドで呼ぶ）
        self.after_done = after_done        # async (task) -> None（on_done のあと、イベントループで呼ぶ）
        self.tasks: dict[str, dict] = {}
        self._cancel: dict[str, asyncio.Event] = {}
        self._wake = asyncio.Event()
        self._runner: asyncio.Task | None = None
        self._load()

    # ---------- 状態 ----------
    def _load(self):
        try:
            for t in json.loads(self.state_path.read_text(encoding="utf-8")).get("tasks", []):
                if t.get("status") in ("downloading", "verifying"):
                    t["status"], t["error"] = "failed", tr("server.civdl.interruptedHubRestart")
                self.tasks[t["id"]] = t
        except Exception:
            pass

    def _persist(self):
        try:
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            keep = sorted(self.tasks.values(), key=lambda t: t["created"])[-200:]
            rows = [{k: v for k, v in t.items() if k not in ("_emitted", "_started")} for t in keep]
            self.state_path.write_text(json.dumps({"tasks": rows}, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass

    @staticmethod
    def _public(t: dict) -> dict:
        return {k: v for k, v in t.items() if not k.startswith("_")}

    def list(self) -> list[dict]:
        return [self._public(t) for t in sorted(self.tasks.values(), key=lambda t: t["created"], reverse=True)]

    async def _emit(self, t: dict, force=False):
        now = time.monotonic()
        if not force and now - t.get("_emitted", 0) < EMIT_EVERY:
            return
        t["_emitted"] = now
        await self.broadcast({"type": "dl", "data": self._public(t)})

    def _headers(self):
        k = self.api_key()
        return {"Authorization": f"Bearer {k}"} if k else {}

    # ---------- 操作 ----------
    def start(self):
        self._runner = asyncio.create_task(self._loop())
        if any(t["status"] == "pending" for t in self.tasks.values()):
            self._wake.set()

    async def stop(self):
        for ev in self._cancel.values():
            ev.set()
        if self._runner:
            self._runner.cancel()

    async def add(self, *, url: str, dest: Path, model: dict, version: dict, file: dict, preview_url: str | None,
                  profile: str, kind: str, host: str | None = None, replace: dict | None = None) -> dict:
        tid = uuid.uuid4().hex[:12]
        nsfw = bool(model.get("nsfw"))
        resolved_host = resolve_host(host, nsfw)
        t = {
            "id": tid, "status": "pending", "error": None, "warning": None, "created": time.time(),
            "name": dest.name, "dest": str(dest), "profile": profile, "kind": kind,
            "model_id": model.get("id"), "version_id": version.get("id"),
            "model_name": model.get("name"), "version_name": version.get("name"),
            "base_model": version.get("baseModel"), "type": model.get("type"),
            "nsfw": nsfw, "host": resolved_host,
            "total": int((file.get("sizeKB") or 0) * 1024), "done": 0, "speed": 0,
            "preview": preview_url,
            "_url": url, "_sha256": ((file.get("hashes") or {}).get("SHA256") or "").lower(),
            "_info": cm_info(model, version, file, host=resolved_host),
        }
        if replace:
            t["_replace"] = dict(replace)
            t["replace_target"] = {
                "entry_id": replace.get("entry_id"),
                "old_rel": replace.get("old_rel"),
                "kind": replace.get("kind"),
                "delete_old": bool(replace.get("delete_old", True)),
                "update_refs": bool(replace.get("update_refs", True)),
            }
        self.tasks[tid] = t
        self._persist()
        await self._emit(t, True)
        self._wake.set()
        return self._public(t)

    async def cancel(self, tid: str) -> bool:
        t = self.tasks.get(tid)
        if not t:
            return False
        if t["status"] == "pending":
            t["status"] = "cancelled"
            self._persist()
            await self._emit(t, True)
        elif tid in self._cancel:
            self._cancel[tid].set()
        else:  # 終わったものは一覧から消す
            del self.tasks[tid]
            self._persist()
            await self.broadcast({"type": "dl_removed", "data": {"id": tid}})
        return True

    async def retry(self, tid: str) -> bool:
        t = self.tasks.get(tid)
        if not t or t["status"] not in ("failed", "cancelled") or not t.get("_url"):
            return False
        t.update(status="pending", error=None, warning=None, done=0, speed=0, created=time.time())
        self._persist()
        await self._emit(t, True)
        self._wake.set()
        return True

    async def clear_finished(self):
        for tid in [k for k, t in self.tasks.items() if t["status"] in ("completed", "failed", "cancelled")]:
            del self.tasks[tid]
        self._persist()
        await self.broadcast({"type": "dl_list", "data": self.list()})

    # ---------- キューの実行 ----------
    async def _loop(self):
        while True:
            await self._wake.wait()
            self._wake.clear()
            while True:
                nxt = min((t for t in self.tasks.values() if t["status"] == "pending"), key=lambda t: t["created"], default=None)
                if not nxt:
                    break
                await self._run(nxt)

    async def _run(self, t: dict):
        cancel = self._cancel[t["id"]] = asyncio.Event()
        t.update(status="downloading", error=None, done=0, speed=0, _started=time.monotonic())
        await self._emit(t, True)
        dest = Path(t["dest"])
        part = dest.with_name(dest.name + ".part")
        try:
            if not t.get("_url"):
                raise DownloadError(tr("server.civdl.noDownloadURLOpenModel"))
            dest.parent.mkdir(parents=True, exist_ok=True)
            await self._download(t, part, cancel)
            if cancel.is_set():
                raise asyncio.CancelledError
            size = part.stat().st_size
            if t["total"] and size != t["total"]:
                raise DownloadError(tr("server.civdl.downloadCutOffBytesTry", size=size, total=t['total']))
            t["status"] = "verifying"
            await self._emit(t, True)
            got = await asyncio.to_thread(_sha256, part)
            t["_info"].setdefault("Hashes", {})["SHA256"] = got.upper()  # 実物のハッシュを記録
            if t["_sha256"] and got != t["_sha256"]:
                # 大きさは合っている → Civitai 側の記録が古い（作者がファイルを差し替えた）ことが多いので残す
                t["warning"] = tr("server.civdl.sha256DiffersOneRecordedCivitai")
            part.replace(dest)
            await self._write_sidecars(t, dest)
            t.update(status="completed", done=t["total"] or t["done"])
        except asyncio.CancelledError:
            t["status"] = "cancelled"
        except DownloadError as e:
            t.update(status="failed", error=str(e))
        except httpx.HTTPError as e:
            t.update(status="failed", error=tr("server.civdl.connectionError", name=e.__class__.__name__, e=e))
        except OSError as e:
            t.update(status="failed", error=tr("server.civdl.cannotSave", e=e))
        finally:
            self._cancel.pop(t["id"], None)
            if t["status"] != "completed":
                try:
                    part.unlink(missing_ok=True)
                except OSError:
                    pass
            t["speed"] = 0
            if t["status"] == "completed" and self.on_done:
                try:
                    await asyncio.to_thread(self.on_done, t)
                except Exception:
                    pass
            if t["status"] == "completed" and self.after_done:
                try:
                    await self.after_done(t)
                except Exception:
                    pass
            self._persist()
            await self._emit(t, True)

    async def _resolve(self, client: httpx.AsyncClient, url: str):
        """リダイレクト先（CDN の署名付きURL）・大きさ・Range 対応を調べる"""
        async with client.stream("GET", url, headers={**self._headers(), "Range": "bytes=0-0"}) as r:
            if r.status_code in (401, 403):
                raise DownloadError(tr("server.civdl.cannotDownloadModelRequiresLogin")
                                    if not self.api_key() else tr("server.civdl.cannotDownloadAPIKeyInvalid"))
            if r.status_code == 404:
                raise DownloadError(tr("server.civdl.fileNotFound404"))
            if r.status_code == 429:
                raise DownloadError(tr("server.civdl.hitCivitaiRateLimitWait"))
            if r.status_code >= 400:
                raise DownloadError(tr("server.civdl.cannotDownload", status_code=r.status_code))
            ctype = r.headers.get("content-type", "")
            if "text/html" in ctype:
                raise DownloadError(tr("server.civdl.gotWebPageInsteadFile"))
            final = str(r.url)
            total = 0
            if r.status_code == 206 and (cr := r.headers.get("content-range", "")) and "/" in cr:
                total = int(cr.rsplit("/", 1)[1]) if cr.rsplit("/", 1)[1].isdigit() else 0
            elif r.status_code == 200:
                total = int(r.headers.get("content-length") or 0)
            return final, total, r.status_code == 206

    async def _download(self, t: dict, part: Path, cancel: asyncio.Event):
        timeout = httpx.Timeout(30, read=60)
        async with httpx.AsyncClient(follow_redirects=True, timeout=timeout) as client:
            final, total, ranged = await self._resolve(client, t["_url"])
            if total:
                t["total"] = total
            # CDN の署名付きURLには civitai の Authorization を送らない（ホストが変わったら外す）
            same = httpx.URL(final).host in CIVITAI_HOSTS
            hdr = self._headers() if same else {}
            if ranged and total > CHUNK:
                await self._parallel(client, final, hdr, total, t, part, cancel)
            else:
                await self._single(client, final, hdr, t, part, cancel)

    async def _tick(self, t: dict, n: int):
        t["done"] += n
        el = time.monotonic() - t["_started"]
        if el > 0.5:
            t["speed"] = int(t["done"] / el)
        await self._emit(t)

    async def _single(self, client, url, hdr, t, part: Path, cancel):
        async with client.stream("GET", url, headers=hdr) as r:
            r.raise_for_status()
            with open(part, "wb") as f:
                async for b in r.aiter_bytes(1 << 20):
                    if cancel.is_set():
                        raise asyncio.CancelledError
                    f.write(b)
                    await self._tick(t, len(b))

    async def _parallel(self, client, url, hdr, total, t, part: Path, cancel):
        with open(part, "wb") as f:
            f.truncate(total)
        ranges = [(s, min(s + CHUNK, total) - 1) for s in range(0, total, CHUNK)]
        queue: asyncio.Queue = asyncio.Queue()
        for rg in ranges:
            queue.put_nowait(rg)

        async def worker():
            with open(part, "r+b") as f:
                while not queue.empty():
                    start, end = queue.get_nowait()
                    pos, tries = start, 0
                    while pos <= end:
                        if cancel.is_set():
                            raise asyncio.CancelledError
                        try:
                            async with client.stream("GET", url, headers={**hdr, "Range": f"bytes={pos}-{end}"}) as r:
                                if r.status_code != 206:
                                    raise DownloadError(tr("server.civdl.splitDownloadFailed", status_code=r.status_code))
                                f.seek(pos)
                                async for b in r.aiter_bytes(1 << 20):
                                    if cancel.is_set():
                                        raise asyncio.CancelledError
                                    f.write(b)
                                    pos += len(b)
                                    await self._tick(t, len(b))
                        except (httpx.TransportError, httpx.RemoteProtocolError):
                            tries += 1           # 途中で切れたら続きから（3回まで）
                            if tries > 3:
                                raise
                            await asyncio.sleep(1.5 * tries)

        workers = [asyncio.create_task(worker()) for _ in range(min(PARALLEL, len(ranges)))]
        try:
            await asyncio.gather(*workers)
        finally:
            for w in workers:
                w.cancel()
            await asyncio.gather(*workers, return_exceptions=True)

    async def _write_sidecars(self, t: dict, dest: Path):
        stem = dest.with_suffix("")
        if t.get("_replace"):
            # 同名上書き置き換え時に旧形式サイドカーの古い値が混入しないよう整理する
            for old_sc in (".civitai.info", ".metadata.json"):
                try:
                    Path(str(stem) + old_sc).unlink(missing_ok=True)
                except OSError:
                    pass
        info_p = Path(str(stem) + ".cm-info.json")
        info_p.write_text(json.dumps(t["_info"], ensure_ascii=False, indent=2), encoding="utf-8")
        url = t.get("preview")
        if not url:
            return
        try:
            async with httpx.AsyncClient(follow_redirects=True, timeout=30) as c:
                r = await c.get(url)
                r.raise_for_status()
            ct = r.headers.get("content-type", "")
            ext = ".png" if "png" in ct else ".webp" if "webp" in ct else ".jpeg"
            dst_pv = Path(str(stem) + ".preview" + ext)
            # 同名上書き時に旧プレビュー（.preview.* および優先される .png 等）が残らないよう片付けてから保存する
            for old_ext in (".png", ".jpg", ".jpeg", ".webp", ".gif"):
                for suf in (".preview" + old_ext, old_ext):
                    old_p = Path(str(stem) + suf)
                    if old_p != dst_pv:
                        try:
                            old_p.unlink(missing_ok=True)
                        except OSError:
                            pass
            dst_pv.write_bytes(r.content)
        except Exception:
            pass  # プレビューが取れなくてもモデルは使える


def _sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        while b := f.read(8 << 20):
            h.update(b)
    return h.hexdigest()
