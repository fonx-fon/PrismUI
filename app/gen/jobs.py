"""生成キューと保存（バックエンド共通層）。

各バックエンド（ComfyUI / Forge Neo）の差異は backends/ 配下のアダプタが吸収し、
Hub は共通のジョブ状態管理・画像保存（A1111 parameters 埋め込み）・画面への WebSocket 配信だけを担う。

画面に送るメッセージ（{"type", "data"} 形式 + プレビューは純粋な画像バイナリ）:
  hub_queue  {"jobs": [...]}               待ちと実行中の一覧（変わるたび）
  progress   {"prompt_id", "value", "max"} ステップ進捗
  hub_saved  {"id", "url", "params"}       1枚保存した
  hub_done   {"id", "status", "error", "elapsed"}  1件終わった（status: done / error / interrupted / lost。elapsed は実行秒数）
"""
import asyncio
import io
import json
import re
import shutil
import struct
import time
import uuid
import zlib
from pathlib import Path

from backends.base import BackendError, StepInterrupted
from backends.mapping import A1111_SAMPLER, A1111_SCHED
from gen import pipeline as pipe_mod
from gen import savename
from gen import spectrum as spectrum_mod
from core.i18n import tr

ACTIVE = ("queued", "waiting", "running")
PNG_SIG = b"\x89PNG\r\n\x1a\n"
MIN_SELF_VRAM = 512 * 1024 * 1024  # CUDAコンテキスト分（~300MB）を除き、512MB未満ならモデル未ロードとみなす


def model_sig(profile_id: str | None, params: dict, profile: dict | None = None) -> tuple[str, str, str, str]:
    """バックエンドにロードされるモデル構成の識別キー（プロファイル + ckpt + vae + text_encoder）"""
    prof = profile or {}
    return (
        str(profile_id or ""),
        str(params.get("checkpoint") or "").strip().lower(),
        str(params.get("vae") or prof.get("vae") or "").strip().lower(),
        str(params.get("text_encoder") or prof.get("text_encoder") or "").strip().lower(),
    )


def _num(v):
    """JavaScript と同じ数の書き方（6.0 → 6）"""
    if isinstance(v, float) and v.is_integer():
        return int(v)
    return v


def _elapsed(j: dict | None) -> float | None:
    """実行を始めてからの秒数（キューや VRAM 待ちは含めない）。まだ始まっていなければ None"""
    st = (j or {}).get("started")
    if not st:
        return None
    return round(max(0.0, (j.get("ended") or time.time()) - st), 1)


def _ord_suffix(idx: int) -> str:
    if idx <= 0:
        return ""
    return {1: " 2nd", 2: " 3rd"}.get(idx, f" {idx + 1}th")


