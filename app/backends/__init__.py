"""バックエンドアダプタ群（ComfyUI / Forge Neo）。"""
from backends.base import Backend, BackendError, StepInterrupted
from backends.comfy import ComfyBackend
from backends.forge import ForgeBackend

__all__ = ["Backend", "BackendError", "StepInterrupted", "ComfyBackend", "ForgeBackend"]
