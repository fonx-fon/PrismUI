"""ハブ全体で共有するオブジェクト（HTTP クライアント・キュー・バックエンド・ギャラリー・台帳・ダウンローダー）と、
それらをまたぐ処理。ルートはここから import して使う"""
import asyncio
import re
import shutil
import time
from pathlib import Path

import httpx
from fastapi import HTTPException
from fastapi.concurrency import run_in_threadpool

import civdl
import modelmgr
import promptexpand as pexp
from backends import ComfyBackend, ForgeBackend
from gallery import Gallery
from inputs import InputStore
from jobs import Hub
from modelscan import estimate_model_bytes, scan_items
from settings import (
    BASE,
    CFG,
    MODEL_REG_PATH,
    TEMP_THUMB_DIR,
    active_profile_id,
    adetailer_dirs,
    civitai_api_key,
    comfy_url,
    forge_url,
    llm_enabled,
    ollama,
    output_root,
    pstore,
    sam_dirs,
    temp_root,
)
from i18n import tr

pexp.ensure_starter(pstore())

http = httpx.AsyncClient(timeout=60)
hub = Hub(output_root, BASE / ".cache" / "jobs.json", temp_root)
comfy_backend = ComfyBackend(http, comfy_url, hub, BASE / "workflows")
forge_backend = ForgeBackend(http, forge_url, hub)
hub.register_backend(comfy_backend)
hub.register_backend(forge_backend)


async def unload_ollama_models() -> list[str]:
    if not ollama():
        return []
    r = await http.get(f"{ollama()}/api/ps", timeout=5)
    r.raise_for_status()
    names = [m["name"] for m in r.json().get("models", []) if m.get("name")]
    for n in names:
        await http.post(f"{ollama()}/api/generate", json={"model": n, "keep_alive": 0}, timeout=15)
    return names


hub.vram_cfg_fn = lambda: {
    "enabled": bool(CFG.get("auto_vram", False)),
    "ollama": bool(CFG.get("auto_vram_ollama", True)) and llm_enabled(),
    "margin_gb": float(CFG.get("auto_vram_margin_gb", 2.0)),
}
hub.free_ollama_fn = unload_ollama_models

input_store = InputStore(BASE / ".cache" / "inputs")


hub.input_store = input_store
hub.adetailer_dirs_fn = adetailer_dirs
hub.sam_dirs_fn = sam_dirs
hub.estimate_bytes_fn = estimate_model_bytes
hub.prompt_store_fn = pstore

gallery = Gallery(output_root, temp_root, BASE / ".cache" / "gallery.json")
hub.on_saved = gallery.invalidate


def active_backend_id() -> str:
    bid = CFG.get("backend") or "comfy"
    return bid if bid in hub.backends else "comfy"


def get_backend(bid: str | None = None):
    key = bid or active_backend_id()
    b = hub.backends.get(key)
    if not b:
        raise HTTPException(400, tr("server.common.unknownBackend", name=key))
    return b

def _clear_temp_thumbs():
    shutil.rmtree(TEMP_THUMB_DIR, ignore_errors=True)


def cleanup_temp_all() -> int:
    deleted = gallery.clear_temp()
    _clear_temp_thumbs()
    return deleted


def startup_cleanup():
    """起動時：前回の一時保存画像を片付け（削除 or ボツ箱へ）、期限を過ぎたボツを消す"""
    try:
        if CFG.get("temp_on_start") == "trash":
            n = gallery.temp_to_trash()
            _clear_temp_thumbs()
            if n:
                print(f"[PrismUI] Moved {n} temporary images to rejects")
        else:
            cleanup_temp_all()
    except Exception as e:
        print(f"[PrismUI] Failed to clean up temporary images: {e}")
    purge_trash()


def purge_trash() -> int:
    days = int(CFG.get("trash_keep_days", 0) or 0)
    if days <= 0:
        return 0
    try:
        n = gallery.purge_trash(days)
    except Exception as e:
        print(f"[PrismUI] Auto-delete of rejects failed: {e}")
        return 0
    if n:
        print(f"[PrismUI] Deleted {n} images older than {days} days from rejects")
    return n


