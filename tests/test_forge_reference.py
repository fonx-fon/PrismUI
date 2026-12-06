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
    assert b.http.calls == 1  # 設定の有無は覚えておく


def test_no_reference_for_other_profiles_or_old_forge():
    b = _backend({"anima_do_reference": False})
    sdxl = {"forge_preset": "xl"}
    assert not asyncio.run(b.supports_reference(sdxl))
    assert "anima_do_reference" not in _override(b, sdxl, mode="img2img")
    old = _backend({})
    assert not asyncio.run(old.supports_reference({"forge_preset": "anima"}))
    assert "anima_do_reference" not in _override(old, {"forge_preset": "anima"}, mode="img2img")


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


def test_find_lora_refreshes_once_when_missing():
    lists = [[{"name": "other"}], [{"name": "Extend Image (Anima Edit) v1", "alias": "x"}]]
    posted = []

    class _LoraHttp(_Http):
        async def get(self, url, timeout=None):
            return _Resp(lists.pop(0) if "loras" in url else {})

        async def post(self, url, json=None, timeout=None):
            posted.append(url)
            return _Resp({})

    b = ForgeBackend(_LoraHttp({}), lambda: "http://forge", hub=None)
    import outpaint
    assert asyncio.run(b.find_lora(outpaint.is_extend_lora)) == "Extend Image (Anima Edit) v1"
    assert posted == ["http://forge/sdapi/v1/refresh-loras"]
