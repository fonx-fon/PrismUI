"""I2I / Inpaint / After Detailer 用の入力画像・マスク一時ストア。

ブラウザやギャラリーから渡された元画像・マスク画像を .cache/inputs/<id>.png へ保存し、
生成キューや WebSocket には巨大な Base64 ではなく短い ID だけを流す。
"""
import io
import re
import time
import uuid
from pathlib import Path

from PIL import Image, ImageOps
from core.i18n import tr

ID_RE = re.compile(r"^[a-zA-Z0-9_-]{4,64}$")


def _normalize_mask(im: Image.Image) -> Image.Image:
    """マスク画像を 8bit グレースケール（白=255 が描き直し領域）へ揃える。"""
    if im.mode in ("RGBA", "LA"):
        # RGB がほぼ黒で alpha チャンネルにだけ描画されているケースにも対応
        rgb = im.convert("RGB")
        luma = rgb.convert("L")
        lo, hi = luma.getextrema()
        if hi == 0:
            return im.getchannel("A").convert("L")
        return luma
    return im.convert("L")


class InputStore:
    def __init__(self, root: Path):
        self.root = Path(root)

    def _ensure_dir(self):
        self.root.mkdir(parents=True, exist_ok=True)

    def get_path(self, input_id: str | None) -> Path | None:
        if not input_id or not ID_RE.fullmatch(input_id):
            return None
        p = (self.root / f"{input_id}.png").resolve()
        root_r = self.root.resolve()
        if root_r not in p.parents or not p.is_file():
            return None
        return p

    def save_bytes(self, raw: bytes, *, prefix: str = "inp", as_mask: bool = False) -> dict:
        self._ensure_dir()
        with Image.open(io.BytesIO(raw)) as im:
            im = ImageOps.exif_transpose(im)
            if as_mask:
                out_im = _normalize_mask(im)
            else:
                out_im = im.convert("RGB")
            w, h = out_im.size
            fid = f"{prefix}-{uuid.uuid4().hex[:12]}"
            dst = self.root / f"{fid}.png"
            out_im.save(dst, format="PNG")
        return {"id": fid, "url": f"/api/inputs/{fid}", "width": w, "height": h}

    def save_image(self, im: Image.Image, *, prefix: str = "inp", as_mask: bool = False) -> dict:
        self._ensure_dir()
        out_im = _normalize_mask(im) if as_mask else im.convert("RGB")
        w, h = out_im.size
        fid = f"{prefix}-{uuid.uuid4().hex[:12]}"
        dst = self.root / f"{fid}.png"
        out_im.save(dst, format="PNG")
        return {"id": fid, "url": f"/api/inputs/{fid}", "width": w, "height": h}

    def save_from_path(self, src: Path, *, prefix: str = "inp", as_mask: bool = False) -> dict:
        if not src.is_file():
            raise FileNotFoundError(str(src))
        return self.save_bytes(src.read_bytes(), prefix=prefix, as_mask=as_mask)

    def load_bytes(self, input_id: str) -> bytes:
        p = self.get_path(input_id)
        if not p:
            raise FileNotFoundError(tr("server.inputs.inputImageNotFound", input_id=input_id))
        return p.read_bytes()

    def load_image(self, input_id: str) -> Image.Image:
        p = self.get_path(input_id)
        if not p:
            raise FileNotFoundError(tr("server.inputs.inputImageNotFound", input_id=input_id))
        with Image.open(p) as im:
            return im.copy()

    def cleanup(self, keep_ids: set[str] | None = None, max_files: int = 120, max_age_sec: float = 86400 * 3) -> int:
        if not self.root.is_dir():
            return 0
        keep = keep_ids or set()
        now = time.time()
        files = []
        for p in self.root.glob("*.png"):
            if not p.is_file():
                continue
            try:
                st = p.stat()
                files.append((st.st_mtime, p))
            except OSError:
                continue
        files.sort(key=lambda x: x[0], reverse=True)
        removed = 0
        for idx, (mtime, p) in enumerate(files):
            if p.stem in keep:
                continue
            if idx >= max_files or (now - mtime) > max_age_sec:
                try:
                    p.unlink()
                    removed += 1
                except OSError:
                    pass
        return removed
