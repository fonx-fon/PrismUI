"""ComfyUI バックエンドアダプタ。

- ワークフロー雛形（workflows/<name>.json）に値を流し込んで POST /prompt へ投入
- WebSocket (/ws) で進捗・プレビュー（先頭ヘッダを剥がして純粋な画像バイトに揃える）・完了通知を受信
- 取りこぼし対策として数秒おきに /queue と /history を確認し、再起動後も完了分を拾って保存する
"""
import asyncio
import hashlib
import json
import re
import struct
import uuid
from pathlib import Path

import websockets

from gen import spectrum as spectrum_mod
from system import vram
from backends.base import Backend, BackendError, StepInterrupted
from backends.mapping import match_backend_model
from gen.workflow import WorkflowError, build_workflow, clip_loader_info, model_loader_info
from core.i18n import tr

POLL_SEC = 2.0
LOST_AFTER = 3


def _combo(spec):
    """object_info の選択肢（旧形式 [[...]] / 新形式 ["COMBO", {"options": [...]}]）を取り出す"""
    if isinstance(spec[0], list):
        return spec[0]
    if len(spec) > 1 and isinstance(spec[1], dict):
        return spec[1].get("options", [])
    return []


def _comfy_error(r) -> str:
    try:
        err = r.json()
        msg = err.get("error", {}).get("message", "") or r.text
        details = [
            f"{n.get('class_type', k)}: {e2.get('message')} {e2.get('details', '')}"
            for k, n in (err.get("node_errors") or {}).items()
            for e2 in n.get("errors", [])
        ]
        return " / ".join([msg] + details)
    except Exception:
        return r.text


def strip_comfy_preview(buf: bytes) -> bytes | None:
    """ComfyUI WebSocket バイナリフレームから先頭ヘッダを剥がし、純粋な画像バイトを返す"""
    if len(buf) < 8:
        return None
    ev, second = struct.unpack(">II", buf[:8])
    if ev == 1:
        off = 8
    elif ev == 4:
        off = 8 + second
    else:
        return None
    return buf[off:] if off < len(buf) else None


