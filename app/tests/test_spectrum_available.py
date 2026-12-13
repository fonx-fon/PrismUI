import asyncio

import httpx

from gen import spectrum
from backends.comfy import ComfyBackend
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
    """data を返す。data が例外なら投げる（起動中・時間切れの代わり）"""
    def __init__(self, data):
        self.data = data

    async def get(self, url, timeout=None):
        if isinstance(self.data, Exception):
            raise self.data
        return _Resp(self.data)


def _comfy(data):
    return ComfyBackend(_Http(data), lambda: "http://comfy", hub=None, workflows_dirs=())


def _forge(data):
    return ForgeBackend(_Http(data), lambda: "http://forge", hub=None)


NEED = ("model", "w", "m", "lam", "window_size", "flex_window", "warmup_steps", "stop_caching_step", "steps")


def test_comfy_installed():
    info = {spectrum.COMFY_NODE: {"input": {"required": {k: None for k in NEED}}}}
    assert asyncio.run(_comfy(info).spectrum_available()) is True


def test_comfy_missing_node_is_false():
    # 知らないノード名には {} が返る
    assert asyncio.run(_comfy({}).spectrum_available()) is False


def test_comfy_unreachable_is_unknown():
    assert asyncio.run(_comfy(httpx.ConnectError("down")).spectrum_available()) is None
    assert asyncio.run(_comfy(httpx.ReadTimeout("busy")).spectrum_available()) is None


def test_forge_installed_and_missing():
    assert asyncio.run(_forge({"txt2img": [spectrum.FORGE_SCRIPT]}).spectrum_available()) is True
    assert asyncio.run(_forge({"txt2img": ["other"]}).spectrum_available()) is False


def test_forge_unreachable_is_unknown():
    assert asyncio.run(_forge(httpx.ReadTimeout("busy")).spectrum_available()) is None


def test_comfy_broken_inputs_is_false():
    # required が辞書でない（壊れた応答）ときも例外にせず「入っていない」
    info = {spectrum.COMFY_NODE: {"input": {"required": None}}}
    assert asyncio.run(_comfy(info).spectrum_available()) is False
