"""複数のモジュールで使う小さな共通処理（パス検証・安全な保存・エクスプローラー表示・サムネイル配信）"""
import json
import os
import subprocess
import zlib
from pathlib import Path

from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse

IMG_EXT = (".png", ".jpg", ".jpeg", ".webp", ".gif")
THUMB_SIZE = (360, 540)


# ---------- パス ----------
def safe_join(root: str | Path, rel: str, *, allow_root: bool = False) -> Path | None:
    """root 配下の rel を解決して返す。root の外を指す（../ など）ときは None。
    allow_root=True なら rel が空や "." で root 自身を指すことも許す。存在するかは確かめない"""
    r = Path(root).resolve()
    p = (r / rel).resolve() if rel else r
    if r in p.parents or (allow_root and p == r):
        return p
    return None


def safe_image(root: str | Path, rel: str) -> Path | None:
    """root 配下にある実在の画像ファイルなら返す（サムネイル・プレビュー用）"""
    p = safe_join(root, rel)
    if p and p.is_file() and p.suffix.lower() in IMG_EXT:
        return p
    return None


# ---------- 保存（書きかけで落ちても元のファイルを壊さない） ----------
def atomic_write_text(path: str | Path, text: str) -> None:
    """一時ファイルに書いてから置き換える"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def atomic_write_json(path: str | Path, data, *, indent: int | None = 2) -> None:
    """JSON を安全に保存する（日本語はそのまま・末尾改行あり）"""
    atomic_write_text(path, json.dumps(data, ensure_ascii=False, indent=indent) + "\n")


# ---------- エクスプローラー ----------
def reveal_in_explorer(path: str | Path) -> bool:
    """ファイルなら選んだ状態で、フォルダならそのフォルダを開く。
    どちらも無ければ親フォルダを開く。親も無ければ False"""
    p = Path(path)
    if p.is_file():
        subprocess.Popen(["explorer", f"/select,{p}"])
    elif p.is_dir():
        subprocess.Popen(["explorer", str(p)])
    elif p.parent.is_dir():
        subprocess.Popen(["explorer", str(p.parent)])
    else:
        return False
    return True


# ---------- サムネイル ----------
def make_thumb(src: Path, dst: Path) -> None:
    from PIL import Image

    with Image.open(src) as im:
        im = im.convert("RGB")
        im.thumbnail(THUMB_SIZE)
        dst.parent.mkdir(parents=True, exist_ok=True)
        im.save(dst, "JPEG", quality=85)


async def serve_thumb(src: Path, key: str, cache_dir: Path, *, cache_control: str = "max-age=604800") -> FileResponse:
    """src の縮小版を cache_dir にキャッシュして返す。key は元画像を区別する文字列
    （更新日時もファイル名に入るので、元画像が変われば作り直される）。縮小に失敗したら原寸を返す"""
    key = key.replace(":", "_")
    dst = cache_dir / f"{zlib.crc32(key.encode()):08x}-{int(src.stat().st_mtime)}.jpg"
    if not dst.exists():
        try:
            await run_in_threadpool(make_thumb, src, dst)
        except Exception:
            return FileResponse(src)
    return FileResponse(dst, headers={"Cache-Control": cache_control})