class ComfyBackend(Backend):
    id = "comfy"
    label = "ComfyUI"

    def __init__(self, http, url_fn, hub, workflows_dirs: tuple[Path, ...] = ()):
        super().__init__(http, url_fn, hub)
        self.workflows_dirs = tuple(workflows_dirs)   # 先にあるフォルダの同じ名前を優先する
        self.client_id = "hub-" + uuid.uuid4().hex[:12]
        self.upstream = None
        self._wake = asyncio.Event()       # つなぎ直しの待ちを今すぐ終わらせる（reconnect から）
        self._connected = asyncio.Event()  # WebSocket がつながっているあいだ立っている
        self._tasks: list[asyncio.Task] = []
        self._step_waiters: dict[str, dict] = {}
        self._active_step_id: str | None = None

    def capabilities(self) -> dict:
        return {"workflows": True, "modules": False, "preset": False}

    # ---------- ワークフロー読み込み ----------
    def _load_workflow(self, name: str) -> dict:
        if not re.fullmatch(r"[\w\-]+", name or ""):
            raise BackendError(tr("server.comfy.invalidWorkflowName"), 400)
        for d in self.workflows_dirs:
            path = d / f"{name}.json"
            if path.is_file():
                return json.loads(path.read_text(encoding="utf-8"))
        raise BackendError(tr("server.comfy.workflowsJsonDoesNotExist", name=name), 404)

    async def _node_inputs(self, cls: str) -> dict:
        r = await self.http.get(f"{self.url()}/object_info/{cls}", timeout=10)
        r.raise_for_status()
        return r.json()[cls]["input"]["required"]

    # ---------- 状態・オプション・モデル一覧 ----------
    async def status(self) -> dict:
        if not self.url():
            return {"ok": False, "error": tr("server.common.urlNotSet")}
        try:
            r = await self.http.get(f"{self.url()}/system_stats", timeout=5)
            r.raise_for_status()
            dev = (r.json().get("devices") or [{}])[0]
            total = dev.get("vram_total")
            free = dev.get("vram_free")
            used_self = dev.get("torch_vram_total")
            # comfy-aimdo / cudaMallocAsync 環境では torch_vram_total や vram_free が実態と乖離するため、
            # ローカル接続時は OS / ドライバ側の実測値で補完する
            gpu, proc_used = await asyncio.to_thread(vram.measure_service, self.url())
            if gpu:
                total = gpu["total"]
                free = gpu["free"]
            if proc_used is not None:
                used_self = proc_used
            return {
                "ok": True,
                "vram_total": total,
                "vram_free": free,
                "vram_used_self": used_self,
            }
        except Exception as e:
            return {"ok": False, "error": str(e)}

    async def is_busy(self) -> bool:
        if not self.url():
            return False
        try:
            r = await self.http.get(f"{self.url()}/queue", timeout=5)
            if r.status_code != 200:
                return False
            q = r.json()
            return bool(q.get("queue_running") or q.get("queue_pending"))
        except Exception:
            return False

    async def free_memory(self) -> dict:
        await self.http.post(f"{self.url()}/free", json={"unload_models": True, "free_memory": True}, timeout=15)
        self.hub.clear_loaded_model(self.id)
        vram.invalidate()
        return {"ok": True}

    async def options(self) -> dict:
        try:
            req = await self._node_inputs("KSampler")
            out = {"samplers": _combo(req["sampler_name"]), "schedulers": _combo(req["scheduler"])}
        except Exception as e:
            raise BackendError(tr("server.comfy.cannotGetSamplerListComfyUI", e=e), 502)
        out["spectrum"] = {"available": await self.spectrum_available(), "install_url": spectrum_mod.COMFY_NODE_URL}
        return out

    async def spectrum_available(self) -> bool | None:
        """Spectrum 用のカスタムノードが入っていて、使う入力がそろっているか。
        ComfyUI に問い合わせられなかったとき（起動中・忙しくて時間切れなど）は None（分からない）を返す。
        「入っていない」と答えると、画面が読み直すまで使えない扱いのままになるため"""
        try:
            r = await self.http.get(f"{self.url()}/object_info/{spectrum_mod.COMFY_NODE}", timeout=10)
            r.raise_for_status()
            info = r.json()
        except Exception:
            return None
        need = ("model", "w", "m", "lam", "window_size", "flex_window", "warmup_steps", "stop_caching_step", "steps")
        try:
            # 知らないノード名には {} が返る（＝入っていない）
            req = info[spectrum_mod.COMFY_NODE]["input"]["required"]
            return all(k in req for k in need)
        except (KeyError, TypeError):
            return False

    async def list_models(self, profile: dict):
        cls, key = "CheckpointLoaderSimple", "ckpt_name"
        wf_name = (profile or {}).get("comfy_workflow") or "txt2img"
        try:
            wf = self._load_workflow(wf_name)
            _nid, found_cls, found_key = model_loader_info(wf)
            if found_cls and found_key:
                cls, key = found_cls, found_key
        except Exception:
            pass
        try:
            return _combo((await self._node_inputs(cls))[key])
        except Exception:
            return None

    def resolve_model(self, rel: str, backend_models) -> str | None:
        if not backend_models:
            return None
        return match_backend_model(rel, backend_models)

    async def list_loras(self):
        try:
            return _combo((await self._node_inputs("LoraLoader"))["lora_name"])
        except Exception:
            return []

    async def list_upscalers(self) -> list[str]:
        try:
            return _combo((await self._node_inputs("UpscaleModelLoader"))["model_name"])
        except Exception:
            return []

    async def upscale_image(
        self,
        image_bytes: bytes,
        model: str,
        target_w: int,
        target_h: int,
        *,
        cancel_event=None,
    ) -> bytes:
        if cancel_event and cancel_event.is_set():
            raise StepInterrupted()
        avail = await self.list_upscalers()
        resolved = match_backend_model(model, avail) if avail else None
        if not resolved:
            raise BackendError(tr("server.hires.upscalerNotFound", label=self.label, model=model), 400)

        h_img = hashlib.sha256(image_bytes).hexdigest()[:16]
        uploaded = await self.upload_image(image_bytes, f"hub_up_{h_img}.png")
        if cancel_event and cancel_event.is_set():
            raise StepInterrupted()

        # ComfyUI 標準ノードのみで超解像 → 目標サイズ調整 → PreviewImage を構築
        wf = {
            "1": {"class_type": "LoadImage", "inputs": {"image": uploaded}},
            "2": {"class_type": "UpscaleModelLoader", "inputs": {"model_name": resolved}},
            "3": {
                "class_type": "ImageUpscaleWithModel",
                "inputs": {"upscale_model": ["2", 0], "image": ["1", 0]},
            },
            "4": {
                "class_type": "ImageScale",
                "inputs": {
                    "image": ["3", 0],
                    "upscale_method": "lanczos",
                    "width": int(target_w),
                    "height": int(target_h),
                    "crop": "disabled",
                },
            },
            "5": {"class_type": "PreviewImage", "inputs": {"images": ["4", 0]}},
        }
        try:
            r = await self.http.post(
                f"{self.url()}/prompt",
                json={"prompt": wf, "client_id": self.client_id},
                timeout=30,
            )
        except Exception as e:
            raise BackendError(tr("server.comfy.cannotConnectComfyUI", e=e), 502)
        if r.status_code != 200:
            raise BackendError(tr("server.comfy.rejectedComfyUI", detail=_comfy_error(r)), 502)

        pid = r.json()["prompt_id"]
        loop = asyncio.get_running_loop()
        fut: asyncio.Future = loop.create_future()
        waiter = {
            "future": fut,
            "save_nodes": ["5"],
            "seed": 0,
            "missing": [],
            "on_progress": None,
            "on_preview": None,
            "error": None,
            "interrupted": False,
            "finalizing": False,
            "misses": 0,
        }
        self._step_waiters[pid] = waiter
        cancel_task: asyncio.Task | None = None

        async def _watch_cancel():
            await cancel_event.wait()
            waiter["interrupted"] = True
            try:
                await self.http.post(f"{self.url()}/queue", json={"delete": [pid]}, timeout=10)
            except Exception:
                pass
            try:
                await self.http.post(f"{self.url()}/interrupt", json={"prompt_id": pid}, timeout=10)
            except Exception:
                pass
            if not fut.done():
                fut.set_exception(StepInterrupted())

        if cancel_event is not None:
            cancel_task = asyncio.create_task(_watch_cancel())

        try:
            res = await fut
            return res["images"][0][0]
        finally:
            if cancel_task:
                cancel_task.cancel()
            self._step_waiters.pop(pid, None)
            if self._active_step_id == pid:
                self._active_step_id = None

    async def list_vaes(self) -> list[str] | None:
        try:
            return _combo((await self._node_inputs("VAELoader"))["vae_name"])
        except Exception:
            return None

    async def list_text_encoders(self) -> list[str] | None:
        try:
            return _combo((await self._node_inputs("CLIPLoader"))["clip_name"])
        except Exception:
            return None

    async def list_components(self) -> dict:
        vaes, clips = await asyncio.gather(self.list_vaes(), self.list_text_encoders())
        return {"vaes": vaes or [], "text_encoders": clips or []}

    async def view(self, filename: str, subfolder: str = "", type_: str = "output"):
        return await self.http.get(
            f"{self.url()}/view",
            params={"filename": filename, "subfolder": subfolder, "type": type_},
            timeout=30,
        )

    async def upload_image(self, raw_bytes: bytes, filename: str) -> str:
        """ComfyUI の input フォルダ直下へ一時画像をアップロードし、LoadImage に渡すファイル名を返す"""
        if not self.url():
            raise BackendError(tr("server.comfy.comfyuiURLNotSet"), 400)
        try:
            r = await self.http.post(
                f"{self.url()}/upload/image",
                files={"image": (filename, raw_bytes, "image/png")},
                data={"type": "input", "overwrite": "true"},
                timeout=30,
            )
        except Exception as e:
            raise BackendError(tr("server.comfy.imageUploadComfyUIFailed", e=e), 502)
        if r.status_code != 200:
            raise BackendError(tr("server.comfy.comfyuiRejectedImageUpload", detail=_comfy_error(r)), 502)
        res = r.json()
        name = res.get("name") or filename
        sub = (res.get("subfolder") or "").strip("/")
        return f"{sub}/{name}" if sub else name

    async def _prepare_workflow(
        self,
        params: dict,
        profile: dict,
        *,
        available_models=None,
        available_loras=None,
    ) -> tuple[dict, dict]:
        wf_name = params.get("workflow") or (profile or {}).get("comfy_workflow") or "txt2img"
        template = self._load_workflow(wf_name)
        comfy_ckpt = None
        if params.get("checkpoint"):
            models = available_models if available_models is not None else await self.list_models(profile)
            comfy_ckpt = self.resolve_model(params["checkpoint"], models)
            if not comfy_ckpt:
                raise BackendError(
                    tr("server.comfy.comfyuiCannotSeeCheckComfyUI", checkpoint=params['checkpoint']),
                    400,
                )
        comfy_vae = None
        req_vae = (params.get("vae") or (profile or {}).get("vae") or "").strip()
        if req_vae:   # 雛形にVAEの読み込みノードがなくても、workflow 側で VAELoader を足す
            vaes = await self.list_vaes()
            if vaes is not None:
                comfy_vae = match_backend_model(req_vae, vaes)
                if not comfy_vae:
                    raise BackendError(tr("server.comfy.comfyuiCannotSeeVAECheck", req_vae=req_vae), 400)
            else:
                comfy_vae = req_vae

        comfy_clip = None
        req_clip = (params.get("text_encoder") or (profile or {}).get("text_encoder") or "").strip()
        if req_clip and clip_loader_info(template)[0] is not None:
            clips = await self.list_text_encoders()
            if clips is not None:
                comfy_clip = match_backend_model(req_clip, clips)
                if not comfy_clip:
                    raise BackendError(
                        tr("server.comfy.comfyuiCannotSeeTextEncoder", req_clip=req_clip),
                        400,
                    )
            else:
                comfy_clip = req_clip

        # 確かめられなかったとき（None）は止めない。本当に無ければ ComfyUI がワークフローを受け付けない
        if params.get("spectrum") and await self.spectrum_available() is False:
            raise BackendError(tr("server.comfy.spectrumNodeMissing", url=spectrum_mod.COMFY_NODE_URL), 400)

        loras = available_loras if available_loras is not None else await self.list_loras()
        try:
            return build_workflow(
                template,
                {**params, "checkpoint": comfy_ckpt, "vae": comfy_vae, "text_encoder": comfy_clip},
                loras,
            )
        except WorkflowError as e:
            raise BackendError(str(e), 400)

    # ---------- 生成投入・キャンセル ----------
    async def submit(
        self,
        params: dict,
        profile: dict,
        register,
        *,
        available_models=None,
        available_loras=None,
        available_modules=None,
    ) -> dict:
        wf, info = await self._prepare_workflow(
            params,
            profile,
            available_models=available_models,
            available_loras=available_loras,
        )

        try:
            r = await self.http.post(
                f"{self.url()}/prompt",
                json={"prompt": wf, "client_id": self.client_id},
                timeout=30,
            )
        except Exception as e:
            raise BackendError(tr("server.comfy.cannotConnectComfyUI", e=e), 502)

        if r.status_code != 200:
            raise BackendError(tr("server.comfy.rejectedComfyUI", detail=_comfy_error(r)), 502)

        res = r.json()
        pid = res["prompt_id"]
        saved_params = {**params, "seed": info["seed"]}
        register(pid, res.get("number", 0), saved_params, {"save_nodes": info["save_nodes"]})
        return {"id": pid, "seed": info["seed"], "missing": info["missing"]}

    async def run_step(
        self,
        params: dict,
        profile: dict,
        *,
        input_image_bytes: bytes | None = None,
        mask_image_bytes: bytes | None = None,
        available_models=None,
        available_loras=None,
        available_modules=None,
        on_progress=None,
        on_preview=None,
        cancel_event=None,
    ) -> dict:
        if cancel_event and cancel_event.is_set():
            raise StepInterrupted()

        step_params = dict(params)
        if input_image_bytes is not None:
            h_img = hashlib.sha256(input_image_bytes).hexdigest()[:16]
            step_params["comfy_input_image"] = await self.upload_image(input_image_bytes, f"hub_i2i_{h_img}_img.png")
        if mask_image_bytes is not None:
            h_mask = hashlib.sha256(mask_image_bytes).hexdigest()[:16]
            step_params["comfy_mask_image"] = await self.upload_image(mask_image_bytes, f"hub_i2i_{h_mask}_mask.png")

        wf, info = await self._prepare_workflow(
            step_params,
            profile,
            available_models=available_models,
            available_loras=available_loras,
        )
        if cancel_event and cancel_event.is_set():
            raise StepInterrupted()

        try:
            r = await self.http.post(
                f"{self.url()}/prompt",
                json={"prompt": wf, "client_id": self.client_id},
                timeout=30,
            )
        except Exception as e:
            raise BackendError(tr("server.comfy.cannotConnectComfyUI", e=e), 502)

        if r.status_code != 200:
            raise BackendError(tr("server.comfy.rejectedComfyUI", detail=_comfy_error(r)), 502)

        pid = r.json()["prompt_id"]
        loop = asyncio.get_running_loop()
        fut: asyncio.Future = loop.create_future()
        waiter = {
            "future": fut,
            "save_nodes": info["save_nodes"],
            "seed": info["seed"],
            "missing": info["missing"],
            "on_progress": on_progress,
            "on_preview": on_preview,
            "error": None,
            "interrupted": False,
            "finalizing": False,
            "misses": 0,
        }
        self._step_waiters[pid] = waiter
        cancel_task: asyncio.Task | None = None

        async def _watch_cancel():
            await cancel_event.wait()
            waiter["interrupted"] = True
            try:
                await self.http.post(f"{self.url()}/queue", json={"delete": [pid]}, timeout=10)
            except Exception:
                pass
            try:
                await self.http.post(f"{self.url()}/interrupt", json={"prompt_id": pid}, timeout=10)
            except Exception:
                pass
            if not fut.done():
                fut.set_exception(StepInterrupted())

        if cancel_event is not None:
            cancel_task = asyncio.create_task(_watch_cancel())

        try:
            return await fut
        finally:
            if cancel_task:
                cancel_task.cancel()
            self._step_waiters.pop(pid, None)
            if self._active_step_id == pid:
                self._active_step_id = None

    async def cancel(self, job: dict) -> bool:
        pid = job["id"]
        if job["status"] == "running":
            await self.http.post(f"{self.url()}/interrupt", json={"prompt_id": pid}, timeout=10)
            return False
        await self.http.post(f"{self.url()}/queue", json={"delete": [pid]}, timeout=10)
        return True

    async def cancel_all(self, jobs: list[dict]) -> list[str]:
        waiting = [j["id"] for j in jobs if j["status"] == "queued"]
        if waiting:
            await self.http.post(f"{self.url()}/queue", json={"delete": waiting}, timeout=10)
        for j in jobs:
            if j["status"] == "running":
                await self.http.post(f"{self.url()}/interrupt", json={"prompt_id": j["id"]}, timeout=10)
        return waiting

    async def interrupt_active(self):
        await self.http.post(f"{self.url()}/interrupt", json={}, timeout=10)

    # ---------- 完了処理 ----------
    async def finalize(self, prompt_id: str):
        j = self.hub.get_job(prompt_id)
        if not j or j.get("backend") != self.id or j.get("finalizing"):
            return
        j["finalizing"] = True
        try:
            r = await self.http.get(f"{self.url()}/history/{prompt_id}", timeout=15)
            h = r.json().get(prompt_id) if r.status_code == 200 else None
            if not h:
                return
            st = h.get("status") or {}
            if not (st.get("completed") or st.get("status_str") in ("success", "error")):
                return
            self.hub.mark_ended(prompt_id)
            msgs = [m[0] for m in st.get("messages", []) if isinstance(m, list) and m]
            status = "done"
            if "execution_interrupted" in msgs or j.get("interrupted"):
                status = "interrupted"
            elif st.get("status_str") == "error":
                status = "error"
            errors = []
            save_nodes = (j.get("meta") or {}).get("save_nodes") or j.get("save_nodes") or []
            for nid in save_nodes:
                for im in (h.get("outputs", {}).get(str(nid)) or {}).get("images", []):
                    try:
                        img_r = await self.http.get(
                            f"{self.url()}/view",
                            params={
                                "filename": im["filename"],
                                "subfolder": im.get("subfolder", ""),
                                "type": im.get("type", "temp"),
                            },
                            timeout=30,
                        )
                        img_r.raise_for_status()
                        await self.hub.save_image(prompt_id, img_r.content)
                    except Exception as e:
                        errors.append(tr("server.common.saveFailed", e=e))
            err = j.get("error") or (tr("server.comfy.errorOccurredCheckComfyUILog") if status == "error" else None)
            if errors:
                err = " / ".join(([err] if err else []) + errors)
            await self.hub.on_job_done(prompt_id, status, err)
        except Exception:
            pass
        finally:
            cur = self.hub.get_job(prompt_id)
            if cur:
                cur["finalizing"] = False

    async def _finish_step(self, prompt_id: str):
        w = self._step_waiters.get(prompt_id)
        if not w or w["finalizing"] or w["future"].done():
            return
        w["finalizing"] = True
        try:
            r = await self.http.get(f"{self.url()}/history/{prompt_id}", timeout=15)
            h = r.json().get(prompt_id) if r.status_code == 200 else None
            if not h:
                return
            st = h.get("status") or {}
            if not (st.get("completed") or st.get("status_str") in ("success", "error")):
                return
            msgs = [m[0] for m in st.get("messages", []) if isinstance(m, list) and m]
            if "execution_interrupted" in msgs or w.get("interrupted"):
                if not w["future"].done():
                    w["future"].set_exception(StepInterrupted())
                return
            if st.get("status_str") == "error":
                err = w.get("error") or tr("server.comfy.errorOccurredCheckComfyUILog")
                if not w["future"].done():
                    w["future"].set_exception(BackendError(err, 502))
                return
            images: list[tuple[bytes, int]] = []
            for nid in w.get("save_nodes") or []:
                for im in (h.get("outputs", {}).get(str(nid)) or {}).get("images", []):
                    img_r = await self.http.get(
                        f"{self.url()}/view",
                        params={
                            "filename": im["filename"],
                            "subfolder": im.get("subfolder", ""),
                            "type": im.get("type", "temp"),
                        },
                        timeout=30,
                    )
                    img_r.raise_for_status()
                    images.append((img_r.content, w["seed"]))
            if not images:
                if not w["future"].done():
                    w["future"].set_exception(BackendError(tr("server.comfy.comfyuiReturnedNoImage"), 502))
                return
            if not w["future"].done():
                w["future"].set_result({"images": images, "seed": w["seed"], "missing": w["missing"]})
        except Exception as e:
            if not w["future"].done():
                w["future"].set_exception(BackendError(tr("server.comfy.failedGetComfyUIResult", e=e), 502))
        finally:
            w["finalizing"] = False

    # ---------- ComfyUI WebSocket & ポーリング ----------
    async def _on_text(self, raw: str):
        try:
            m = json.loads(raw)
        except Exception:
            return
        t, d = m.get("type"), m.get("data") or {}
        pid = d.get("prompt_id")
        w = self._step_waiters.get(pid) if pid else None
        if w:
            if t == "progress":
                val, mx = d.get("value"), d.get("max")
                if val is not None and mx and w.get("on_progress"):
                    await w["on_progress"](val, mx)
                return
            if t in ("execution_start", "execution_cached") or (t == "executing" and d.get("node") is not None):
                self._active_step_id = pid
            elif t == "execution_error":
                w["error"] = tr("server.comfy.error", detail=d.get('exception_message') or d.get('exception_type'))
            elif t == "execution_interrupted":
                w["interrupted"] = True
            if (t == "executing" and d.get("node") is None) or t in (
                "execution_success",
                "execution_error",
                "execution_interrupted",
            ):
                asyncio.create_task(self._finish_step(pid))
            return

        if t == "progress":
            val, mx = d.get("value"), d.get("max")
            if val is not None and mx:
                await self.hub.on_progress(pid, val, mx)
            return
        j = self.hub.get_job(pid) if pid else None
        if not j or j.get("backend") != self.id:
            return
        if t in ("execution_start", "execution_cached") or (t == "executing" and d.get("node") is not None):
            await self.hub.on_job_status(pid, "running")
        elif t == "execution_error":
            j["error"] = tr("server.comfy.error", detail=d.get('exception_message') or d.get('exception_type'))
        elif t == "execution_interrupted":
            j["interrupted"] = True
        if (t == "executing" and d.get("node") is None) or t in (
            "execution_success",
            "execution_error",
            "execution_interrupted",
        ):
            asyncio.create_task(self.finalize(pid))

    async def _nap(self, sec: float):
        """つなぎ直す前の待ち。reconnect に起こされたらすぐ戻る"""
        try:
            await asyncio.wait_for(self._wake.wait(), sec)
        except asyncio.TimeoutError:
            pass
        self._wake.clear()

    async def _ws_loop(self):
        while True:
            base = self.url()
            if not base:
                await self._nap(2)
                continue
            ws_url = re.sub(r"^http", "ws", base) + f"/ws?clientId={self.client_id}"
            try:
                async with websockets.connect(ws_url, max_size=None) as up:
                    self.upstream = up
                    self._connected.set()
                    async for msg in up:
                        if isinstance(msg, bytes):
                            img = strip_comfy_preview(msg)
                            if img:
                                w = self._step_waiters.get(self._active_step_id) if self._active_step_id else None
                                if w and w.get("on_preview"):
                                    await w["on_preview"](img)
                                else:
                                    await self.hub.on_preview(self.id, img)
                        else:
                            await self._on_text(msg)
            except asyncio.CancelledError:
                raise
            except Exception:
                self.hub.clear_loaded_model(self.id)
            finally:
                self.upstream = None
                self._connected.clear()
            await self._nap(2)

    async def _poll_loop(self):
        while True:
            await asyncio.sleep(POLL_SEC)
            jobs = self.hub.get_jobs(self.id)
            step_ids = list(self._step_waiters.keys())
            if (not jobs and not step_ids) or not self.url():
                continue
            try:
                q = (await self.http.get(f"{self.url()}/queue", timeout=5)).json()
            except Exception:
                continue
            running = {x[1] for x in q.get("queue_running", []) if len(x) > 1}
            pending = {x[1] for x in q.get("queue_pending", []) if len(x) > 1}
            for pid in step_ids:
                w = self._step_waiters.get(pid)
                if not w or w["future"].done():
                    continue
                if pid in running:
                    w["misses"] = 0
                    self._active_step_id = pid
                elif pid in pending:
                    w["misses"] = 0
                else:
                    await self._finish_step(pid)
                    if not w["future"].done() and not w["finalizing"]:
                        w["misses"] += 1
                        if w["misses"] >= LOST_AFTER:
                            w["future"].set_exception(BackendError(tr("server.comfy.disappearedComfyUIQueueRestarted"), 502))
            for j in list(jobs):
                pid = j["id"]
                if pid in running:
                    j["misses"] = 0
                    await self.hub.on_job_status(pid, "running")
                elif pid in pending:
                    j["misses"] = 0
                else:
                    await self.finalize(pid)
                    cur = self.hub.get_job(pid)
                    if cur and not cur.get("finalizing"):
                        cur["misses"] = cur.get("misses", 0) + 1
                        if cur["misses"] >= LOST_AFTER:
                            await self.hub.on_job_done(
                                pid, "lost", tr("server.comfy.disappearedComfyUIQueueRestarted")
                            )

    async def reconnect(self, wait: float = 0):
        """WebSocket をつなぎ直す。wait 秒まで、つながるのを待つ（つながらなければそのまま戻る）"""
        up = self.upstream
        if up:
            self._connected.clear()
            try:
                await up.close()
            except Exception:
                pass
        self._wake.set()
        if wait > 0:
            try:
                await asyncio.wait_for(self._connected.wait(), wait)
            except asyncio.TimeoutError:
                pass

    def start(self):
        self._tasks = [asyncio.create_task(self._ws_loop()), asyncio.create_task(self._poll_loop())]

    async def stop(self):
        for t in self._tasks:
            t.cancel()
        self._tasks = []
