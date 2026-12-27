"""Stable Diffusion WebUI Forge Neo（/sdapi/v1）バックエンドアダプタ。

- 同期型 HTTP API（POST /sdapi/v1/txt2img）を内部ワーカーで1件ずつ順次実行する
- 実行中は GET /sdapi/v1/progress を定期ポーリングしてステップ進捗とプレビュー画像を配信する
- SD（SDXL / SD1.5）と Anima（forge_preset + forge_additional_modules）の両方に対応
"""
import asyncio
import base64
import json
import random
import time
import uuid

import httpx

from gen import spectrum as spectrum_mod
from system import vram
from backends.base import Backend, BackendError, StepInterrupted
from backends.mapping import (
    match_backend_model,
    match_forge_model,
    match_forge_module,
    rewrite_forge_loras,
    to_a1111_sampler,
    to_a1111_scheduler,
    to_canonical_sampler,
    to_canonical_scheduler,
)
from core.i18n import tr
from core.settings import PROFILE_DEFS

PROGRESS_POLL_SEC = 0.5
# 入力画像を「参考」としてモデルに見せる設定（Forge Neo の Settings → Stable Diffusion）。プリセットごと
REFERENCE_OPTION = {"anima": "anima_do_reference", "krea": "krea2_do_reference"}
# そのうち、参考画像方式の描き足し（Outpaint）に使うプリセット。ほかは、ふつうの img2img が
# 参考画像として扱われないように、毎回オフを送るだけ
REFERENCE_PRESETS = {"anima"}
# 同じプロンプトなら変換結果を使い回す設定（Forge の初期値はオン）
COND_CACHE_OPTION = "persistent_cond_cache"
# VAE / Text Encoder が「標準」（空）のときに補うもの。プリセットごと（PROFILE_DEFS の既定）
# ComfyUI ならワークフロー側の指定が使われるが、Forge は送った追加モジュールだけで読み込み直すため、
# 空のまま送ると Text Encoder なしで読み込まれ、出力が NaN（真っ黒）になる
DEFAULT_MODULES = {
    d["forge_preset"]: (d["default_vae"], d["default_text_encoder"]) for d in PROFILE_DEFS.values()
    if d["needs_components"] and d["forge_preset"]
}
# プリセットごとの shift。プリセットを切り替えても API の値は変わらないので、要るものは毎回送る
PRESET_SHIFT = {
    d["forge_preset"]: d["forge_shift"] for d in PROFILE_DEFS.values() if d["forge_preset"] and d["forge_shift"]
}


def _decode_b64_image(s: str) -> bytes | None:
    if not s:
        return None
    if "," in s and s.startswith("data:"):
        s = s.split(",", 1)[1]
    try:
        return base64.b64decode(s)
    except Exception:
        return None


def _forge_error(r) -> str:
    try:
        d = r.json()
        for k in ("errors", "error", "detail", "message"):
            v = d.get(k)
            if v:
                return str(v)
        return r.text
    except Exception:
        return r.text


class _ListRefresher:
    """Forge Neo に一覧（LoRA・チェックポイント）を読み直させる。
    - 入れた・消したら mark_stale()（世代を 1 増やす）。読み直しが消すのは、読み直しを始めた時点の世代まで
    - 読み直しは 1 本ずつ（Forge は一覧を空にしてから作り直すため）。読み直しのあいだは一覧を取らない（before_list）
    - 続けて頼まれたら、間隔が短ければ送らない（そのときは False。「読み直した」とは扱わない）
    - Forge が生成中なら送らない（生成中の引き当てとぶつかるため。印は残り、あとで読み直す）"""

    INTERVAL = 10.0  # 続けて頼まれたとき、これより短い間隔なら送らない

    def __init__(self, backend, endpoint: str):
        self.backend = backend
        self.endpoint = endpoint
        self.interval = self.INTERVAL
        self.mark = 0                      # 入れた・消したたびに 1 増やす
        self.clean = 0                     # 読み直しを始めた時点の mark（そこまでの分は Forge に見えている）
        self.sent = 0                      # 送り始めた読み直しの数
        self.last_try: tuple[float, bool, int, int] | None = None  # 最後に送った (時刻, 成否, その時の mark, その時の sent)
        self.lock = asyncio.Lock()
        self.retried: set[str] = set()     # 読み直しても見つからなかった名前（同じ名前で生成のたびに読み直させない）

    @property
    def stale(self) -> bool:
        return self.mark > self.clean

    def mark_stale(self):
        """入れた・消したあとに呼ぶ（次に一覧を取るとき、先に読み直させる）。イベントループから呼ぶ"""
        self.mark += 1
        self.retried.clear()  # 見つからなかった名前が、入れたものかもしれない

    async def before_list(self):
        """一覧を取る前に呼ぶ。印があれば読み直させ、読み直しの途中ならそれが終わるまで待つ（作り直し中の一覧を読まない）"""
        if self.stale:
            await self.refresh()
        elif self.lock.locked():
            async with self.lock:
                pass

    async def refresh(self) -> bool:
        """読み直させる。この呼び出しのあとに始まった読み直しが成功したら True
        （自分で送ったか、待っているあいだに別の呼び出しが送ったもの）。
        間隔が短くて送らなかったとき・生成中・URL なし・失敗は False（見つからない名前を覚える根拠にしない）"""
        b = self.backend
        if not b.url():
            return False
        entered = self.sent
        async with self.lock:
            last = self.last_try
            if last and last[2] == self.mark and time.monotonic() - last[0] < self.interval:
                # 読み直した（試した）ばかりで、そのあと入れた・消したものはない → 送らない
                return last[1] and last[3] > entered  # 待っているあいだに始まった読み直しなら、それに合流
            if await b.is_busy():
                return False
            mark = self.mark
            self.sent += 1
            try:
                r = await b.http.post(f"{b.url()}/sdapi/v1/{self.endpoint}", json={}, timeout=60)
                r.raise_for_status()
                ok = True
            except Exception:
                ok = False
            self.last_try = (time.monotonic(), ok, mark, self.sent)
            if ok:
                self.clean = max(self.clean, mark)  # 読み直しのあいだに入った分は残す
            return ok


