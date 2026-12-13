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


def _backend(options):
    b = ForgeBackend(_Http(options), lambda: "http://forge", hub=None)
    b._raw_samplers = ["Euler"]
    return b


def _override(b, profile, **params):
    _ep, payload, _seed, _missing = asyncio.run(b._build_payload(
        {"positive": "x", "negative": "", **params}, profile,
        input_image_bytes=b"png", available_loras=[], available_modules=[],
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
    assert mods == ["qwen_image_vae.safetensors", "qwen_3_06b_base.safetensors"]
    # 選んだものがあればそちらを使う
    mods = _override(b, {"forge_preset": "anima", "vae": "a/v.safetensors", "text_encoder": "t.safetensors"})["forge_additional_modules"]
    assert mods == ["a/v.safetensors", "t.safetensors"]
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


def _lora_payload(b, positive, available):
    _ep, payload, _seed, missing = asyncio.run(b._build_payload(
        {"positive": positive, "negative": ""}, {"forge_preset": "xl"},
        available_loras=available, available_modules=[],
    ))
    return payload["prompt"], missing


def test_unknown_lora_makes_forge_reread_once():
    # 生成の前に取った一覧にない LoRA → Forge に読み直させてから引き直す（置いたばかりの LoRA が外れない）
    b, posted = _lora_backend([[{"name": "new"}], [{"name": "new"}]])
    b._raw_samplers = ["Euler"]
    prompt, missing = _lora_payload(b, "<lora:new:0.8>, 1girl", [{"name": "old"}])
    assert "<lora:new:0.8>" in prompt and missing == []
    assert posted == ["http://forge/sdapi/v1/refresh-loras"]
    # 本当にない LoRA で、生成のたびに読み直させない（1 回だけ）
    _prompt, missing = _lora_payload(b, "<lora:ghost:1>", [{"name": "new"}])
    assert missing == ["ghost"] and len(posted) == 2
    _prompt, missing = _lora_payload(b, "<lora:ghost:1>", [{"name": "new"}])
    assert missing == ["ghost"] and len(posted) == 2


def test_known_lora_does_not_reread():
    b, posted = _lora_backend([])
    b._raw_samplers = ["Euler"]
    prompt, missing = _lora_payload(b, "<lora:a:1>", [{"name": "a"}])
    assert missing == [] and posted == []


def test_stale_after_download_rereads_before_listing():
    # LoRA を入れたあとは、前もって取った一覧を使わず、読み直させてから取り直す
    b, posted = _lora_backend([[{"name": "a"}, {"name": "dl"}]])
    b._raw_samplers = ["Euler"]
    b.mark_loras_stale()
    prompt, missing = _lora_payload(b, "<lora:dl:1>", [{"name": "a"}])
    assert "<lora:dl:1>" in prompt and missing == []
    assert posted == ["http://forge/sdapi/v1/refresh-loras"]
    assert b._loras_stale is False
