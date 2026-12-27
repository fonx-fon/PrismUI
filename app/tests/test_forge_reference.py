import asyncio

from backends.forge import ForgeBackend


class _Resp:
    def __init__(self, data):
        self._data = data
        self.status_code = 200

    def raise_for_status(self):
        pass

    def json(self):
        return self._data


class _Http:
    def __init__(self, options):
        self.options = options
        self.calls = 0

    async def get(self, url, timeout=None):
        self.calls += 1
        return _Resp(self.options)


# Forge に見えている VAE / Text Encoder（Anima の既定と、選んだもの）
MODULES = [{"name": n, "filename": "M:\\x\\" + n} for n in ("qwen_image_vae.safetensors", "qwen_3_06b_base.safetensors", "v.safetensors", "t.safetensors")]


def _backend(options):
    b = ForgeBackend(_Http(options), lambda: "http://forge", hub=None)
    b._raw_samplers = ["Euler"]
    return b


def _override(b, profile, **params):
    _ep, payload, _seed, _missing = asyncio.run(b._build_payload(
        {"positive": "x", "negative": "", **params}, profile,
        input_image_bytes=b"png", available_loras=[], available_modules=MODULES,
    ))
    return payload["override_settings"]


def test_reference_switch_is_sent_every_time_for_anima():
    b = _backend({"anima_do_reference": False})
    anima = {"forge_preset": "anima"}
    assert asyncio.run(b.supports_reference(anima))
    assert _override(b, anima, mode="img2img", reference=True)["anima_do_reference"] is True
    # 普通の生成ではオフを送って戻す（Forge は設定を生成のあとも残すため）
    assert _override(b, anima, mode="img2img")["anima_do_reference"] is False
    # 設定の有無は覚えておく（2 回目は参考画像で送るときに、使い回しの設定を確かめた分）
    assert b.http.calls == 2


def test_no_reference_for_other_profiles_or_old_forge():
    b = _backend({"anima_do_reference": False})
    sdxl = {"forge_preset": "xl"}
    assert not asyncio.run(b.supports_reference(sdxl))
    assert "anima_do_reference" not in _override(b, sdxl, mode="img2img")
    old = _backend({})
    assert not asyncio.run(old.supports_reference({"forge_preset": "anima"}))
    assert "anima_do_reference" not in _override(old, {"forge_preset": "anima"}, mode="img2img")


def test_default_modules_fill_empty_vae_and_text_encoder():
    b = _backend({})
    # 「標準」（空）のままでも Text Encoder を送る（送らないと Forge は TE なしで読み込み、真っ黒になる）
    mods = _override(b, {"forge_preset": "anima", "vae": "", "text_encoder": ""})["forge_additional_modules"]
    assert mods == ["M:\\x\\qwen_image_vae.safetensors", "M:\\x\\qwen_3_06b_base.safetensors"]
    # 選んだものがあればそちらを使う
    mods = _override(b, {"forge_preset": "anima", "vae": "a/v.safetensors", "text_encoder": "t.safetensors"})["forge_additional_modules"]
    assert mods == ["M:\\x\\v.safetensors", "M:\\x\\t.safetensors"]
    # SDXL などは何も足さない（空で送って前の分を外す）
    assert _override(b, {"forge_preset": "xl"})["forge_additional_modules"] == []


def test_reset_reference_after_use():
    posted = []

    class _PostHttp(_Http):
        async def post(self, url, json=None, timeout=None):
            posted.append((url, json))
            return _Resp({})

    b = ForgeBackend(_PostHttp({}), lambda: "http://forge", hub=None)
    asyncio.run(b._reset_reference({"override_settings": {"anima_do_reference": True, "forge_preset": "anima"}}))
    assert posted == [("http://forge/sdapi/v1/options", {"anima_do_reference": False})]
    posted.clear()
    asyncio.run(b._reset_reference({"override_settings": {"anima_do_reference": False}}))
    assert posted == []


def _lora_backend(lists):
    posted = []

    class _LoraHttp(_Http):
        async def get(self, url, timeout=None):
            return _Resp(lists.pop(0) if "loras" in url else {})

        async def post(self, url, json=None, timeout=None):
            posted.append(url)
            return _Resp({})

    return ForgeBackend(_LoraHttp({}), lambda: "http://forge", hub=None), posted


