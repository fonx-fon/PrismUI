"""画像生成バックエンドの共通インターフェース。"""
from abc import ABC, abstractmethod
from collections.abc import Callable


class BackendError(Exception):
    """バックエンド側への問い合わせ・投入時のエラー（HTTP ステータス付き）"""

    def __init__(self, message: str, status_code: int = 502):
        super().__init__(message)
        self.status_code = status_code


class StepInterrupted(Exception):
    """パイプラインのサブステップがユーザーによって中断された"""


class Backend(ABC):
    id: str = ""
    label: str = ""
    # inpaint のマスクの濃淡を「描き直す強さ」として使えないバックエンドは True（白黒として扱われる）
    binary_inpaint_mask: bool = False

    async def supports_reference(self, profile: dict) -> bool:
        """入力画像を「参考」としてモデルに見せる生成（Anima Edit など）ができるか。params の reference=True で使う"""
        return False

    async def find_lora(self, match, *, refresh: bool = False) -> str | None:
        """match(名前) が真になる LoRA の、プロンプトに書く名前。見つからなければ None。
        refresh なら、先にバックエンドの LoRA 一覧を読み直させる（入れた・消したあと。重いので頼まれたときだけ）"""
        return None

    def __init__(self, http, url_fn: Callable[[], str], hub):
        self.http = http
        self.url_fn = url_fn
        self.hub = hub

    def url(self) -> str:
        return (self.url_fn() or "").rstrip("/")

    def capabilities(self) -> dict:
        return {}

    @abstractmethod
    async def status(self) -> dict:
        """{"ok": bool, "vram_total": int|None, "vram_free": int|None, "vram_used_self": int|None, "error": str|None}"""

    async def is_busy(self) -> bool:
        """外部UIからの直接実行を含め、バックエンドが生成中かどうか"""
        return False

    @abstractmethod
    async def free_memory(self) -> dict:
        """VRAM解放"""

    @abstractmethod
    async def options(self) -> dict:
        """{"samplers": [...], "schedulers": [...]}（共通正規化名）"""

    @abstractmethod
    async def list_models(self, profile: dict):
        """バックエンド側で見えているモデル一覧（接続不可時は None）"""

    @abstractmethod
    def resolve_model(self, rel: str, backend_models) -> str | None:
        """ローカルの相対パスをバックエンド側モデル名へ変換"""

    async def ensure_models(self, rels, profile: dict, models, *, prefetched: bool = False):
        """rels のどれかが models に見つからないとき、バックエンドに読み直させた一覧を返す。
        自分で読み直すバックエンド（ComfyUI）では何もしない"""
        return models

    @property
    def models_stale(self) -> bool:
        """チェックポイントを入れた・消したあと、まだバックエンドに読み直させていない（自分で読み直すバックエンドは常に False）"""
        return False

    def mark_loras_stale(self):
        """LoRA を入れた・消したあとに呼ぶ。自分で読み直すバックエンドでは何もしない"""

    def mark_models_stale(self):
        """チェックポイントを入れた・消したあとに呼ぶ。自分で読み直すバックエンドでは何もしない"""

    @abstractmethod
    async def list_loras(self):
        """バックエンド側で見えている LoRA 一覧"""

    async def list_modules(self) -> list[dict] | None:
        """追加モジュール（VAE / TextEncoder 等）一覧。未対応バックエンドは空"""
        return []

    async def list_components(self) -> dict:
        """VAE / Text Encoder 候補一覧 {"vaes": [...], "text_encoders": [...]}"""
        return {"vaes": [], "text_encoders": []}

    async def list_upscalers(self) -> list[str]:
        """バックエンド側で利用可能な超解像モデル一覧（接続不可・未対応時は空）"""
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
        """超解像モデルで画像を拡大し、指定サイズへ整えた PNG バイト列を返す"""
        raise BackendError(f"{self.label}: upscale_image is not supported", 400)

    @abstractmethod
    async def submit(
        self,
        params: dict,
        profile: dict,
        register: Callable[[str, int, dict, dict], None],
        *,
        available_models=None,
        available_loras=None,
        available_modules=None,
    ) -> dict:
        """1件の生成ジョブを投入し、{"id", "seed", "missing"} を返す。

        register(job_id, number, saved_params, meta) はジョブ登録コールバック。
        """

    @abstractmethod
    async def cancel(self, job: dict) -> bool:
        """1件のジョブをキャンセル／中断する。即座に消せた場合は True（中断要求を送っただけなら False）"""

    @abstractmethod
    async def cancel_all(self, jobs: list[dict]) -> list[str]:
        """複数ジョブをキャンセル／中断する。即座に消せた job_id の一覧を返す"""

    @abstractmethod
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
        """1 ステップ分の生成を完了まで実行し、{"images": [(raw_bytes, seed), ...], "seed": int, "missing": list[str]} を返す"""

    def start(self):
        pass

    async def stop(self):
        pass

    async def reconnect(self, wait: float = 0):
        pass