def info_text(p: dict, *, with_gen_time: bool = False) -> str:
    model = re.sub(r"\.(safetensors|ckpt|pt)$", "", (p.get("checkpoint") or "").replace("\\", "/").split("/")[-1], flags=re.I)
    kv = [
        ("Steps", p.get("steps")),
        ("Sampler", A1111_SAMPLER.get(p.get("sampler_name"), p.get("sampler_name"))),
        ("Schedule type", A1111_SCHED.get(p.get("scheduler"), p.get("scheduler"))),
        ("CFG scale", p.get("cfg")),
        ("Seed", p.get("seed")),
        ("Size", f"{_num(p.get('width'))}x{_num(p.get('height'))}"),
        ("Model", model),
    ]
    if p.get("denoise") is not None:
        kv.append(("Denoising strength", _num(round(float(p["denoise"]), 4))))
    if p.get("mode") == "inpaint":
        if p.get("mask_blur") is not None:
            kv.append(("Mask blur", int(p["mask_blur"])))
        if p.get("inpaint_only_masked"):
            kv.append(("Inpaint area", "Only masked"))
            if p.get("inpaint_padding") is not None:
                kv.append(("Masked area padding", int(p["inpaint_padding"])))
    if (p.get("clip_skip") or 1) > 1:
        kv.append(("Clip skip", int(p["clip_skip"])))
    if (p.get("batch_size") or 1) > 1:
        kv.append(("Batch size", p["batch_size"]))
    # Hires.fix / アップスケール（A1111 互換キー）
    hr = p.get("hires")
    if isinstance(hr, dict) and hr.get("upscaler"):
        if hr.get("scale"):
            kv.append(("Hires upscale", _num(round(float(hr["scale"]), 3))))
        if hr.get("steps"):
            kv.append(("Hires steps", int(hr["steps"])))
        kv.append(("Hires upscaler", hr["upscaler"]))
        if hr.get("refine") and hr.get("denoise") is not None:
            if p.get("denoise") is None:
                kv.append(("Denoising strength", _num(round(float(hr["denoise"]), 4))))
            else:
                kv.append(("Hires denoising strength", _num(round(float(hr["denoise"]), 4))))
        if hr.get("cfg") is not None:
            kv.append(("Hires CFG Scale", _num(round(float(hr["cfg"]), 4))))
        if hr.get("sampler_name"):
            kv.append(("Hires sampler", A1111_SAMPLER.get(hr["sampler_name"], hr["sampler_name"])))
        if hr.get("scheduler"):
            kv.append(("Hires schedule type", A1111_SCHED.get(hr["scheduler"], hr["scheduler"])))
    # Spectrum（Forge の Spectrum Integrated と同じキー）
    kv.extend(spectrum_mod.infotext_pairs(p.get("spectrum")))
    # After Detailer（A1111 互換キー）
    ad_list = p.get("adetailer")
    if isinstance(ad_list, list):
        for idx, u in enumerate(ad_list):
            if not isinstance(u, dict) or not u.get("model"):
                continue
            slot_idx = max(0, int(u["unit"]) - 1) if u.get("unit") else idx
            suf = _ord_suffix(slot_idx)
            kv.append((f"ADetailer model{suf}", u["model"]))
            if u.get("detected") is not None:
                det_n = int(u["detected"])
                if det_n == 0:
                    kv.append((f"ADetailer status{suf}", "未検出"))
                else:
                    kv.append((f"ADetailer detected{suf}", det_n))
            if u.get("prompt"):
                kv.append((f"ADetailer prompt{suf}", json.dumps(u["prompt"], ensure_ascii=False)))
            if u.get("negative_prompt"):
                kv.append((f"ADetailer negative prompt{suf}", json.dumps(u["negative_prompt"], ensure_ascii=False)))
            if u.get("confidence") is not None:
                kv.append((f"ADetailer confidence{suf}", _num(round(float(u["confidence"]), 4))))
            if u.get("mask_dilation") is not None:
                kv.append((f"ADetailer dilate erode{suf}", int(u["mask_dilation"])))
            if u.get("mask_blur") is not None:
                kv.append((f"ADetailer mask blur{suf}", int(u["mask_blur"])))
            if u.get("denoise") is not None:
                kv.append((f"ADetailer denoising strength{suf}", _num(round(float(u["denoise"]), 4))))
            kv.append((f"ADetailer inpaint only masked{suf}", "True"))
            if u.get("padding") is not None:
                kv.append((f"ADetailer inpaint padding{suf}", int(u["padding"])))
            if u.get("resolution"):
                kv.append((f"ADetailer inpaint width{suf}", int(u["resolution"])))
                kv.append((f"ADetailer inpaint height{suf}", int(u["resolution"])))
            if u.get("use_sam"):
                kv.append((f"ADetailer SAM model{suf}", u.get("sam_model") or "sam2.1_t.pt"))
                if u.get("sam_mask_threshold") is not None:
                    kv.append((f"ADetailer SAM threshold{suf}", _num(round(float(u["sam_mask_threshold"]), 2))))
    # Dynamic Prompts と同じく、元の書き方を Template として残す
    if p.get("template"):
        kv.append(("Template", json.dumps(p["template"], ensure_ascii=False)))
    if p.get("negative_template"):
        kv.append(("Negative Template", json.dumps(p["negative_template"], ensure_ascii=False)))
    if p.get("xy_plot"):
        kv.append(("XYZ Plot", p["xy_plot"]))
    # 生成時間は A1111 の標準にない項目なので、設定でオンのときだけ書く
    if with_gen_time and p.get("gen_time") is not None:
        kv.append(("Generation time", f"{float(p['gen_time']):.1f}s"))
    lines = [(p.get("positive") or "").strip()]
    if (p.get("negative") or "").strip():
        lines.append("Negative prompt: " + p["negative"].strip())
    lines.append(", ".join(f"{k}: {_num(v)}" for k, v in kv if v not in (None, "")))
    return "\n".join(lines)


def _ensure_png(raw: bytes) -> bytes:
    if raw[:8] == PNG_SIG:
        return raw
    from PIL import Image

    buf = io.BytesIO()
    with Image.open(io.BytesIO(raw)) as im:
        im.save(buf, format="PNG")
    return buf.getvalue()


def png_with_text(png: bytes, key: str, text: str) -> bytes:
    """PNGのIEND直前に文字情報チャンクを書き込む（同じキーの既存チャンクがあれば差し替え、画像は再圧縮しない）"""
    png = _ensure_png(png)
    key_b = key.encode("latin-1")
    try:
        ctype, data = b"tEXt", key_b + b"\0" + text.encode("latin-1")
    except UnicodeEncodeError:  # 日本語などを含むときは iTXt（UTF-8）
        ctype, data = b"iTXt", key_b + b"\0\0\0\0\0" + text.encode("utf-8")
    new_chunk = struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", zlib.crc32(ctype + data) & 0xFFFFFFFF)

    out = [PNG_SIG]
    pos = 8
    inserted = False
    n = len(png)
    while pos + 8 <= n:
        length = struct.unpack(">I", png[pos : pos + 4])[0]
        chunk_type = png[pos + 4 : pos + 8]
        end = pos + 12 + length
        if end > n:
            break
        chunk = png[pos:end]
        pos = end
        if chunk_type in (b"tEXt", b"iTXt", b"zTXt"):
            cdata = chunk[8:-4]
            if cdata.partition(b"\0")[0] == key_b:
                continue  # 既存チャンクを除去して二重書き込みを防ぐ
        if chunk_type == b"IEND":
            out.append(new_chunk)
            inserted = True
        out.append(chunk)
    if not inserted:
        out.append(new_chunk)
    return b"".join(out)