def test_find_lora_does_not_refresh_unless_asked():
    from gen import outpaint
    b, posted = _lora_backend([[{"name": "other"}]])
    assert asyncio.run(b.find_lora(outpaint.is_extend_lora)) is None
    assert posted == []  # 画面の表示や生成のたびに Forge の一覧を読み直さない


def test_find_lora_refresh_reads_list_again():
    from gen import outpaint
    b, posted = _lora_backend([[{"name": "Extend Image (Anima Edit) v1", "alias": "x"}]])
    assert asyncio.run(b.find_lora(outpaint.is_extend_lora, refresh=True)) == "Extend Image (Anima Edit) v1"
    assert posted == ["http://forge/sdapi/v1/refresh-loras"]


def test_find_lora_looks_at_folder_and_alias_only_items():
    from gen import outpaint
    # name にフォルダは入らない。path のフォルダ名（Anima）で見つける
    b, _ = _lora_backend([[{"name": "extend-image", "alias": "Extend BG",
                            "path": r"C:\Forge\models\Lora\Anima\extend-image.safetensors"}]])
    assert asyncio.run(b.find_lora(outpaint.is_extend_lora)) == "extend-image"
    # name がないときは alias を書く
    b, _ = _lora_backend([[{"alias": "Extend Image Anima"}]])
    assert asyncio.run(b.find_lora(outpaint.is_extend_lora)) == "Extend Image Anima"



class _RefreshHttp:
    """/sdapi/v1/loras は lists を、/sdapi/v1/sd-models は models を順に返す（最後の 1 つは何度でも）。
    refresh-loras（posted）と refresh-checkpoints（posted_models）の POST を数える"""

    def __init__(self, lists, *, models=None, busy=False, fail=False, on_post=None):
        self.lists, self.models, self.busy, self.fail, self.on_post = lists, models or [[]], busy, fail, on_post
        self.posted = 0
        self.posted_models = 0
        self.got_models = 0

    async def get(self, url, timeout=None, params=None):
        if url.endswith("/loras"):
            return _Resp(self.lists.pop(0) if len(self.lists) > 1 else self.lists[0])
        if url.endswith("/sd-models"):
            self.got_models += 1
            return _Resp(self.models.pop(0) if len(self.models) > 1 else self.models[0])
        if url.endswith("/progress"):
            return _Resp({"state": {"job_count": 1 if self.busy else 0}})
        return _Resp({})

    async def post(self, url, json=None, timeout=None):
        if url.endswith("/refresh-checkpoints"):
            self.posted_models += 1
        else:
            assert url.endswith("/refresh-loras")
            self.posted += 1
        await asyncio.sleep(0)
        if self.on_post:
            self.on_post()
        if self.fail:
            raise OSError("down")
        return _Resp({})


def _refresh_backend(lists, **kw):
    b = ForgeBackend(_RefreshHttp(lists, **kw), lambda: "http://forge", hub=None)
    b._raw_samplers = ["Euler"]
    return b


def _lora_payload(b, positive, available):
    async def run():
        _ep, payload, _seed, missing = await b._build_payload(
            {"positive": positive, "negative": ""}, {"forge_preset": "xl"},
            available_loras=available, available_modules=[],
        )
        return payload["prompt"], missing
    return asyncio.run(run())


def test_unknown_lora_rereads_and_later_steps_use_current_list():
    # 手で置いた LoRA: 前もって取った一覧にも今の一覧にもない → 読み直させて見つける
    b = _refresh_backend([[{"name": "old"}], [{"name": "old"}, {"name": "new"}]])
    prompt, missing = _lora_payload(b, "<lora:new:0.8>, 1girl", [{"name": "old"}])
    assert "<lora:new:0.8>" in prompt and missing == [] and b.http.posted == 1
    # 2 枚目・後段のステップは、古い一覧を渡されても今の一覧で引き直す（読み直しはしない・外さない）
    prompt, missing = _lora_payload(b, "<lora:new:0.8>, 1girl", [{"name": "old"}])
    assert "<lora:new:0.8>" in prompt and missing == [] and b.http.posted == 1
    assert b._loras.retried == set()