class ForgeBackend(Backend):
    id = "forge"
    label = "Forge Neo"
    # 半分より白いところだけ描き直し、そのマスクで元の画像と重ねて返す
    binary_inpaint_mask = True

    def __init__(self, http, url_fn, hub):
        super().__init__(http, url_fn, hub)
        self._pending: list[dict] = []
        self._wake = asyncio.Event()
        self._worker_task: asyncio.Task | None = None
        self._running_id: str | None = None
        self._step_running: bool = False
        self._exec_lock = asyncio.Lock()
        self._interrupted: set[str] = set()
        self._seq = int(time.time() * 1000)
        # Forge Neo は LoRA・チェックポイントの一覧を自分からは読み直さない（置いたばかりのファイルが見えない）
        self._loras = _ListRefresher(self, "refresh-loras")
        self._models = _ListRefresher(self, "refresh-checkpoints")
        self._raw_samplers: list[str] = []
        self._ref_keys: dict[str, set[str]] = {}  # URL → その Forge にある参考画像の設定名
        self._raw_schedulers: list[dict] = []

    def capabilities(self) -> dict:
        return {"workflows": False, "modules": True, "preset": True}

    # ---------- 状態・解放 ----------
    async def status(self) -> dict:
        if not self.url():
            return {"ok": False, "error": tr("server.common.urlNotSet")}
        total = None
        free = None
        used_self = None
        ok = False
        try:
            r = await self.http.get(f"{self.url()}/sdapi/v1/memory", timeout=5)
            if r.status_code == 200:
                ok = True
                d = r.json()
                cuda = d.get("cuda") or {}
                sys_m = cuda.get("system") or {}
                total = sys_m.get("total")
                free = sys_m.get("free")
                if free is None and total is not None and sys_m.get("used") is not None:
                    free = max(0, total - sys_m["used"])
                for k in ("reserved", "allocated", "active"):
                    v = cuda.get(k)
                    if isinstance(v, dict) and isinstance(v.get("current"), (int, float)):
                        used_self = int(v["current"])
                        break
                    if isinstance(v, (int, float)):
                        used_self = int(v)
                        break
        except Exception as e:
            err = str(e)
            # 接続自体に失敗したときはそのまま返す（タイムアウト遅延を避ける）
            if isinstance(e, (httpx.ConnectError, httpx.TimeoutException)):
                self._ref_keys.pop(self.url(), None)   # 落ちている間に版が変わるかもしれないので、次につながったとき調べ直す
                return {"ok": False, "error": err}
        if not ok:
            # /sdapi/v1/memory 未対応ビルド向けフォールバック疎通
            try:
                r = await self.http.get(
                    f"{self.url()}/sdapi/v1/progress", params={"skip_current_image": "true"}, timeout=5
                )
                if r.status_code == 404:
                    # サーバーは応答するが /sdapi が無い ＝ --api / --nowebui なしで起動している
                    return {
                        "ok": False,
                        "error": tr("server.forge.forgeNeoRunningButAPI"),
                        "hint": tr("server.forge.apiRequired"),
                    }
                r.raise_for_status()
            except Exception as e:
                return {"ok": False, "error": str(e)}
        # ローカル接続時は ComfyUI と同一基準の OS / ドライバ実測値で補完する
        gpu, proc_used = await asyncio.to_thread(vram.measure_service, self.url())
        if gpu:
            total = gpu["total"]
            free = gpu["free"]
        if proc_used is not None:
            used_self = proc_used
        return {"ok": True, "vram_total": total, "vram_free": free, "vram_used_self": used_self}

    async def is_busy(self) -> bool:
        if not self.url():
            return False
        if self._running_id is not None or self._step_running or bool(self._pending):
            return True
        try:
            r = await self.http.get(
                f"{self.url()}/sdapi/v1/progress",
                params={"skip_current_image": "true"},
                timeout=5,
            )
            if r.status_code != 200:
                return False
            d = r.json()
            st = d.get("state") or {}
            if (st.get("job_count") or 0) > 0:
                return True
            if st.get("job"):
                return True
            prog = d.get("progress")
            return isinstance(prog, (int, float)) and 0 < prog < 1
        except Exception:
            return False

    async def free_memory(self) -> dict:
        r = await self.http.post(f"{self.url()}/sdapi/v1/unload-checkpoint", json={}, timeout=15)
        if r.status_code >= 400 and r.status_code != 404:
            r.raise_for_status()
        self.hub.clear_loaded_model(self.id)
        vram.invalidate()
        return {"ok": True}

    # ---------- オプション・モデル・LoRA・追加モジュール ----------
    async def options(self) -> dict:
        try:
            rs = await self.http.get(f"{self.url()}/sdapi/v1/samplers", timeout=10)
            rs.raise_for_status()
            raw_s = [x["name"] for x in rs.json() if isinstance(x, dict) and x.get("name")]
            self._raw_samplers = raw_s
        except Exception as e:
            raise BackendError(tr("server.forge.cannotGetSamplerListForge", e=e), 502)

        raw_sch: list[dict] = []
        try:
            rc = await self.http.get(f"{self.url()}/sdapi/v1/schedulers", timeout=10)
            if rc.status_code == 200:
                raw_sch = [x for x in rc.json() if isinstance(x, dict)]
                self._raw_schedulers = raw_sch
        except Exception:
            pass

        samplers: list[str] = []
        for s in raw_s:
            c = to_canonical_sampler(s)
            if c and c not in samplers:
                samplers.append(c)

        schedulers: list[str] = []
        for x in raw_sch:
            c = to_canonical_scheduler(x.get("label") or x.get("name"))
            if c and c not in schedulers:
                schedulers.append(c)
        if not schedulers:
            schedulers = ["automatic", "normal", "karras", "exponential", "sgm_uniform", "simple", "beta"]

        return {"samplers": samplers, "schedulers": schedulers,
                "spectrum": {"available": await self.spectrum_available()}}

    async def _reference_key(self, profile: dict) -> str | None:
        """このプロファイルで参考画像を切り替える Forge の設定名。Forge にその設定がなければ None"""
        key = REFERENCE_OPTION.get(((profile or {}).get("forge_preset") or "").strip().lower())
        if not key:
            return None
        url = self.url()
        if not url:
            return None
        if url not in self._ref_keys:
            try:
                r = await self.http.get(f"{url}/sdapi/v1/options", timeout=10)
                r.raise_for_status()
                self._ref_keys[url] = {k for k in REFERENCE_OPTION.values() if k in r.json()}
            except Exception:
                return None  # 取れなかったときは覚えず、次にまた確かめる
        return key if key in self._ref_keys[url] else None

    async def _cond_cache_on(self) -> bool:
        """Forge でプロンプト変換結果の使い回しがオンか（取れなければオンとみなして切る）"""
        try:
            r = await self.http.get(f"{self.url()}/sdapi/v1/options", timeout=10)
            r.raise_for_status()
            return bool(r.json().get(COND_CACHE_OPTION, True))
        except Exception:
            return True

    async def supports_reference(self, profile: dict) -> bool:
        if ((profile or {}).get("forge_preset") or "").strip().lower() not in REFERENCE_PRESETS:
            return False
        return await self._reference_key(profile) is not None

    async def spectrum_available(self) -> bool | None:
        """組み込みスクリプト「Spectrum Integrated」があるか（Forge Neo の版による）。
        Forge に問い合わせられなかったとき（起動中・忙しくて時間切れなど）は None（分からない）を返す"""
        try:
            r = await self.http.get(f"{self.url()}/sdapi/v1/scripts", timeout=10)
            r.raise_for_status()
            names = r.json().get("txt2img") or []
        except Exception:
            return None
        return spectrum_mod.FORGE_SCRIPT.lower() in [str(n).lower() for n in names]

    async def list_models(self, profile: dict):
        await self._models.before_list()
        try:
            r = await self.http.get(f"{self.url()}/sdapi/v1/sd-models", timeout=15)
            r.raise_for_status()
            data = r.json()
            return data if isinstance(data, list) else None
        except Exception:
            return None

    def resolve_model(self, rel: str, backend_models) -> str | None:
        if not backend_models:
            return None
        return match_forge_model(rel, backend_models)

    @property
    def loras_stale(self) -> bool:
        """PrismUI で LoRA を入れた・消したあと、まだ Forge に読み直させていない"""
        return self._loras.stale

    def mark_loras_stale(self):
        self._loras.mark_stale()

    async def refresh_loras(self) -> bool:
        return await self._loras.refresh()

    @property
    def models_stale(self) -> bool:
        """PrismUI でチェックポイントを入れた・消したあと、まだ Forge に読み直させていない"""
        return self._models.stale

    def mark_models_stale(self):
        self._models.mark_stale()

    async def refresh_models(self) -> bool:
        return await self._models.refresh()

    async def ensure_models(self, rels, profile: dict, models, *, prefetched: bool = False):
        """rels のどれかが models に見つからなければ、Forge に読み直させて取り直した一覧を返す
        （取れなかったら渡された models のまま）。prefetched は、models が前もって取った（古いかもしれない）一覧のとき。
        そのときは読み直す前に、まず今の一覧で引き直す"""
        rels = [r for r in rels if r]

        def missing(ms):
            return [r for r in rels if not self.resolve_model(r, ms)]

        if models is None or not missing(models):
            return models
        if prefetched:
            new = await self.list_models(profile)  # 印があれば、先に読み直させてから取る
            models = new if new is not None else models
        miss = missing(models)
        if miss and set(miss) - self._models.retried and await self._models.refresh():
            new = await self.list_models(profile)
            if new is not None:
                models = new
                self._models.retried.update(missing(models))  # 読み直しても見つからなかった名前だけ覚える
        return models

    async def list_loras(self):
        await self._loras.before_list()
        try:
            r = await self.http.get(f"{self.url()}/sdapi/v1/loras", timeout=15)
            if r.status_code == 200 and isinstance(r.json(), list):
                return r.json()
        except Exception:
            pass
        return None

    async def find_lora(self, match, *, refresh: bool = False) -> str | None:
        def pick(items):
            for x in items or []:
                label = x.get("name") or x.get("alias")
                # Forge の name / alias にはフォルダが入らないので、path のフォルダ名＋ファイル名も見る
                near = "/".join(str(x.get("path") or "").replace("\\", "/").split("/")[-2:])
                if label and any(c and match(str(c)) for c in (x.get("name"), x.get("alias"), near)):
                    return label
            return None
        if refresh:
            # 置いた・消したばかりの LoRA は、Forge が一覧を読み直すまで反映されない。読み直しは重いので、頼まれたときだけ
            # 読み直せなかったとき（生成中など）も、今の一覧で探す（Forge が止まっていれば一覧が取れず None になる）
            await self.refresh_loras()
        return pick(await self.list_loras())

    async def list_modules(self) -> list[dict] | None:
        """Forge Neo の /sdapi/v1/sd-modules（VAE / TextEncoder 等）一覧。取れなかったときは None（0 件の [] と区別する）"""
        for ep in ("/sdapi/v1/sd-modules", "/sdapi/v1/sd-vae"):
            try:
                r = await self.http.get(f"{self.url()}{ep}", timeout=10)
                if r.status_code == 200 and isinstance(r.json(), list):
                    out = []
                    for item in r.json():
                        if isinstance(item, dict):
                            name = item.get("model_name") or item.get("name") or item.get("filename") or ""
                            fn = item.get("filename") or name
                            if name:
                                out.append({"name": str(name), "filename": str(fn)})
                        elif isinstance(item, str) and item:
                            out.append({"name": item, "filename": item})
                    return out
            except Exception:
                continue
        return None

    async def list_components(self) -> dict:
        mods = await self.list_modules() or []
        names = [m["name"] for m in mods if m.get("name")]
        return {"vaes": names, "text_encoders": names}

    async def list_upscalers(self) -> list[str]:
        try:
            r = await self.http.get(f"{self.url()}/sdapi/v1/upscalers", timeout=10)
            if r.status_code != 200:
                return []
            out = []
            for u in r.json():
                nm = (u.get("name") or "").strip() if isinstance(u, dict) else ""
                if not nm:
                    continue
                low = nm.lower()
                # Extras API では使えない項目（None / Latent 系）を除外
                if low == "none" or "latent" in low:
                    continue
                if nm not in out:
                    out.append(nm)
            return out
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

        payload = {
            "resize_mode": 1,
            "upscaling_resize_w": int(target_w),
            "upscaling_resize_h": int(target_h),
            "upscaling_crop": False,
            "upscaler_1": resolved,
            "image": base64.b64encode(image_bytes).decode("ascii"),
        }
        async with self._exec_lock:
            if cancel_event and cancel_event.is_set():
                raise StepInterrupted()
            self._step_running = True
            try:
                timeout = httpx.Timeout(connect=15.0, read=None, write=120.0, pool=15.0)
                r = await self.http.post(f"{self.url()}/sdapi/v1/extra-single-image", json=payload, timeout=timeout)
                if cancel_event and cancel_event.is_set():
                    raise StepInterrupted()
                if r.status_code != 200:
                    raise BackendError(
                        tr("server.forge.forgeNeoError", status_code=r.status_code, detail=_forge_error(r)),
                        502,
                    )
                raw = _decode_b64_image((r.json() or {}).get("image") or "")
                if not raw:
                    raise BackendError(tr("server.forge.forgeNeoReturnedNoImage"), 502)
                return raw
            except (StepInterrupted, BackendError, asyncio.CancelledError):
                raise
            except Exception as e:
                if cancel_event and cancel_event.is_set():
                    raise StepInterrupted()
                raise BackendError(tr("server.forge.forgeNeoConnectionError", e=e), 502)
            finally:
                self._step_running = False

    async def _build_payload(
        self,
        params: dict,
        profile: dict,
        *,
        input_image_bytes: bytes | None = None,
        mask_image_bytes: bytes | None = None,
        available_models=None,
        available_loras=None,
        available_modules=None,
    ) -> tuple[str, dict, int, list[str]]:
        if not self.url():
            raise BackendError(tr("server.forge.forgeNeoURLNotSet"), 400)

        forge_ckpt = None
        if params.get("checkpoint"):
            # 前もって取った一覧は、そのあとチェックポイントを入れていたら使わない
            prefetched = available_models is not None and not self._models.stale
            models = available_models if prefetched else await self.list_models(profile)
            if models is None:
                raise BackendError(tr("server.forge.cannotConnectForgeNeoCheck"), 502)
            models = await self.ensure_models([params["checkpoint"]], profile, models, prefetched=prefetched)
            forge_ckpt = self.resolve_model(params["checkpoint"], models)
            if not forge_ckpt:
                raise BackendError(
                    tr("server.forge.forgeNeoCannotSeeCheck", checkpoint=params['checkpoint']),
                    400,
                )

        if not self._raw_samplers:
            try:
                await self.options()
            except Exception:
                pass

        def apply_loras(items):
            pos, miss_pos = rewrite_forge_loras(params.get("positive", ""), items)
            neg, miss_neg = rewrite_forge_loras(params.get("negative", ""), items)
            return pos, neg, list(dict.fromkeys(miss_pos + miss_neg))

        async def relist(old):
            new = await self.list_loras()
            return new if new is not None else old

        # 前もって取った一覧は、そのあと LoRA を入れていたら使わない
        prefetched = available_loras is not None and not self.loras_stale
        loras = available_loras if prefetched else await self.list_loras()
        pos_prompt, neg_prompt, missing = apply_loras(loras)
        if missing and prefetched:
            # 前もって取った一覧は、そのあと（前のステップなどで）読み直す前のものかもしれない。今の一覧で引き直す（軽い）
            loras = await relist(loras)
            pos_prompt, neg_prompt, missing = apply_loras(loras)
        if missing and loras is not None and set(missing) - self._loras.retried:
            # Forge が知らない LoRA がある → 手で置いた・入れたばかりかもしれないので、読み直させてから引き直す
            if await self.refresh_loras():
                new = await self.list_loras()
                if new is not None:
                    loras = new
                    pos_prompt, neg_prompt, missing = apply_loras(loras)
                    self._loras.retried.update(missing)  # 読み直しても見つからなかった名前だけ覚える

        seed = params.get("seed")
        if seed is None or seed < 0:
            seed = random.randint(0, 2**32 - 1)

        override: dict = {}
        if forge_ckpt:
            override["sd_model_checkpoint"] = forge_ckpt
        # ClipSkip は設定として残る（生成のあと戻さない）ので、使えるプロファイルでは 1 のときも毎回送る
        if params.get("clip_skip") is not None:
            override["CLIP_stop_at_last_layers"] = int(params["clip_skip"])
        preset = ((profile or {}).get("forge_preset") or "").strip()
        if preset:
            override["forge_preset"] = preset
        # Anima 等で共通プロファイルに設定された VAE / Text Encoder を自動で渡す（SDXL 等は空配列でクリア）
        raw_mods: list[str] = []
        def_vae, def_te = DEFAULT_MODULES.get(preset, ("", ""))
        for item in (
            params.get("vae") or (profile or {}).get("vae") or def_vae,
            params.get("text_encoder") or (profile or {}).get("text_encoder") or def_te,
        ):
            s = str(item or "").strip()
            if s and s not in raw_mods:
                raw_mods.append(s)
        mods_catalog = available_modules if available_modules is not None else (
            await self.list_modules() if raw_mods else []
        )
        # Forge は知らない名前を黙って捨て、Text Encoder なしで読み込もうとして失敗する。VAE / Text Encoder の一覧を
        # 読み直させる API はないので（Forge の画面を開くか、更新ボタンを押したときだけ読み直す）、見えていなければ送る前に伝える
        # 一覧が取れなかったとき（None）は確かめられないので止めない
        if preset in DEFAULT_MODULES and raw_mods:
            def unseen():
                known = {x.get("filename") or x.get("name") for x in mods_catalog or []}
                return [m for m in raw_mods if match_forge_module(m, mods_catalog) not in known]
            if unseen() and available_modules is not None:
                mods_catalog = await self.list_modules()  # 前もって取った一覧が古いかもしれない
            if mods_catalog is not None and (miss := unseen()):
                raise BackendError(tr("server.forge.forgeNeoCannotSeeModule", module=", ".join(miss)), 400)
        override["forge_additional_modules"] = [
            match_forge_module(m, mods_catalog) for m in raw_mods
        ]
        # 参考画像の設定は送るたびにはっきり決める。設定は生成のあとも戻らないので、
        # 一度オンで送ったあと、普通の img2img まで参考画像として扱われないようにする
        ref_key = await self._reference_key(profile)
        if ref_key:
            override[ref_key] = bool(params.get("reference"))
        # 参考画像はプロンプトを変換するときに一緒に渡される。Forge は前回と同じプロンプト・サイズ・入力画像なら
        # 変換をやり直さず使い回す（シードは条件に入らない）ので、シード違いで送り直すと参考画像が渡らず別の絵になる。
        # 参考画像で送るときは使い回しを切り、生成の後片付けで覚えた分も消させる（終わったら _reset_reference で戻す）
        if ref_key and params.get("reference") and await self._cond_cache_on():
            override[COND_CACHE_OPTION] = False

        sampler = to_a1111_sampler(params.get("sampler_name"), self._raw_samplers)
        scheduler = to_a1111_scheduler(params.get("scheduler"), self._raw_schedulers)

        payload: dict = {
            "prompt": pos_prompt,
            "negative_prompt": neg_prompt,
            "seed": seed,
            "steps": params.get("steps") or 25,
            "cfg_scale": params.get("cfg") if params.get("cfg") is not None else 6.0,
            "width": params.get("width") or 1024,
            "height": params.get("height") or 1024,
            "batch_size": params.get("batch_size") or 1,
            "n_iter": 1,
            "save_images": False,
            "send_images": True,
            "do_not_save_samples": True,
            "do_not_save_grid": True,
            "override_settings": override,
            "override_settings_restore_afterwards": False,
        }
        if preset in PRESET_SHIFT:
            payload["distilled_cfg_scale"] = PRESET_SHIFT[preset]
        if sampler:
            payload["sampler_name"] = sampler
        if scheduler:
            payload["scheduler"] = scheduler

        if params.get("spectrum"):
            # 確かめられなかったとき（None）は止めない。本当に無ければ Forge がスクリプト名で断る
            if await self.spectrum_available() is False:
                raise BackendError(tr("server.forge.spectrumScriptMissing"), 400)
            sp_args = spectrum_mod.forge_args(params["spectrum"], payload["steps"])
            if sp_args:
                payload["alwayson_scripts"] = {spectrum_mod.FORGE_SCRIPT: {"args": sp_args}}

        mode = (params.get("mode") or "txt2img").lower()
        endpoint = "/sdapi/v1/txt2img"
        if mode in ("img2img", "inpaint") and input_image_bytes is not None:
            endpoint = "/sdapi/v1/img2img"
            payload["init_images"] = [base64.b64encode(input_image_bytes).decode("ascii")]
            denoise = params.get("denoise")
            payload["denoising_strength"] = max(0.0, min(1.0, float(denoise if denoise is not None else 0.55)))
            payload["resize_mode"] = 0
            if mode == "inpaint" and mask_image_bytes is not None:
                payload["mask"] = base64.b64encode(mask_image_bytes).decode("ascii")
                payload["inpainting_fill"] = 1  # original
                payload["inpaint_full_res"] = False  # クロップ・フェザリング合成はハブ側で統一処理
                payload["mask_blur"] = 0
                payload["inpainting_mask_invert"] = 0

        return endpoint, payload, seed, missing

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
        endpoint, payload, seed, missing = await self._build_payload(
            params,
            profile,
            available_models=available_models,
            available_loras=available_loras,
            available_modules=available_modules,
        )
        job_id = "forge-" + uuid.uuid4().hex[:12]
        self._seq += 1
        saved_params = {**params, "seed": seed}
        register(job_id, self._seq, saved_params, {})
        self._pending.append({"id": job_id, "endpoint": endpoint, "payload": payload, "params": saved_params})
        self._wake.set()
        return {"id": job_id, "seed": seed, "missing": missing}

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

        endpoint, payload, seed, missing = await self._build_payload(
            params,
            profile,
            input_image_bytes=input_image_bytes,
            mask_image_bytes=mask_image_bytes,
            available_models=available_models,
            available_loras=available_loras,
            available_modules=available_modules,
        )
        if cancel_event and cancel_event.is_set():
            raise StepInterrupted()

        async with self._exec_lock:
            if cancel_event and cancel_event.is_set():
                raise StepInterrupted()
            self._step_running = True
            prog_task = asyncio.create_task(self._progress_loop_cb(on_progress, on_preview))
            cancel_task: asyncio.Task | None = None

            async def _watch_cancel():
                await cancel_event.wait()
                try:
                    await self.http.post(f"{self.url()}/sdapi/v1/interrupt", json={}, timeout=10)
                except Exception:
                    pass

            if cancel_event is not None:
                cancel_task = asyncio.create_task(_watch_cancel())

            try:
                timeout = httpx.Timeout(connect=15.0, read=None, write=120.0, pool=15.0)
                r = await self.http.post(f"{self.url()}{endpoint}", json=payload, timeout=timeout)
                if cancel_event and cancel_event.is_set():
                    raise StepInterrupted()
                if r.status_code != 200:
                    raise BackendError(tr("server.forge.forgeNeoError", status_code=r.status_code, detail=_forge_error(r)), 502)
                data = r.json()
                info_obj = {}
                if isinstance(data.get("info"), str):
                    try:
                        info_obj = json.loads(data["info"])
                    except Exception:
                        pass
                elif isinstance(data.get("info"), dict):
                    info_obj = data["info"]

                raw_imgs = data.get("images") or []
                all_seeds = info_obj.get("all_seeds") or []
                out_imgs: list[tuple[bytes, int]] = []
                for idx, b64 in enumerate(raw_imgs):
                    raw = _decode_b64_image(b64)
                    if not raw:
                        continue
                    s = all_seeds[idx] if idx < len(all_seeds) and all_seeds[idx] is not None else (seed + idx)
                    out_imgs.append((raw, int(s)))
                if not out_imgs:
                    raise BackendError(tr("server.forge.forgeNeoReturnedNoImage"), 502)
                return {"images": out_imgs, "seed": seed, "missing": missing}
            except StepInterrupted:
                raise
            except BackendError:
                raise
            except asyncio.CancelledError:
                raise
            except Exception as e:
                if cancel_event and cancel_event.is_set():
                    raise StepInterrupted()
                raise BackendError(tr("server.forge.forgeNeoConnectionError", e=e), 502)
            finally:
                prog_task.cancel()
                if cancel_task:
                    cancel_task.cancel()
                await self._reset_reference(payload)
                self._step_running = False

    async def _reset_reference(self, payload: dict) -> None:
        """参考画像の設定をオンで送ったときは、終わったらオフに戻す（Forge の画面で普通の img2img を使えるように）。
        プロンプト変換結果の使い回しを切って送ったときは、オンに戻す"""
        override = payload.get("override_settings") or {}
        restore = {k: False for k, v in override.items() if k in REFERENCE_OPTION.values() and v}
        if override.get(COND_CACHE_OPTION) is False:
            restore[COND_CACHE_OPTION] = True
        if not restore:
            return
        try:
            await self.http.post(f"{self.url()}/sdapi/v1/options", json=restore, timeout=15)
        except Exception:
            pass  # 戻せなくても、次に Anima で送るときにオフを送るので PrismUI からの生成は困らない

    async def cancel(self, job: dict) -> bool:
        jid = job["id"]
        for i, item in enumerate(self._pending):
            if item["id"] == jid:
                self._pending.pop(i)
                return True
        if self._running_id == jid or job["status"] == "running":
            self._interrupted.add(jid)
            try:
                await self.http.post(f"{self.url()}/sdapi/v1/interrupt", json={}, timeout=10)
            except Exception:
                pass
            return False
        return True

    async def cancel_all(self, jobs: list[dict]) -> list[str]:
        removed = [item["id"] for item in self._pending]
        self._pending.clear()
        if self._running_id:
            self._interrupted.add(self._running_id)
            try:
                await self.http.post(f"{self.url()}/sdapi/v1/interrupt", json={}, timeout=10)
            except Exception:
                pass
        return removed

    async def interrupt_active(self):
        if self._running_id:
            self._interrupted.add(self._running_id)
        await self.http.post(f"{self.url()}/sdapi/v1/interrupt", json={}, timeout=10)

    # ---------- 実行ワーカー & 進捗ポーリング ----------
    async def _progress_loop_cb(self, on_progress=None, on_preview=None):
        last_img = ""
        try:
            while True:
                await asyncio.sleep(PROGRESS_POLL_SEC)
                try:
                    r = await self.http.get(
                        f"{self.url()}/sdapi/v1/progress",
                        params={"skip_current_image": "false"},
                        timeout=5,
                    )
                    if r.status_code != 200:
                        continue
                    d = r.json()
                    st = d.get("state") or {}
                    step = st.get("sampling_step")
                    total = st.get("sampling_steps")
                    if on_progress:
                        if total and total > 0 and step is not None:
                            await on_progress(step, total)
                        elif isinstance(d.get("progress"), (int, float)) and d["progress"] > 0:
                            await on_progress(int(d["progress"] * 100), 100)
                    cur = d.get("current_image") or ""
                    if cur and cur != last_img and on_preview:
                        last_img = cur
                        raw = _decode_b64_image(cur)
                        if raw:
                            await on_preview(raw)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    pass
        except asyncio.CancelledError:
            pass

    async def _progress_loop(self, job_id: str):
        await self._progress_loop_cb(
            on_progress=lambda v, mx: self.hub.on_progress(job_id, v, mx),
            on_preview=lambda raw: self.hub.on_preview(self.id, raw),
        )

    async def _run_one(self, item: dict):
        jid = item["id"]
        async with self._exec_lock:
            self._running_id = jid
            await self.hub.on_job_status(jid, "running")
            prog_task = asyncio.create_task(self._progress_loop(jid))
            result: tuple[str, str | None] | None = None  # 知らせる (状態, エラー)
            try:
                timeout = httpx.Timeout(connect=15.0, read=None, write=120.0, pool=15.0)
                ep = item.get("endpoint") or "/sdapi/v1/txt2img"
                r = await self.http.post(f"{self.url()}{ep}", json=item["payload"], timeout=timeout)
                self.hub.mark_ended(jid)
                if r.status_code != 200:
                    result = ("error", tr("server.forge.forgeNeoError", status_code=r.status_code, detail=_forge_error(r)))
                    return
                data = r.json()
                info_obj = {}
                if isinstance(data.get("info"), str):
                    try:
                        info_obj = json.loads(data["info"])
                    except Exception:
                        pass
                elif isinstance(data.get("info"), dict):
                    info_obj = data["info"]

                if jid in self._interrupted:
                    result = ("interrupted", None)
                    return

                images = data.get("images") or []
                all_seeds = info_obj.get("all_seeds") or []
                errors = []
                for idx, b64 in enumerate(images):
                    raw = _decode_b64_image(b64)
                    if not raw:
                        continue
                    img_params = dict(item["params"])
                    if idx < len(all_seeds) and all_seeds[idx] is not None:
                        img_params["seed"] = all_seeds[idx]
                    elif idx > 0 and img_params.get("seed") is not None:
                        img_params["seed"] = img_params["seed"] + idx
                    try:
                        await self.hub.save_image(jid, raw, img_params)
                    except Exception as e:
                        errors.append(tr("server.common.saveFailed", e=e))

                if not images and not errors:
                    result = ("error", tr("server.forge.forgeNeoReturnedNoImage"))
                    return
                err = " / ".join(errors) if errors else None
                result = ("done", err)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                if jid in self._interrupted:
                    result = ("interrupted", None)
                else:
                    result = ("error", tr("server.forge.forgeNeoConnectionError", e=e))
            finally:
                # 完了を知らせる前に「生成中」を下ろす。知らせのあいだに次のジョブが動き出し、
                # is_busy() を見て一覧の読み直しを見送らないように
                prog_task.cancel()
                self._running_id = None
                self._interrupted.discard(jid)
                if result:
                    try:
                        await self.hub.on_job_done(jid, *result)
                    except Exception as e:
                        print(f"[PrismUI] Forge job completion failed: {e}")

    async def _worker_loop(self):
        while True:
            while not self._pending:
                self._wake.clear()
                await self._wake.wait()
            item = self._pending.pop(0)
            await self._run_one(item)

    def start(self):
        self._worker_task = asyncio.create_task(self._worker_loop())

    async def stop(self):
        if self._worker_task:
            self._worker_task.cancel()
            self._worker_task = None