class Hub:
    def __init__(self, output_root, state_path: Path, temp_root=None):
        self.output_root = output_root
        self.temp_root = temp_root or (lambda: Path(output_root()) / "_temp")
        self.state_path = state_path
        self.backends: dict = {}
        self.jobs: dict[str, dict] = {}
        self.clients: set = set()
        self.save_lock = asyncio.Lock()
        self.on_saved = None  # 保存したときに呼ぶ（ギャラリーの索引を読み直させる）
        # 保存するフォルダ名・ファイル名の書き方（設定から。services で差し替える）
        self.save_patterns = lambda: (savename.DEFAULT_DIR, savename.DEFAULT_NAME)
        self.profile_label = lambda pid: pid or ""
        # 生成時間を PNG の parameters に書くか（設定から。services で差し替える）
        self.gen_time_in_png = lambda: False
        # VRAM自動管理用フック（server.py から差し込む）
        self.vram_cfg_fn = None       # () -> {"enabled": bool, "ollama": bool, "margin_gb": float}
        self.free_ollama_fn = None    # async () -> list[str]
        # パイプライン実行用フック（services.py から差し込む）
        self.input_store = None
        self.adetailer_dirs_fn = None
        self.sam_dirs_fn = None
        self.estimate_bytes_fn = None
        self.engine_state_fn = None   # (backend_id) -> エンジンの状態（engines.py。起動が終わるまで待たせる）
        self.prompt_store_fn = None
        self._pipeline_cancels: dict[str, asyncio.Event] = {}
        # バックエンドごとの直近ロード済みモデル構成
        self.loaded_models: dict[str, dict] = {}
        # 共通キュー（VRAM自動管理ON時に1件ずつ直列投入する）
        self._dispatch_queue: list[dict] = []
        self._dispatch_wake = asyncio.Event()
        self._dispatch_task: asyncio.Task | None = None
        self._waiting_id: str | None = None
        self._wait_cancel_event = asyncio.Event()
        self._cancelled_pending: set[str] = set()
        self._active_dispatched_id: str | None = None
        self._active_done_event = asyncio.Event()
        self._any_done_event = asyncio.Event()
        self._seq = int(time.time() * 1000)
        self._load()

    def register_backend(self, backend):
        self.backends[backend.id] = backend

    # ---------- ロード済みモデル記憶 ----------
    def record_loaded_model(self, backend_id: str, sig: tuple | list | None, size_bytes: int = 0, checkpoint: str = ""):
        if not backend_id or not sig:
            return
        self.loaded_models[backend_id] = {
            "sig": tuple(sig),
            "size_bytes": int(size_bytes or 0),
            "checkpoint": checkpoint or "",
        }

    def clear_loaded_model(self, backend_id: str):
        self.loaded_models.pop(backend_id, None)

    def _vram_cfg(self) -> dict:
        if self.vram_cfg_fn:
            try:
                return self.vram_cfg_fn() or {}
            except Exception:
                pass
        return {"enabled": False, "ollama": True, "margin_gb": 2.0}

    # ---------- 状態の保存（ハブを再起動しても ComfyUI の完了分を拾って保存できるように） ----------
    def _load(self):
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
            self.jobs = {}
            for j in data.get("jobs", []):
                if j.get("status") not in ACTIVE:
                    continue
                if j.get("managed"):
                    continue
                bid = j.get("backend") or "comfy"
                # Forge Neo はサーバー側に永続キューを持たないため、再起動前の未完了ジョブは引き継がない
                if bid != "comfy":
                    continue
                j["backend"] = bid
                self.jobs[j["id"]] = j
        except Exception:
            self.jobs = {}

    def _persist(self):
        try:
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            persisted = [j for j in self.jobs.values() if not j.get("managed")]
            self.state_path.write_text(
                json.dumps({"jobs": persisted}, ensure_ascii=False),
                encoding="utf-8",
            )
        except Exception:
            pass

    # ---------- ジョブ参照 ----------
    def get_job(self, job_id: str) -> dict | None:
        return self.jobs.get(job_id)

    def get_jobs(self, backend_id: str | None = None) -> list[dict]:
        if backend_id is None:
            return list(self.jobs.values())
        return [j for j in self.jobs.values() if j.get("backend") == backend_id and not j.get("managed")]

    # ---------- 画面への配信 ----------
    @staticmethod
    def _input_thumb(meta: dict | None) -> str | None:
        if not meta:
            return None
        src = str(meta.get("source_url") or "")
        if src.startswith("/api/out/"):
            return "/api/othumb/" + src[len("/api/out/"):]
        if src.startswith("/api/temp/"):
            return "/api/tthumb/" + src[len("/api/temp/"):]
        if src.startswith("/api/inputs/"):
            return src if src.endswith("/thumb") else src.rstrip("/") + "/thumb"
        img_id = meta.get("image_id")
        return f"/api/inputs/{img_id}/thumb" if img_id else None

    def summary(self):
        out = []
        for j in sorted(self.jobs.values(), key=lambda x: (x.get("created", 0), x.get("number", 0))):
            p = j["params"]
            meta = j.get("meta") or {}
            out.append({
                "id": j["id"],
                "backend": j.get("backend", "comfy"),
                "profile": j.get("profile"),
                "mode": j.get("mode") or p.get("mode") or "txt2img",
                "status": j["status"],
                "wait_msg": j.get("wait_msg") or "",
                "stage_msg": j.get("stage_msg") or "",
                "positive": p.get("positive", ""),
                "width": p.get("width"),
                "height": p.get("height"),
                "seed": p.get("seed"),
                "batch_size": p.get("batch_size"),
                "save_mode": meta.get("save_mode") or "save",
                "input_thumb": self._input_thumb(meta),
                "elapsed": _elapsed(j),
                "params": p,
            })
        return {"jobs": out}

    def active_input_ids(self) -> set[str]:
        ids: set[str] = set()
        for item in self._dispatch_queue:
            i2i = (item.get("pipe_spec") or {}).get("i2i") or {}
            for k in ("image_id", "mask_id"):
                if i2i.get(k):
                    ids.add(i2i[k])
        for j in self.jobs.values():
            for k in ("image_id", "mask_id"):
                v = (j.get("meta") or {}).get(k)
                if v:
                    ids.add(v)
        return ids

    async def broadcast(self, msg):
        dead = []
        for ws in list(self.clients):
            try:
                if isinstance(msg, bytes):
                    await ws.send_bytes(msg)
                else:
                    await ws.send_text(msg if isinstance(msg, str) else json.dumps(msg, ensure_ascii=False))
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.clients.discard(ws)

    async def send_queue(self):
        await self.broadcast({"type": "hub_queue", "data": self.summary()})

    async def notify(self, message: str):
        if message:
            await self.broadcast({"type": "hub_notice", "data": {"message": message}})

    # ---------- 登録・共通キュー・取り消し ----------
    def add(
        self,
        job_id: str,
        backend_id: str,
        profile_id: str | None,
        number: int,
        params: dict,
        meta: dict | None = None,
        *,
        created: float | None = None,
    ):
        self.jobs[job_id] = {
            "id": job_id,
            "backend": backend_id,
            "profile": profile_id,
            "number": number,
            "params": params,
            "meta": meta or {},
            "status": "queued",
            "wait_msg": "",
            "managed": False,
            "created": created if created is not None else time.time(),
            "misses": 0,
        }
        self._persist()

    def enqueue_managed(
        self,
        backend_id: str,
        profile_id: str | None,
        submit_params: dict,
        profile: dict,
        saved_params: dict,
        *,
        sig: tuple,
        model_bytes: int,
        save_mode: str = "save",
        available_models=None,
        available_loras=None,
        available_modules=None,
        wait_engines: list[str] | None = None,
    ) -> str:
        """共通キューに未投入ジョブを積む（VRAM自動管理ON時）"""
        temp_id = "hub-" + uuid.uuid4().hex[:12]
        self._seq += 1
        created = time.time()
        mode = "temp" if save_mode == "temp" else "save"
        self.jobs[temp_id] = {
            "id": temp_id,
            "backend": backend_id,
            "profile": profile_id,
            "number": self._seq,
            "params": saved_params,
            "meta": {"model_sig": list(sig), "model_bytes": int(model_bytes or 0), "save_mode": mode},
            "status": "queued",
            "wait_msg": tr("server.jobs.queued"),
            "managed": True,
            "created": created,
            "misses": 0,
        }
        self._dispatch_queue.append({
            "temp_id": temp_id,
            "backend_id": backend_id,
            "profile_id": profile_id,
            "submit_params": dict(submit_params),
            "profile": dict(profile),
            "saved_params": dict(saved_params),
            "model_sig": tuple(sig),
            "model_bytes": int(model_bytes or 0),
            "save_mode": mode,
            "available_models": available_models,
            "available_loras": available_loras,
            "available_modules": available_modules,
            "wait_engines": list(wait_engines or []),
            "created": created,
            "number": self._seq,
        })
        self._dispatch_wake.set()
        return temp_id

    def enqueue_pipeline(
        self,
        backend_id: str,
        profile_id: str | None,
        pipe_spec: dict,
        profile: dict,
        saved_params: dict,
        *,
        sig: tuple,
        model_bytes: int,
        save_mode: str = "save",
        available_models=None,
        available_loras=None,
        available_modules=None,
        wait_engines: list[str] | None = None,
    ) -> str:
        """I2I / Inpaint / After Detailer 用のパイプラインジョブをキューに積む"""
        job_id = "pipe-" + uuid.uuid4().hex[:12]
        self._seq += 1
        created = time.time()
        smode = "temp" if save_mode == "temp" else "save"
        i2i = pipe_spec.get("i2i") or {}
        meta = {
            "model_sig": list(sig),
            "model_bytes": int(model_bytes or 0),
            "save_mode": smode,
            "image_id": i2i.get("image_id"),
            "source_url": i2i.get("source_url") or "",
            "mask_id": i2i.get("mask_id"),
        }
        self.jobs[job_id] = {
            "id": job_id,
            "backend": backend_id,
            "profile": profile_id,
            "mode": pipe_spec.get("mode") or "txt2img",
            "number": self._seq,
            "params": saved_params,
            "meta": meta,
            "status": "queued",
            "wait_msg": tr("server.jobs.queued"),
            "stage_msg": "",
            "managed": True,
            "pipeline": True,
            "created": created,
            "misses": 0,
        }
        self._dispatch_queue.append({
            "temp_id": job_id,
            "pipeline": True,
            "backend_id": backend_id,
            "profile_id": profile_id,
            "pipe_spec": pipe_spec,
            "profile": dict(profile),
            "saved_params": dict(saved_params),
            "model_sig": tuple(sig),
            "model_bytes": int(model_bytes or 0),
            "save_mode": smode,
            "available_models": available_models,
            "available_loras": available_loras,
            "available_modules": available_modules,
            "wait_engines": list(wait_engines or []),
            "created": created,
            "number": self._seq,
        })
        self._dispatch_wake.set()
        return job_id

    async def cancel(self, job_id: str) -> bool:
        j = self.jobs.get(job_id)
        if not j:
            return False
        # 1. まだ共通キューで順番待ち中
        for i, item in enumerate(self._dispatch_queue):
            if item["temp_id"] == job_id:
                self._dispatch_queue.pop(i)
                self.jobs.pop(job_id, None)
                await self.send_queue()
                return True
        # 2. パイプライン実行中 → 中断イベントをセット
        ev = self._pipeline_cancels.get(job_id)
        if ev is not None:
            ev.set()
            return True
        # 3. 今まさに VRAM チェック／待機・解放中
        if self._waiting_id == job_id or j.get("managed"):
            self._cancelled_pending.add(job_id)
            self._wait_cancel_event.set()
            self.jobs.pop(job_id, None)
            await self.send_queue()
            return True
        # 4. すでにバックエンドへ投入済み
        backend = self.backends.get(j.get("backend", "comfy"))
        if not backend:
            self.jobs.pop(job_id, None)
            self._persist()
            await self.send_queue()
            return True
        removed_now = await backend.cancel(j)
        if removed_now:
            self.jobs.pop(job_id, None)
            self._persist()
            if self._active_dispatched_id == job_id:
                self._active_dispatched_id = None
                self._active_done_event.set()
            self._any_done_event.set()
            await self.send_queue()
        return True

    async def cancel_all(self):
        # 共通キューの未投入ジョブを全削除
        for item in self._dispatch_queue:
            self.jobs.pop(item["temp_id"], None)
        self._dispatch_queue.clear()
        for ev in list(self._pipeline_cancels.values()):
            ev.set()
        if self._waiting_id:
            self._cancelled_pending.add(self._waiting_id)
            self._wait_cancel_event.set()
            if self._waiting_id not in self._pipeline_cancels:
                self.jobs.pop(self._waiting_id, None)

        by_backend: dict[str, list[dict]] = {}
        for j in list(self.jobs.values()):
            if j["id"] in self._pipeline_cancels:
                continue
            if j.get("managed"):
                self.jobs.pop(j["id"], None)
                continue
            by_backend.setdefault(j.get("backend", "comfy"), []).append(j)
        for bid, jlist in by_backend.items():
            backend = self.backends.get(bid)
            if not backend:
                for j in jlist:
                    self.jobs.pop(j["id"], None)
                continue
            removed_ids = await backend.cancel_all(jlist)
            for jid in removed_ids:
                self.jobs.pop(jid, None)
                if self._active_dispatched_id == jid:
                    self._active_dispatched_id = None
                    self._active_done_event.set()
        self._any_done_event.set()
        self._persist()
        await self.send_queue()

    # ---------- 共通キュー ディスパッチャ & VRAM自動管理 ----------
    def _is_cancelled(self, temp_id: str) -> bool:
        return temp_id in self._cancelled_pending or temp_id not in self.jobs

    async def _set_wait(self, temp_id: str, msg: str):
        j = self.jobs.get(temp_id)
        if not j:
            return
        if j.get("status") != "waiting" or j.get("wait_msg") != msg:
            j["status"] = "waiting"
            j["wait_msg"] = msg
            await self.send_queue()

    async def _sleep_cancelable(self, temp_id: str, seconds: float) -> bool:
        """指定秒数待つ。キャンセルされたら True を返す"""
        if self._is_cancelled(temp_id):
            return True
        self._wait_cancel_event.clear()
        try:
            await asyncio.wait_for(self._wait_cancel_event.wait(), timeout=seconds)
        except asyncio.TimeoutError:
            pass
        return self._is_cancelled(temp_id)

    def _has_other_submitted_jobs(self, exclude_id: str) -> bool:
        return any(
            jid != exclude_id and not j.get("managed")
            for jid, j in self.jobs.items()
        )

    async def _wait_for_submitted_clear(self, temp_id: str) -> bool:
        """すでに他バックエンド等で投入済みのジョブがあれば完了まで待つ。キャンセル時は False"""
        while self._has_other_submitted_jobs(temp_id):
            await self._set_wait(temp_id, tr("server.jobs.waitingPreviousGenerationFinish"))
            if self._is_cancelled(temp_id):
                return False
            self._any_done_event.clear()
            self._wait_cancel_event.clear()
            t_done = asyncio.create_task(self._any_done_event.wait())
            t_can = asyncio.create_task(self._wait_cancel_event.wait())
            try:
                done, pending = await asyncio.wait(
                    {t_done, t_can}, timeout=2.0, return_when=asyncio.FIRST_COMPLETED
                )
                for p in pending:
                    p.cancel()
            finally:
                for t in (t_done, t_can):
                    if not t.done():
                        t.cancel()
            if self._is_cancelled(temp_id):
                return False
        return True

    async def _get_vram_free(self, target, st_target: dict, others: list) -> int | None:
        v = st_target.get("vram_free")
        if v is not None:
            return int(v)
        for o in others:
            st_o = await o.status()
            if st_o.get("vram_free") is not None:
                return int(st_o["vram_free"])
        return None

    async def _prepare_vram(self, temp_id: str, item: dict, vram_cfg: dict) -> bool:
        """依頼直前の VRAM チェック・待機・必要に応じた自動解放。キャンセル時は False"""
        target = self.backends.get(item["backend_id"])
        if not target:
            return True
        others = [b for bid, b in self.backends.items() if bid != target.id]

        # 1. 保険：対象バックエンド自身が外部UI等で稼働中なら終わるまで待つ
        while await target.is_busy():
            await self._set_wait(temp_id, tr("server.jobs.waitingExternalFinishGenerating", label=target.label))
            if await self._sleep_cancelable(temp_id, 2.0):
                return False

        # 2. 同じバックエンド × 同じモデル判定
        st_self = await target.status()
        if not st_self.get("ok"):
            return True  # 未接続エラーは submit 側に任せる
        used_self = st_self.get("vram_used_self")
        loaded = self.loaded_models.get(target.id)
        if (
            loaded
            and used_self is not None
            and used_self < MIN_SELF_VRAM
            and loaded.get("size_bytes", 0) >= 512 * 1024 * 1024
        ):
            # 確保VRAMが極端に少ない＝外部で手動解放・再起動されたとみなす
            self.clear_loaded_model(target.id)
            loaded = None

        if loaded and loaded.get("sig") == item["model_sig"]:
            # 同じUIかつ同じモデルがすでに載っている → 解放せず即実行
            return True

        # 3. 必要VRAM（モデル合計 + 余裕マージン）と空きVRAMを比較
        margin_gb = max(0.0, float(vram_cfg.get("margin_gb", 2.0)))
        needed = int(item.get("model_bytes") or 0) + int(margin_gb * (1024 ** 3))
        if needed <= 0:
            return True

        vram_free = await self._get_vram_free(target, st_self, others)
        if vram_free is None:
            return True  # VRAM情報が取れない環境は無理に解放しない

        # 同一バックエンド内でのモデル切替は既存確保分が入れ替わる見込み
        effective_free = vram_free + int(used_self or 0)
        if effective_free >= needed:
            return True

        # 4. 空き不足 → 他方バックエンドを自動解放（実際にVRAMを掴んでいる場合のみ）
        for other in others:
            if self._is_cancelled(temp_id):
                return False
            st_other = await other.status()
            if not st_other.get("ok"):
                continue
            other_used = st_other.get("vram_used_self")
            if other_used is not None and other_used < MIN_SELF_VRAM:
                continue

            # 保険：他方が外部UI等で生成中なら絶対に邪魔せず終了を待つ
            while await other.is_busy():
                await self._set_wait(temp_id, tr("server.jobs.waitingFinish", label=other.label))
                if await self._sleep_cancelable(temp_id, 2.0):
                    return False

            await self._set_wait(temp_id, tr("server.jobs.freeingMakeRoomVram", label=other.label))
            try:
                await other.free_memory()
            except Exception:
                continue
            await self.notify(tr("server.jobs.freedSMemoryMakeRoom", label=other.label))

            # 解放が VRAM 空き容量に反映されるまで少し確認（最大3秒）
            for _ in range(6):
                if await self._sleep_cancelable(temp_id, 0.5):
                    return False
                st_now = await target.status()
                free_now = await self._get_vram_free(target, st_now, others)
                if free_now is not None:
                    vram_free = free_now
                    if st_now.get("vram_used_self") is not None:
                        used_self = st_now["vram_used_self"]
                    effective_free = vram_free + int(used_self or 0)
                    if effective_free >= needed:
                        return True

        # 5. まだ空き不足 かつ Ollama 自動解放が ON のとき
        if effective_free < needed and vram_cfg.get("ollama", True) and self.free_ollama_fn:
            if self._is_cancelled(temp_id):
                return False
            await self._set_wait(temp_id, tr("server.jobs.unloadingOllamaFreeVram"))
            try:
                unloaded = await self.free_ollama_fn()
            except Exception:
                unloaded = []
            if unloaded:
                await self.notify(tr("server.jobs.unloadedOllamaFreeVram", models=', '.join(unloaded)))
                if await self._sleep_cancelable(temp_id, 0.8):
                    return False

        return not self._is_cancelled(temp_id)

    async def _wait_engines(self, temp_id: str, item: dict) -> bool:
        """起動が終わる前に積んだ生成は、エンジンが使えるようになるまで待つ（docs/engine-install.md 14 章）。
        起動に失敗した・止められたら、この生成はエラーにする（自動で起動し直さない）。キャンセル・エラーなら False"""
        for bid in item.get("wait_engines") or []:
            b = self.backends.get(bid)
            label = b.label if b else bid
            while True:
                st = self.engine_state_fn(bid) if self.engine_state_fn else "ready"
                if st == "ready":
                    break
                if st != "starting":
                    await self.on_job_done(temp_id, "error", tr("server.jobs.engineNotStarted", label=label))
                    return False
                await self._set_wait(temp_id, tr("server.jobs.engineStarting", label=label))
                if await self._sleep_cancelable(temp_id, 1.0):
                    return False
        return True

    async def _dispatch_one(self, item: dict):
        temp_id = item["temp_id"]
        if self._is_cancelled(temp_id):
            self._cancelled_pending.discard(temp_id)
            return
        self._waiting_id = temp_id
        real_id: str | None = None
        try:
            # すでに他で実行中・投入済みのジョブが終わるのを待つ
            if not await self._wait_for_submitted_clear(temp_id):
                return
            if not await self._wait_engines(temp_id, item):
                return

            vram_cfg = self._vram_cfg()
            if vram_cfg.get("enabled"):
                ok = await self._prepare_vram(temp_id, item, vram_cfg)
                if not ok:
                    return

            backend = self.backends.get(item["backend_id"])
            if not backend:
                await self.on_job_done(temp_id, "error", tr("server.common.unknownBackend", name=item['backend_id']))
                return

            if item.get("pipeline"):
                await self._run_pipeline_job(temp_id, backend, item)
                return

            await self._set_wait(temp_id, tr("server.jobs.sendingTo", label=backend.label))
            if self._is_cancelled(temp_id):
                return

            def _register(job_id, number, saved_p, meta):
                nonlocal real_id
                real_id = job_id
                merged_meta = dict(meta or {})
                merged_meta["model_sig"] = list(item["model_sig"])
                merged_meta["model_bytes"] = item["model_bytes"]
                merged_meta["save_mode"] = item.get("save_mode", "save")
                # 仮IDを本IDに差し替え（created と順番を維持）
                self.jobs.pop(temp_id, None)
                saved = dict(item["saved_params"])
                if saved_p.get("seed") is not None:
                    saved["seed"] = saved_p["seed"]
                self.add(
                    job_id,
                    backend.id,
                    item["profile_id"],
                    item["number"],
                    saved,
                    merged_meta,
                    created=item["created"],
                )
                self._active_dispatched_id = job_id
                self._active_done_event.clear()

            try:
                await backend.submit(
                    item["submit_params"],
                    item["profile"],
                    _register,
                    available_models=item.get("available_models"),
                    available_loras=item.get("available_loras"),
                    available_modules=item.get("available_modules"),
                )
            except BackendError as e:
                await self.on_job_done(temp_id, "error", str(e))
                return
            except Exception as e:
                await self.on_job_done(temp_id, "error", tr("server.jobs.submitError", e=e))
                return

            self._waiting_id = None
            await self.send_queue()

            # 投入したジョブが完了・失敗・中断するまで待機
            if real_id and real_id in self.jobs:
                await self._active_done_event.wait()
        finally:
            self._waiting_id = None
            self._cancelled_pending.discard(temp_id)
            if real_id and self._active_dispatched_id == real_id:
                self._active_dispatched_id = None

    async def _run_pipeline_job(self, job_id: str, backend, item: dict):
        j = self.jobs.get(job_id)
        if not j:
            return
        cancel_event = asyncio.Event()
        self._pipeline_cancels[job_id] = cancel_event
        self._waiting_id = None
        j["status"] = "running"
        j["wait_msg"] = ""
        j.setdefault("started", time.time())
        await self.send_queue()

        async def _set_stage(msg: str):
            cur = self.jobs.get(job_id)
            if cur:
                cur["stage_msg"] = msg
                await self.send_queue()

        async def _on_prog(v: int, mx: int):
            cur = self.jobs.get(job_id)
            st = (cur.get("stage_msg") if cur else "") or ""
            await self.on_progress(job_id, v, mx, stage=st)

        async def _on_prev(raw: bytes):
            await self.on_preview(backend.id, raw)

        async def _save(raw: bytes, params: dict, *, save_mode_override: str | None = None, extra: dict | None = None):
            return await self.save_image(
                job_id,
                raw,
                params,
                save_mode_override=save_mode_override,
                extra=extra,
            )

        try:
            ad_dirs = self.adetailer_dirs_fn() if self.adetailer_dirs_fn else []
            s_dirs = self.sam_dirs_fn() if self.sam_dirs_fn else []
            spec = item["pipe_spec"]
            if spec.get("xy_plan"):
                j["xy"] = True
                async def _emit(ev_type: str, data: dict):
                    await self.broadcast({"type": ev_type, "data": data})

                async def _prep_backend(bid: str, sig: tuple, m_bytes: int) -> bool:
                    vram_cfg = self._vram_cfg()
                    if not vram_cfg.get("enabled"):
                        return not cancel_event.is_set()
                    if cancel_event.is_set():
                        return False
                    sub_item = {
                        "backend_id": bid,
                        "model_sig": sig,
                        "model_bytes": int(m_bytes or 0),
                    }
                    ok = await self._prepare_vram(job_id, sub_item, vram_cfg)
                    if ok:
                        cur = self.jobs.get(job_id)
                        if cur:
                            cur["status"] = "running"
                            cur["wait_msg"] = ""
                            await self.send_queue()
                    return ok and not cancel_event.is_set()

                def _est_bytes(pid, p, prof):
                    if self.estimate_bytes_fn:
                        return self.estimate_bytes_fn(pid, p, prof)
                    return 0

                res = await pipe_mod.execute_xyplot(
                    job_id=job_id,
                    backends=self.backends,
                    default_backend_id=backend.id,
                    profile_id=item.get("profile_id"),
                    profile=item["profile"],
                    spec=spec,
                    input_store=self.input_store,
                    adetailer_dirs=ad_dirs,
                    sam_dirs=s_dirs,
                    backend_resources=spec.get("backend_resources") or {
                        backend.id: {
                            "models": item.get("available_models"),
                            "loras": item.get("available_loras"),
                            "modules": item.get("available_modules"),
                        }
                    },
                    prepare_backend=_prep_backend,
                    record_loaded=self.record_loaded_model,
                    estimate_bytes_fn=_est_bytes,
                    model_sig_fn=model_sig,
                    prompt_store_fn=self.prompt_store_fn,
                    set_stage=_set_stage,
                    on_progress=_on_prog,
                    on_preview=_on_prev,
                    save_image=_save,
                    emit_event=_emit,
                    cancel_event=cancel_event,
                )
            else:
                res = await pipe_mod.execute_pipeline(
                    backend=backend,
                    profile=item["profile"],
                    spec=spec,
                    input_store=self.input_store,
                    adetailer_dirs=ad_dirs,
                    sam_dirs=s_dirs,
                    available_models=item.get("available_models"),
                    available_loras=item.get("available_loras"),
                    available_modules=item.get("available_modules"),
                    set_stage=_set_stage,
                    on_progress=_on_prog,
                    on_preview=_on_prev,
                    save_image=_save,
                    cancel_event=cancel_event,
                )
            for w in res.get("warnings") or []:
                await self.notify(w)
            await self.on_job_done(job_id, "done", None)
        except StepInterrupted:
            await self.on_job_done(job_id, "interrupted", None)
        except BackendError as e:
            await self.on_job_done(job_id, "error", str(e))
        except asyncio.CancelledError:
            raise
        except Exception as e:
            await self.on_job_done(job_id, "error", tr("server.jobs.pipelineError", e=e))
        finally:
            self._pipeline_cancels.pop(job_id, None)

    async def _dispatch_loop(self):
        while True:
            while not self._dispatch_queue:
                self._dispatch_wake.clear()
                await self._dispatch_wake.wait()
            item = self._dispatch_queue.pop(0)
            try:
                await self._dispatch_one(item)
            except asyncio.CancelledError:
                raise
            except Exception:
                pass

    # ---------- バックエンドからのコールバック ----------
    async def on_job_status(self, job_id: str, status: str):
        j = self.jobs.get(job_id)
        if j and j["status"] != status and j["status"] in ACTIVE:
            j["status"] = status
            if status == "running":
                j["wait_msg"] = ""
                j.setdefault("started", time.time())
            self._persist()
            await self.send_queue()

    def mark_ended(self, job_id: str):
        """生成が終わった時刻を残す（このあと画像を受け取って保存する時間を生成時間に含めない）"""
        j = self.jobs.get(job_id)
        if j and j.get("started"):
            j.setdefault("ended", time.time())

    async def on_progress(self, job_id: str | None, value: int, max_value: int, *, stage: str | None = None):
        data = {"prompt_id": job_id, "value": value, "max": max_value}
        if stage:
            data["stage"] = stage
        await self.broadcast({"type": "progress", "data": data})

    async def on_preview(self, backend_id: str, img_bytes: bytes):
        if img_bytes:
            await self.broadcast(img_bytes)

    async def save_image(
        self,
        job_id: str,
        raw_bytes: bytes,
        params_override: dict | None = None,
        *,
        save_mode_override: str | None = None,
        extra: dict | None = None,
    ) -> str:
        j = self.jobs.get(job_id)
        params = params_override if params_override is not None else (j["params"] if j else {})
        save_mode = save_mode_override or (((j.get("meta") or {}).get("save_mode") if j else None) or "save")
        is_temp = save_mode == "temp"
        # XYZ の画像は表全体の経過になってしまうので付けない
        gt = _elapsed(j) if j and not j.get("xy") else None
        if gt is not None:
            params = {**params, "gen_time": gt}
        png = png_with_text(raw_bytes, "parameters", info_text(params, with_gen_time=bool(self.gen_time_in_png())))
        async with self.save_lock:  # 連番がぶつからないように1枚ずつ
            seed = params.get("seed") if params.get("seed") is not None else 0
            if is_temp:
                folder = Path(self.temp_root())
                folder.mkdir(parents=True, exist_ok=True)
                nums = [int(m.group(1)) for f in folder.glob("*.png") if (m := re.match(r"(\d+)-", f.name))]
                name = f"{max(nums, default=-1) + 1:05d}-{seed}.png"
                (folder / name).write_bytes(png)
                rel = name
                url = f"/api/temp/{name}"
            else:
                dst = savename.target(Path(self.output_root()), *self.save_patterns(), self.name_values(params, j))
                dst.write_bytes(png)
                rel = dst.relative_to(Path(self.output_root())).as_posix()
                url = f"/api/out/{rel}"
        if self.on_saved:
            self.on_saved()
        payload = {"id": job_id, "url": url, "rel": rel, "temp": is_temp, "params": params}
        if extra:
            payload.update({k: v for k, v in extra.items() if v is not None})
        await self.broadcast({"type": "hub_saved", "data": payload})
        return url

    def name_values(self, params: dict, job: dict | None = None) -> dict:
        """保存する名前の語（[seed] など）の値"""
        bid = (job or {}).get("backend") or ""
        b = self.backends.get(bid)
        return savename.values(params, profile=self.profile_label((job or {}).get("profile") or ""),
                               backend=(b.label if b else bid))

    async def promote_temp_file(self, src: Path, params: dict | None = None) -> tuple[str, Path]:
        """一時保存画像を通常保存フォルダへ移動する。名前は設定の書き方で付け直す
        （一時保存のときのプロファイル・バックエンドは分からないので、その語は空になる）"""
        if not src.is_file():
            raise FileNotFoundError(str(src))
        params = dict(params or {})
        if params.get("seed") is None:
            m = re.match(r"\d+-(\d+)", src.stem)
            params["seed"] = int(m.group(1)) if m else 0
        ext = src.suffix.lower() or ".png"
        root = Path(self.output_root())
        async with self.save_lock:
            dst = savename.target(root, *self.save_patterns(), self.name_values(params), ext)
            shutil.move(str(src), str(dst))
        if self.on_saved:
            self.on_saved()
        return dst.relative_to(root).as_posix(), dst

    async def on_job_done(self, job_id: str, status: str, error: str | None = None):
        j = self.jobs.pop(job_id, None)
        elapsed = _elapsed(j) if j else None
        if j and status == "done":
            meta = j.get("meta") or {}
            sig = meta.get("model_sig")
            if sig:
                self.record_loaded_model(
                    j.get("backend", "comfy"),
                    sig,
                    meta.get("model_bytes", 0),
                    (j.get("params") or {}).get("checkpoint", ""),
                )
        self._persist()
        if self._active_dispatched_id == job_id:
            self._active_dispatched_id = None
            self._active_done_event.set()
        self._any_done_event.set()
        await self.broadcast({"type": "hub_done", "data": {"id": job_id, "status": status, "error": error, "elapsed": elapsed}})
        await self.send_queue()

    # ---------- ライフサイクル ----------
    def start(self):
        self._dispatch_task = asyncio.create_task(self._dispatch_loop())
        for b in self.backends.values():
            b.start()

    async def stop(self):
        if self._dispatch_task:
            self._dispatch_task.cancel()
            self._dispatch_task = None
        for b in self.backends.values():
            await b.stop()

    async def reconnect(self, backend_id: str | None = None, wait: float = 0):
        targets = [self.backends[backend_id]] if backend_id and backend_id in self.backends else list(self.backends.values())
        for b in targets:
            await b.reconnect(wait)