def test_missing_lora_rereads_only_once():
    b = _refresh_backend([[{"name": "a"}]])
    b._loras.interval = 0
    _prompt, missing = _lora_payload(b, "<lora:ghost:1>", [{"name": "a"}])
    assert missing == ["ghost"] and b.http.posted == 1
    _prompt, missing = _lora_payload(b, "<lora:ghost:1>", [{"name": "a"}])
    assert missing == ["ghost"] and b.http.posted == 1  # 生成のたびに読み直させない


def test_failed_reread_is_tried_again_later():
    b = _refresh_backend([[{"name": "a"}]], fail=True)
    b._loras.interval = 0
    _lora_payload(b, "<lora:ghost:1>", [{"name": "a"}])
    assert b._loras.retried == set()  # 読み直せなかった名前は覚えない
    _lora_payload(b, "<lora:ghost:1>", [{"name": "a"}])
    assert b.http.posted == 2


def test_known_lora_does_not_reread():
    b = _refresh_backend([[{"name": "a"}]])
    _prompt, missing = _lora_payload(b, "<lora:a:1>", [{"name": "a"}])
    assert missing == [] and b.http.posted == 0


def test_stale_after_download_rereads_once_before_listing():
    # LoRA を入れたあとは、前もって取った一覧を使わず、読み直させてから取り直す
    b = _refresh_backend([[{"name": "a"}, {"name": "dl"}]])
    b.mark_loras_stale()
    prompt, missing = _lora_payload(b, "<lora:dl:1>, <lora:ghost:1>", [{"name": "a"}])
    assert "<lora:dl:1>" in prompt and missing == ["ghost"]
    assert b.http.posted == 1  # ない LoRA があっても、読み直したばかりなので重ねて送らない
    assert not b.loras_stale


def test_concurrent_refresh_sends_once_and_keeps_new_mark():
    b = _refresh_backend([[]])

    async def run():
        b.mark_loras_stale()
        return await asyncio.gather(b.refresh_loras(), b.refresh_loras())
    # 並んで頼まれても 1 本。送り始めたあとに頼まれた側は、自分のあとの読み直しではないので False（送りもしない）
    assert asyncio.run(run()) == [True, False] and b.http.posted == 1
    # 読み直しのあいだに別の LoRA が入ったら、印は消さない
    b2 = _refresh_backend([[]])
    b2.http.on_post = b2.mark_loras_stale
    b2.mark_loras_stale()
    assert asyncio.run(b2.refresh_loras()) and b2.loras_stale


def test_no_refresh_while_forge_generates():
    b = _refresh_backend([[]], busy=True)
    b.mark_loras_stale()
    assert asyncio.run(b.refresh_loras()) is False and b.http.posted == 0
    assert b.loras_stale  # 印は残し、あとで読み直す


def test_find_lora_uses_current_list_while_forge_generates():
    # 生成中で読み直せなくても、Forge がもう知っている LoRA は見つける
    from gen import outpaint
    b = _refresh_backend([[{"name": "Extend Image (Anima Edit) v1"}]], busy=True)
    assert asyncio.run(b.find_lora(outpaint.is_extend_lora, refresh=True)) == "Extend Image (Anima Edit) v1"
    assert b.http.posted == 0


def _ckpt(rel):
    return {"title": f"{rel} [abc12345]", "model_name": rel.rsplit(".", 1)[0], "filename": f"C:\\forge\\models\\{rel}"}


def test_unknown_checkpoint_rereads_once_and_is_found():
    # 手で置いたチェックポイント: 今の一覧にもない → Forge に読み直させて見つける
    old, new = [_ckpt("a.safetensors")], [_ckpt("a.safetensors"), _ckpt("new.safetensors")]
    b = _refresh_backend([[]], models=[new])
    models = asyncio.run(b.ensure_models(["new.safetensors"], {}, old))
    assert b.resolve_model("new.safetensors", models) and b.http.posted_models == 1
    assert b.http.got_models == 1  # 取ったばかりの一覧なら、読み直す前に取り直さない
    # 本当にないものは 1 回だけ読み直させ、そのあとは読み直さない
    b._models.interval = 0
    asyncio.run(b.ensure_models(["ghost.safetensors"], {}, new))
    asyncio.run(b.ensure_models(["ghost.safetensors"], {}, new))
    assert b.http.posted_models == 2 and b._models.retried == {"ghost.safetensors"}