async def trash_purge_loop():
    while True:
        await asyncio.sleep(6 * 3600)
        await run_in_threadpool(purge_trash)


model_registry = modelmgr.ModelRegistry(MODEL_REG_PATH)


def configured_model_roots() -> list[dict]:
    """設定されている全モデルフォルダを (kind, 実パス) で重複統合して返す"""
    merged: dict[tuple[str, str], dict] = {}
    order: list[tuple[str, str]] = []
    for pid, prof in CFG["profiles"].items():
        for kind, key in (("ckpt", "checkpoint_dir"), ("lora", "lora_dir"), ("vae", "vae_dir"), ("te", "text_encoder_dir")):
            raw = (prof.get(key) or "").strip()
            if not raw:
                continue
            try:
                norm = str(Path(raw).resolve()).lower().rstrip("\\/")
            except OSError:
                norm = raw.lower().rstrip("\\/")
            k = (kind, norm)
            if k not in merged:
                merged[k] = {
                    "kind": kind,
                    "root": raw,
                    "root_label": modelmgr.make_root_label(raw),
                    "profiles": [pid],
                }
                order.append(k)
            elif pid not in merged[k]["profiles"]:
                merged[k]["profiles"].append(pid)
    return [merged[k] for k in order]


def _on_download_done(task):
    invalidate_ckpt_map()  # ギャラリーの「この設定を使う」用のモデル対応表を読み直させる
    try:
        kind = task.get("kind") or ""
        pid = task.get("profile") or ""
        dest = Path(task.get("dest") or "")
        if not (kind and dest.is_file()):
            return
        roots = configured_model_roots()
        dest_res = dest.resolve()
        for spec in roots:
            if spec["kind"] != kind:
                continue
            rpath = Path(spec["root"]).resolve()
            if rpath in dest_res.parents:
                rel = dest_res.relative_to(rpath).as_posix()
                sha = ((task.get("_info") or {}).get("Hashes") or {}).get("SHA256") or ""
                model_registry.upsert_single(
                    kind=kind,
                    root=Path(spec["root"]),
                    rel=rel,
                    profiles=spec["profiles"] or ([pid] if pid else []),
                    root_label=spec["root_label"],
                    sha256=sha.lower() or None,
                )
                break
    except Exception:
        pass


# ---------- ギャラリーの「この設定を使う」用：モデル名 → チェックポイントの対応表 ----------
_ckpt_map = {"t": 0.0, "map": {}}


def ckpt_by_model():
    """パラメータの Model（ファイル名だけ）→ (プロファイルID, チェックポイント相対パス)"""
    if time.time() - _ckpt_map["t"] > 30:
        m = {}
        cur_pid = active_profile_id()
        order = [cur_pid] + [k for k in CFG["profiles"] if k != cur_pid]
        for pid in order:
            items, _ = scan_items("checkpoint_dir", pid)
            for it in items:
                stem = re.sub(r"\.(safetensors|ckpt|pt)$", "", it["name"].split("/")[-1], flags=re.I).lower()
                m.setdefault(stem, (pid, it["name"]))
        _ckpt_map.update(t=time.time(), map=m)
    return _ckpt_map["map"]


def with_ckpt(item):
    """画面の「この設定を使う」でそのまま使えるように checkpoint と profile を足す"""
    p = item["params"]
    hit = ckpt_by_model().get((p.get("model") or "").lower())
    item["params"] = {
        **p,
        "checkpoint": hit[1] if hit else None,
        "profile": hit[0] if hit else p.get("profile"),
    }
    return item


def invalidate_ckpt_map():
    """モデルの追加・削除・フォルダ変更のあとに呼ぶ（次の参照で対応表を作り直す）"""
    _ckpt_map["t"] = 0.0


downloader = civdl.Downloader(hub.broadcast, lambda: civitai_api_key() or None,
                              BASE / ".cache" / "downloads.json", on_done=_on_download_done)