def test_known_checkpoint_does_not_reread():
    old = [_ckpt("a.safetensors")]
    b = _refresh_backend([[]], models=[old])
    assert asyncio.run(b.ensure_models(["a.safetensors"], {}, old)) is old
    assert b.http.posted_models == 0


def test_checkpoint_stale_after_download_is_used_in_payload():
    # チェックポイントを入れたあとは、前もって取った一覧を使わず、読み直させてから取り直す
    old, new = [_ckpt("a.safetensors")], [_ckpt("a.safetensors"), _ckpt("dl.safetensors")]
    b = _refresh_backend([[]], models=[new])
    b.mark_models_stale()

    async def run():
        _ep, payload, _seed, _missing = await b._build_payload(
            {"positive": "x", "negative": "", "checkpoint": "dl.safetensors"}, {"forge_preset": "xl"},
            available_models=old, available_loras=[], available_modules=[],
        )
        return payload["override_settings"]["sd_model_checkpoint"]
    assert asyncio.run(run()) == "dl.safetensors [abc12345]"
    assert b.http.posted_models == 1 and b.http.posted == 0 and not b.models_stale


def test_checkpoint_refresh_waits_while_forge_generates():
    b = _refresh_backend([[]], busy=True)
    b.mark_models_stale()
    assert asyncio.run(b.refresh_models()) is False and b.http.posted_models == 0
    assert b.models_stale



def test_skipped_refresh_does_not_remember_missing_names():
    # 読み直したばかりで送らなかったときは、見つからない名前を覚えない（あとで読み直せば見つかるかもしれない）
    a = [_ckpt("a.safetensors")]
    b = _refresh_backend([[]], models=[a])
    assert asyncio.run(b.refresh_models()) and b.http.posted_models == 1
    asyncio.run(b.ensure_models(["new.safetensors"], {}, a))
    assert b.http.posted_models == 1 and b._models.retried == set()
    b._models.interval = 0  # 間隔があいたら読み直す
    asyncio.run(b.ensure_models(["new.safetensors"], {}, a))
    assert b.http.posted_models == 2 and b._models.retried == {"new.safetensors"}


def test_failed_relist_after_refresh_does_not_remember_missing_names():
    a = [_ckpt("a.safetensors")]
    b = _refresh_backend([[]], models=[{}])  # 読み直したあとの一覧が取れない
    assert asyncio.run(b.ensure_models(["new.safetensors"], {}, a)) is a
    assert b.http.posted_models == 1 and b._models.retried == set()


def test_list_waits_while_refreshing():
    # 読み直しの途中は一覧を取らない（Forge は一覧を空にしてから作り直す）
    b = _refresh_backend([[]], models=[[_ckpt("a.safetensors")]])

    async def run():
        await b._models.lock.acquire()
        t = asyncio.create_task(b.list_models({}))
        await asyncio.sleep(0.01)
        got_while_locked = b.http.got_models
        b._models.lock.release()
        await t
        return got_while_locked
    assert asyncio.run(run()) == 0 and b.http.got_models == 1


def test_base_ensure_models_accepts_prefetched():
    from backends.base import Backend
    models = [{"name": "x"}]
    assert asyncio.run(Backend.ensure_models(None, ["a"], {}, models, prefetched=True)) is models


def test_job_is_not_running_when_completion_is_announced():
    # 完了を知らせるときには「生成中」を下ろしておく（知らせのあいだに動き出す次のジョブが、読み直しを見送らないように）
    seen = []

    class _Hub:
        async def on_job_status(self, jid, status):
            pass

        def mark_ended(self, jid):
            pass

        async def on_job_done(self, jid, status, err=None):
            seen.append((status, b._running_id))

    class _JobHttp(_Http):
        async def post(self, url, json=None, timeout=None):
            return _Resp({"images": [], "info": "{}"})

    b = ForgeBackend(_JobHttp({}), lambda: "http://forge", hub=_Hub())
    b._progress_loop = lambda jid: asyncio.sleep(0)
    asyncio.run(b._run_one({"id": "j1", "payload": {}, "params": {}}))
    assert seen == [("error", None)]
