"""customUI hub — ComfyUI / Forge Neo と Ollama をまとめて扱う自作画面のサーバー"""
import asyncio
import base64
import json
import mimetypes
import os
import random
import re
import shutil
import subprocess
import time
import zlib
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import uvicorn
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import civdl
import llm
import detector
import modelinfo
import modelmgr
import organize
import promptexpand as pexp
import tagdb
import vram
from backends import BackendError, ComfyBackend, ForgeBackend
from gallery import Gallery, is_safe_temp_dir
from inputs import InputStore
from jobs import Hub, model_sig

BASE = Path(__file__).parent
USERDATA_DIR = BASE / "userdata"
USERDATA_DIR.mkdir(parents=True, exist_ok=True)
CFG_PATH = USERDATA_DIR / "config.json"
CFG_EXAMPLE_PATH = BASE / "config.example.json"
DICT_PATH = USERDATA_DIR / "prompt_dict.json"
PRESET_PATH = USERDATA_DIR / "presets.json"
MODEL_REG_PATH = USERDATA_DIR / "models_registry.json"
MODEL_EXT = (".safetensors", ".ckpt", ".pt")
IMG_EXT = (".png", ".jpg", ".jpeg", ".webp", ".gif")
KIND_DIR = {"ckpt": "checkpoint_dir", "lora": "lora_dir", "vae": "vae_dir", "te": "text_encoder_dir"}
THUMB_DIR = BASE / ".cache" / "thumbs"
TEMP_THUMB_DIR = BASE / ".cache" / "thumbs_temp"
DEFAULT_FORGE = "http://127.0.0.1:7860"
PROFILE_DEFS = {
    "sdxl": {
        "label": "SDXL",
        "comfy_workflow": "txt2img",
        "forge_preset": "xl",
        "needs_components": False,
        "default_vae": "",
        "default_text_encoder": "",
        # プロファイルを初めて使うときの生成設定（以後は最後に使った値を画面側で覚える）
        "gen_defaults": {"sampler": "euler_ancestral", "scheduler": "normal", "cfg": 6, "steps": 25},
    },
    "anima": {
        "label": "Anima",
        "comfy_workflow": "anima",
        "forge_preset": "anima",
        "needs_components": True,
        "default_vae": "qwen_image_vae.safetensors",
        "default_text_encoder": "qwen_3_06b_base.safetensors",
        "gen_defaults": {"sampler": "er_sde", "scheduler": "simple", "cfg": 4, "steps": 28},
    },
}


def _models_sibling(path: str, name: str) -> str:
    """…\\Models\\StableDiffusion\\SDXL のようなパスから、同じ Models の下の <name> フォルダを推測する（StabilityMatrix の並び）"""
    p = Path(path) if path else None
    while p is not None and p.name and p.name.lower() != "models":
        p = p.parent if p.parent != p else None
    return str(p / name) if p is not None and p.name else ""


def _clamp_int(v, default: int, lo: int, hi: int) -> int:
    try:
        return max(lo, min(int(v), hi))
    except (TypeError, ValueError):
        return default


def _tag_profile_cfg(src: dict) -> dict:
    """プロファイルごとのタグ補完の設定（確定時の書き方）。ON/OFF は画面側のボタン"""
    st = src.get("tag_style") if isinstance(src.get("tag_style"), dict) else {}
    return {
        "tag_style": {"underscore": bool(st.get("underscore", False)), "escape": bool(st.get("escape", True))},
    }


def _normalize_cfg(cfg: dict) -> dict:
    """旧形式 config.json との後方互換を保ちつつ、バックエンド・固定プロファイル（SDXL / Anima）を整える"""
    cfg.setdefault("comfy", "http://127.0.0.1:8188")
    cfg.setdefault("forge", DEFAULT_FORGE)
    cfg.setdefault("ollama", "http://127.0.0.1:11434")
    cfg.setdefault("host", "127.0.0.1")
    cfg.setdefault("port", 7861)
    cfg.setdefault("output_dir", "")
    cfg.setdefault("temp_dir", "")
    cfg.setdefault("wildcards_dir", "")
    cfg.setdefault("adetailer_dir", "")
    cfg.setdefault("civitai_api_key", "")
    if cfg.get("backend") not in ("comfy", "forge"):
        cfg["backend"] = "comfy"
    cfg["auto_vram"] = bool(cfg.get("auto_vram", False))
    cfg["trash_keep_days"] = _clamp_int(cfg.get("trash_keep_days"), 0, 0, 3650)
    if cfg.get("temp_on_start") not in ("delete", "trash"):
        cfg["temp_on_start"] = "delete"
    cfg["auto_vram_ollama"] = bool(cfg.get("auto_vram_ollama", True))
    try:
        margin = float(cfg.get("auto_vram_margin_gb", 2.0))
    except (TypeError, ValueError):
        margin = 2.0
    cfg["auto_vram_margin_gb"] = round(max(0.0, min(margin, 32.0)), 2)
    # Danbooru タグ補完（全体の設定）
    cfg.pop("tag_db", None)  # 旧設定（DB のパス）。今は使わない
    cfg["tag_min_count"] = _clamp_int(cfg.get("tag_min_count"), tagdb.DEFAULT_MIN_COUNT, 1, 100000)
    cats = cfg.get("tag_categories")
    cfg["tag_categories"] = [c for c in tagdb.CATEGORIES if c in cats] if isinstance(cats, list) else list(tagdb.CATEGORIES)

    legacy = cfg.get("models") or {}
    raw_profiles = cfg.get("profiles") if isinstance(cfg.get("profiles"), dict) else {}
    profiles = {}
    for pid, meta in PROFILE_DEFS.items():
        src = raw_profiles.get(pid) if isinstance(raw_profiles.get(pid), dict) else {}
        ck_default = legacy.get("checkpoint_dir", "") if pid == "sdxl" else ""
        lo_default = legacy.get("lora_dir", "") if pid == "sdxl" else ""
        ck_dir = str(src.get("checkpoint_dir", ck_default) or "").strip()
        profiles[pid] = {
            "label": meta["label"],
            "checkpoint_dir": ck_dir,
            "lora_dir": str(src.get("lora_dir", lo_default) or "").strip(),
            # VAE・Text Encoder の候補はフォルダから読む（未設定なら Models\VAE / Models\TextEncoders を推測）
            "vae_dir": str(src.get("vae_dir") or _models_sibling(ck_dir, "VAE")).strip(),
            "text_encoder_dir": str(src.get("text_encoder_dir") or _models_sibling(ck_dir, "TextEncoders")).strip()
            if meta["needs_components"] else "",
            # VAE はどのプロファイルでも選べる（空 = 自動・雛形の標準）。Text Encoder は Anima などだけ
            "vae": str(src.get("vae", meta["default_vae"]) or "").strip(),
            "text_encoder": str(src.get("text_encoder", meta["default_text_encoder"]) or "").strip()
            if meta["needs_components"]
            else "",
            "comfy_workflow": str(src.get("comfy_workflow") or meta["comfy_workflow"]).strip(),
            "forge_preset": meta["forge_preset"],
            **_tag_profile_cfg(src),
        }
    cfg["profiles"] = profiles

    if cfg.get("profile") not in cfg["profiles"]:
        cfg["profile"] = "sdxl"
    cur = cfg["profiles"][cfg["profile"]]
    cfg["models"] = {"checkpoint_dir": cur.get("checkpoint_dir", ""), "lora_dir": cur.get("lora_dir", "")}
    return cfg


def _load_cfg() -> dict:
    """userdata/config.json を読み込む。無ければ config.example.json（または既定値）から自動作成する"""
    USERDATA_DIR.mkdir(parents=True, exist_ok=True)
    if CFG_PATH.is_file():
        return _normalize_cfg(json.loads(CFG_PATH.read_text(encoding="utf-8")))
    base = json.loads(CFG_EXAMPLE_PATH.read_text(encoding="utf-8")) if CFG_EXAMPLE_PATH.is_file() else {}
    cfg = _normalize_cfg(base)
    CFG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return cfg


CFG = _load_cfg()


def save_cfg():
    USERDATA_DIR.mkdir(parents=True, exist_ok=True)
    cur = CFG["profiles"][CFG["profile"]]
    CFG["models"] = {"checkpoint_dir": cur.get("checkpoint_dir", ""), "lora_dir": cur.get("lora_dir", "")}
    CFG_PATH.write_text(json.dumps(CFG, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


# 設定は画面から書き換えられるので、毎回 CFG から読む
def civitai_api_key() -> str:
    return (os.environ.get("CIVITAI_API_KEY") or CFG.get("civitai_api_key") or "").strip()
def comfy_url():
    return (CFG.get("comfy") or "").rstrip("/")


def forge_url():
    return (CFG.get("forge") or "").rstrip("/")


def ollama():
    return (CFG.get("ollama") or "").rstrip("/")


def active_backend_id() -> str:
    bid = CFG.get("backend") or "comfy"
    return bid if bid in hub.backends else "comfy"


def get_backend(bid: str | None = None):
    key = bid or active_backend_id()
    b = hub.backends.get(key)
    if not b:
        raise HTTPException(400, f"不明なバックエンドです: {key}")
    return b


def active_profile_id() -> str:
    pid = CFG.get("profile")
    if pid in CFG["profiles"]:
        return pid
    return next(iter(CFG["profiles"]))


def get_profile(pid: str | None = None) -> tuple[str, dict]:
    key = pid or active_profile_id()
    if key not in CFG["profiles"]:
        raise HTTPException(400, f"不明なプロファイルです: {key}")
    return key, CFG["profiles"][key]


def output_root():
    return Path(CFG.get("output_dir") or (BASE.parent / "outputs"))


def temp_root():
    d = (CFG.get("temp_dir") or "").strip()
    return Path(d) if d else (output_root() / "_temp")


def wildcard_root():
    return Path(CFG.get("wildcards_dir") or (BASE.parent / "wildcards"))


def pstore():
    USERDATA_DIR.mkdir(parents=True, exist_ok=True)
    return pexp.Store(DICT_PATH, wildcard_root())


pexp.ensure_starter(pstore())

http = httpx.AsyncClient(timeout=60)
hub = Hub(output_root, BASE / ".cache" / "jobs.json", temp_root)
comfy_backend = ComfyBackend(http, comfy_url, hub, BASE / "workflows")
forge_backend = ForgeBackend(http, forge_url, hub)
hub.register_backend(comfy_backend)
hub.register_backend(forge_backend)


async def _unload_ollama_models() -> list[str]:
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
    "ollama": bool(CFG.get("auto_vram_ollama", True)),
    "margin_gb": float(CFG.get("auto_vram_margin_gb", 2.0)),
}
hub.free_ollama_fn = _unload_ollama_models

input_store = InputStore(BASE / ".cache" / "inputs")


def adetailer_dirs() -> list[Path]:
    ck_dirs = [p.get("checkpoint_dir", "") for p in CFG.get("profiles", {}).values() if p.get("checkpoint_dir")]
    return detector.resolve_dirs(CFG.get("adetailer_dir", ""), ck_dirs)


def sam_dirs() -> list[Path]:
    ck_dirs = [p.get("checkpoint_dir", "") for p in CFG.get("profiles", {}).values() if p.get("checkpoint_dir")]
    return detector.resolve_sam_dirs(CFG.get("adetailer_dir", ""), ck_dirs)


hub.input_store = input_store
hub.adetailer_dirs_fn = adetailer_dirs

gallery = Gallery(output_root, temp_root, BASE / ".cache" / "gallery.json")
hub.on_saved = gallery.invalidate


def _clear_temp_thumbs():
    shutil.rmtree(TEMP_THUMB_DIR, ignore_errors=True)


def _cleanup_temp_all() -> int:
    deleted = gallery.clear_temp()
    _clear_temp_thumbs()
    return deleted


def _startup_cleanup():
    """起動時：前回の一時保存画像を片付け（削除 or ボツ箱へ）、期限を過ぎたボツを消す"""
    try:
        if CFG.get("temp_on_start") == "trash":
            n = gallery.temp_to_trash()
            _clear_temp_thumbs()
            if n:
                print(f"一時保存の画像 {n}枚をボツ箱へ移しました")
        else:
            _cleanup_temp_all()
    except Exception as e:
        print(f"一時保存の片付けに失敗しました: {e}")
    _purge_trash()


def _purge_trash() -> int:
    days = int(CFG.get("trash_keep_days", 0) or 0)
    if days <= 0:
        return 0
    try:
        n = gallery.purge_trash(days)
    except Exception as e:
        print(f"ボツ箱の自動削除に失敗しました: {e}")
        return 0
    if n:
        print(f"ボツ箱から {days}日を過ぎた画像 {n}枚を削除しました")
    return n


async def _trash_purge_loop():
    while True:
        await asyncio.sleep(6 * 3600)
        await run_in_threadpool(_purge_trash)


model_registry = modelmgr.ModelRegistry(MODEL_REG_PATH)


def _configured_model_roots() -> list[dict]:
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
    _ckpt_map["t"] = 0.0  # ギャラリーの「この設定を使う」用のモデル対応表を読み直させる
    try:
        kind = task.get("kind") or ""
        pid = task.get("profile") or ""
        dest = Path(task.get("dest") or "")
        if not (kind and dest.is_file()):
            return
        roots = _configured_model_roots()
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


downloader = civdl.Downloader(hub.broadcast, lambda: civitai_api_key() or None,
                              BASE / ".cache" / "downloads.json", on_done=_on_download_done)


@asynccontextmanager
async def lifespan(_app):
    # 起動時に前回の一時保存画像と一時サムネイルキャッシュ・古い入力画像を掃除する
    _startup_cleanup()
    input_store.cleanup(keep_ids=hub.active_input_ids())
    hub.start()
    downloader.start()
    purge_task = asyncio.create_task(_trash_purge_loop())
    yield
    purge_task.cancel()
    await downloader.stop()
    await hub.stop()


app = FastAPI(title="customUI hub", lifespan=lifespan)


# ---------- 状態・バックエンド／プロファイル切替 ----------
async def _ollama_status():
    if not ollama():
        return {"ok": False, "models": [], "vram_used_self": 0, "error": "URL未設定"}
    try:
        r = await http.get(f"{ollama()}/api/ps", timeout=5)
        r.raise_for_status()
        models = r.json().get("models", []) or []
        api_vram = sum(int(m.get("size_vram") or 0) for m in models if isinstance(m, dict))
        proc_used = await asyncio.to_thread(vram.process_vram, ollama())
        used_vram = max(api_vram, proc_used) if proc_used is not None else api_vram
        return {"ok": True, "models": [m["name"] for m in models if isinstance(m, dict) and m.get("name")], "vram_used_self": used_vram}
    except Exception as e:
        return {"ok": False, "models": [], "vram_used_self": 0, "error": str(e)}


def _meta_payload():
    bid = active_backend_id()
    pid = active_profile_id()
    return {
        "backend": bid,
        "profile": pid,
        "auto_vram": bool(CFG.get("auto_vram", False)),
        "auto_vram_ollama": bool(CFG.get("auto_vram_ollama", True)),
        "auto_vram_margin_gb": float(CFG.get("auto_vram_margin_gb", 2.0)),
        "backends": [{"id": b.id, "label": b.label, "capabilities": b.capabilities()} for b in hub.backends.values()],
        "profiles": [
            {
                "id": k,
                "label": v.get("label") or k,
                "vae": v.get("vae") or "",
                "text_encoder": v.get("text_encoder") or "",
                "comfy_workflow": v.get("comfy_workflow") or "txt2img",
                "gen_defaults": PROFILE_DEFS.get(k, {}).get("gen_defaults", {}),
                "tag_style": v.get("tag_style") or {"underscore": False, "escape": True},
            }
            for k, v in CFG["profiles"].items()
        ],
        "tag_categories": CFG.get("tag_categories") or list(tagdb.CATEGORIES),
    }


@app.get("/api/status")
async def status():
    has_local = any(vram.is_local_url(u) for u in (comfy_url(), forge_url(), ollama()))
    async def _gpu_mem():
        return await asyncio.to_thread(vram.gpu_memory) if has_local else None
    st_comfy, st_forge, st_ollama, gpu = await asyncio.gather(
        comfy_backend.status(),
        forge_backend.status(),
        _ollama_status(),
        _gpu_mem(),
    )
    meta = _meta_payload()
    st_active = st_forge if meta["backend"] == "forge" else st_comfy
    return {**meta, "gpu": gpu, "active": st_active, "comfy": st_comfy, "forge": st_forge, "ollama": st_ollama}


class BackendSwitchReq(BaseModel):
    backend: str


@app.put("/api/backend")
async def switch_backend(req: BackendSwitchReq):
    if req.backend not in hub.backends:
        raise HTTPException(400, f"不明なバックエンドです: {req.backend}")
    CFG["backend"] = req.backend
    save_cfg()
    return {"ok": True, **_meta_payload()}


class ProfileSwitchReq(BaseModel):
    profile: str


@app.put("/api/profile")
async def switch_profile(req: ProfileSwitchReq):
    if req.profile not in CFG["profiles"]:
        raise HTTPException(400, f"不明なプロファイルです: {req.profile}")
    CFG["profile"] = req.profile
    _ckpt_map["t"] = 0.0
    save_cfg()
    return {"ok": True, **_meta_payload()}


@app.get("/api/workflows")
async def list_workflows():
    wf_dir = BASE / "workflows"
    names = sorted(p.stem for p in wf_dir.glob("*.json") if p.is_file()) if wf_dir.is_dir() else []
    return {"workflows": names}


@app.get("/api/backend/modules")
async def backend_modules(backend: str | None = None):
    b = get_backend(backend or "forge")
    return {"modules": await b.list_modules(), "backend": b.id}


def _scan_plain(d: str):
    """フォルダ内のモデルファイル（相対パス・/区切り）"""
    if not d:
        return [], None
    root = Path(d)
    if not root.is_dir():
        return [], f"フォルダが見つかりません: {d}"
    files = sorted((p.relative_to(root).as_posix() for p in root.rglob("*")
                    if p.is_file() and p.suffix.lower() in MODEL_EXT + (".gguf",)), key=str.lower)
    return files, None


@app.get("/api/components")
async def list_components(profile: str | None = None):
    """VAE・Text Encoder の候補（プロファイルのフォルダから読む）と、いま選んでいるもの"""
    pid, prof = get_profile(profile)
    meta = PROFILE_DEFS.get(pid, {})
    vaes, e1 = _scan_plain(prof.get("vae_dir", ""))
    tes, e2 = _scan_plain(prof.get("text_encoder_dir", "")) if meta.get("needs_components") else ([], None)
    return {"profile": pid, "vaes": vaes, "text_encoders": tes,
            "vae_dir": prof.get("vae_dir", ""), "text_encoder_dir": prof.get("text_encoder_dir", ""),
            "needs_text_encoder": bool(meta.get("needs_components")),
            "vae": prof.get("vae", ""), "text_encoder": prof.get("text_encoder", ""),
            "default_vae": meta.get("default_vae", ""), "default_text_encoder": meta.get("default_text_encoder", ""),
            "errors": [e for e in (e1, e2) if e]}


class CompSel(BaseModel):
    profile: str | None = None
    vae: str | None = None
    text_encoder: str | None = None


@app.put("/api/components")
async def set_components(req: CompSel):
    """生成画面で選んだ VAE / Text Encoder をプロファイルに記録する（次回もそのまま）"""
    pid, prof = get_profile(req.profile)
    if req.vae is not None:
        prof["vae"] = req.vae.strip()
    if req.text_encoder is not None and PROFILE_DEFS.get(pid, {}).get("needs_components"):
        prof["text_encoder"] = req.text_encoder.strip()
    save_cfg()
    return {"ok": True, "vae": prof.get("vae", ""), "text_encoder": prof.get("text_encoder", "")}


@app.get("/api/components/backend")
async def list_components_backend():
    """（旧）ComfyUI / Forge Neo から VAE・Text Encoder（CLIP）候補をまとめて取得する"""
    c_comp, f_mods = await asyncio.gather(
        comfy_backend.list_components(),
        forge_backend.list_modules(),
    )
    vaes: list[str] = []
    clips: list[str] = []
    for v in c_comp.get("vaes") or []:
        if v not in vaes:
            vaes.append(v)
    for c in c_comp.get("text_encoders") or []:
        if c not in clips:
            clips.append(c)
    for m in f_mods or []:
        nm = m.get("name") or ""
        fn = (m.get("filename") or nm).replace("\\", "/").lower()
        if not nm:
            continue
        if "vae" in fn:
            if nm not in vaes:
                vaes.append(nm)
        elif any(k in fn for k in ("text_encoder", "clip", "qwen", "t5", "gemma", "llama")):
            if nm not in clips:
                clips.append(nm)
        else:
            if nm not in vaes:
                vaes.append(nm)
            if nm not in clips:
                clips.append(nm)
    return {"vaes": vaes, "text_encoders": clips, "forge_modules": f_mods or []}


# ---------- モデルスキャン・詳細・サムネイル ----------
def scan_items(key: str, profile: str | None = None):
    """プロファイルの <key> フォルダを再帰的に見て [{name, preview, info?}] を返す"""
    pid, prof = get_profile(profile)
    d = (prof.get(key) or "").strip()
    if not d:
        return [], f"設定の「{prof.get('label') or pid}」に {key} が設定されていません"
    root = Path(d)
    if not root.is_dir():
        return [], f"フォルダが見つかりません: {d}"
    models_, images, sides = [], {}, {}
    for p in root.rglob("*"):
        if not p.is_file():
            continue
        rel = p.relative_to(root).as_posix()
        low = rel.lower()
        suf = p.suffix.lower()
        if suf in MODEL_EXT:
            models_.append(p)
        elif suf in IMG_EXT:
            images[low] = rel
        else:
            for sc in modelinfo.SIDECARS:
                if low.endswith(sc):
                    sides.setdefault(low[: -len(sc)], {})[sc] = p
    items = []
    for p in sorted(models_, key=lambda x: x.relative_to(root).as_posix().lower()):
        stem = p.relative_to(root).with_suffix("").as_posix().lower()
        prev = next((images[stem + v + e] for v in ("", ".preview") for e in IMG_EXT if stem + v + e in images), None)
        item = {"name": p.relative_to(root).as_posix(), "preview": prev}
        info = modelinfo.sidecar_info(sides.get(stem, {}))
        if info:
            item["info"] = modelinfo.brief(info)
        items.append(item)
    return items, None


def model_path(kind: str, rel: str, profile: str | None = None):
    _pid, prof = get_profile(profile)
    d = (prof.get(KIND_DIR.get(kind, "")) or "").strip()
    if not d:
        return None, None
    root = Path(d).resolve()
    f = (root / rel).resolve()
    if root not in f.parents or not f.is_file():
        return root, None
    return root, f


def _file_size_in_kind(kind: str, name: str, profile: str | None) -> int:
    name = (name or "").strip()
    if not name:
        return 0
    root, f = model_path(kind, name, profile)
    if f and f.is_file():
        try:
            return f.stat().st_size
        except OSError:
            return 0
    if root and root.is_dir():
        low = name.replace("\\", "/").lower()
        base = low.split("/")[-1]
        for p in root.rglob("*"):
            if not p.is_file():
                continue
            rel = p.relative_to(root).as_posix().lower()
            if rel == low or p.name.lower() == base:
                try:
                    return p.stat().st_size
                except OSError:
                    return 0
    return 0


def estimate_model_bytes(profile_id: str | None, params: dict, prof: dict | None = None) -> int:
    """生成に必要なローカルモデル（Checkpoint + VAE + Text Encoder）の合計ファイルサイズ"""
    prof = prof or {}
    total = _file_size_in_kind("ckpt", params.get("checkpoint") or "", profile_id)
    vae = (params.get("vae") or prof.get("vae") or "").strip()
    te = (params.get("text_encoder") or prof.get("text_encoder") or "").strip()
    if vae:
        total += _file_size_in_kind("vae", vae, profile_id)
    if te:
        total += _file_size_in_kind("te", te, profile_id)
    return total


@app.get("/api/model-detail/{kind}/{rel:path}")
async def model_detail(kind: str, rel: str, profile: str | None = None):
    """カードの詳細: 情報ファイルの中身＋safetensorsの学習情報（Training dataset tags）＋ファイルメタ"""
    root, f = model_path(kind, rel, profile)
    if not f or not root:
        raise HTTPException(404, "モデルが見つかりません")
    stem = str(f.with_suffix(""))
    sides = {sc: Path(stem + sc) for sc in modelinfo.SIDECARS if Path(stem + sc).is_file()}
    info = modelinfo.sidecar_info(sides)
    info["description"] = modelinfo.html_to_text(info.get("description", ""))
    train = await run_in_threadpool(modelinfo.training_info, f) if f.suffix.lower() == ".safetensors" else {}
    try:
        fs = await run_in_threadpool(modelmgr.collect_fileset, root, rel, kind)
        sidecars = [p.relative_to(fs["root"]).as_posix() for p in (*fs["meta_files"], *fs["preview_files"])]
        size, total_size = fs["size"], fs["total_size"]
    except modelmgr.ModelManagerError:
        sidecars = []
        size = total_size = f.stat().st_size if f.is_file() else 0
    try:
        mtime = f.stat().st_mtime
    except OSError:
        mtime = 0.0
    refs = {"dict": [], "presets": []}
    if kind == "lora":
        ref_idx = await run_in_threadpool(modelmgr.build_lora_ref_index, pstore().load_dict(), load_presets())
        refs = ref_idx.get(modelmgr._model_stem_norm(rel), refs)
    return {
        "name": rel,
        "info": info,
        "training": train,
        "size": size,
        "total_size": total_size,
        "mtime": mtime,
        "sidecars": sidecars,
        "full_path": str(f),
        "refs": refs,
    }


# ---------- Civitai ----------
_civ_cache: dict[str, dict] = {}
CIVITAI_API = os.environ.get("HUB_CIVITAI_API", "https://civitai.com/api/v1")


async def civitai_get(path, params=None):
    key = path + json.dumps(params or {}, sort_keys=True)
    if key in _civ_cache:
        return _civ_cache[key]
    api_key = civitai_api_key()
    headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
    r = await http.get(f"{CIVITAI_API}/{path}", params=params, headers=headers, timeout=30)
    if r.status_code != 200:
        raise HTTPException(502, f"Civitaiから取得できません（{r.status_code}）")
    _civ_cache[key] = r.json()
    return _civ_cache[key]


def _img(i):
    return {
        "url": i.get("url"),
        "width": i.get("width"),
        "height": i.get("height"),
        "nsfw": i.get("nsfwLevel") or i.get("nsfw"),
        "meta": i.get("meta") or {},
    }


@app.get("/api/civitai/samples/{version_id}")
async def civitai_samples(version_id: int):
    """作者が載せたサンプル画像（バージョンのページの画像）"""
    v = await civitai_get(f"model-versions/{version_id}")
    return {
        "images": [_img(i) for i in v.get("images", [])],
        "trained_words": v.get("trainedWords") or [],
        "model_id": v.get("modelId"),
    }


@app.get("/api/civitai/gallery/{version_id}")
async def civitai_gallery(version_id: int, cursor: str | None = None):
    """みんなの投稿（ギャラリー）。リアクションの多い順"""
    params = {"modelVersionId": version_id, "limit": 40, "sort": "Most Reactions"}
    if cursor:
        params["cursor"] = cursor
    d = await civitai_get("images", params)
    return {"images": [_img(i) for i in d.get("items", [])], "next": (d.get("metadata") or {}).get("nextCursor")}


# ---------- Civitai からのダウンロード ----------
# Civitai の type → プロファイルのどのフォルダに入れるか
CIV_KIND = {"checkpoint": "ckpt", "lora": "lora", "locon": "lora", "dora": "lora", "lycoris": "lora", "vae": "vae"}
KIND_LABEL = {"ckpt": "チェックポイント", "lora": "LoRA", "vae": "VAE", "te": "Text Encoder"}
# 同じバージョンに VAE・Text Encoder が同梱されていることがある（Anima など）→ ファイルの種類で入れ先を変える
FILE_KIND = {"vae": "vae", "textencoder": "te"}


def file_kind(f: dict, model_kind: str | None) -> str | None:
    return FILE_KIND.get(re.sub(r"[^a-z]", "", (f.get("type") or "").lower())) or model_kind


async def civ_fetch(path: str):
    """キャッシュせずに取る（ダウンロード画面用。エラーは画面に出せる文に）"""
    api_key = civitai_api_key()
    headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
    try:
        r = await http.get(f"{CIVITAI_API}/{path}", headers=headers, timeout=30)
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Civitai に接続できません: {e.__class__.__name__}")
    if r.status_code == 404:
        raise HTTPException(404, "モデルが見つかりません（削除されたか、非公開です）")
    if r.status_code in (401, 403):
        raise HTTPException(403, "Civitai の APIキーが無効か、権限がありません")
    if r.status_code == 429:
        raise HTTPException(429, "Civitai の回数制限にかかりました。少し待ってから試してください")
    if r.status_code != 200:
        raise HTTPException(502, f"Civitai から取得できません（{r.status_code}）")
    return r.json()


def _civ_thumb(url: str, w: int = 450) -> str:
    return re.sub(r"/(original=true|width=\d+)/", f"/width={w}/", url or "")


def _subdirs(root: Path, depth: int = 3) -> list[str]:
    out = []

    def walk(d: Path, rel: str, n: int):
        try:
            kids = sorted((p for p in d.iterdir() if p.is_dir() and not p.name.startswith(".")), key=lambda p: p.name.lower())
        except OSError:
            return
        for p in kids:
            r = f"{rel}/{p.name}" if rel else p.name
            out.append(r)
            if n > 1:
                walk(p, r, n - 1)

    walk(root, "", depth)
    return out


def _installed_versions() -> dict[int, list[str]]:
    """手元にあるモデルの Civitai バージョンID → ファイル（情報ファイルから）"""
    found: dict[int, list[str]] = {}
    for pid, prof in CFG["profiles"].items():
        for key in ("checkpoint_dir", "lora_dir"):
            items, _ = scan_items(key, pid)
            for it in items:
                vid = (it.get("info") or {}).get("version_id")
                if vid:
                    found.setdefault(int(vid), []).append(f"{prof.get('label') or pid} / {it['name']}")
    return found


def _ver(v: dict) -> dict:
    return {
        "id": v.get("id"),
        "name": v.get("name"),
        "base_model": v.get("baseModel"),
        "published": v.get("publishedAt") or v.get("createdAt"),
        "trained_words": v.get("trainedWords") or [],
        "description": modelinfo.html_to_text(v.get("description") or ""),
        "early_access": (v.get("availability") or "") == "EarlyAccess",
        "files": [{
            "id": f.get("id"),
            "name": f.get("name"),
            "size_kb": f.get("sizeKB") or 0,
            "type": f.get("type"),
            "format": (f.get("metadata") or {}).get("format"),
            "fp": (f.get("metadata") or {}).get("fp"),
            "size": (f.get("metadata") or {}).get("size"),
            "primary": bool(f.get("primary")),
            "sha256": ((f.get("hashes") or {}).get("SHA256") or "").upper(),
            "scan_ok": f.get("pickleScanResult") in (None, "Success") and f.get("virusScanResult") in (None, "Success"),
        } for f in v.get("files") or []],
        "images": [{
            "url": i.get("url"),
            "thumb": _civ_thumb(i.get("url")),
            "nsfw": i.get("nsfwLevel") or 0,
            "type": i.get("type") or "image",
            "width": i.get("width"),
            "height": i.get("height"),
        } for i in v.get("images") or []],
    }


@app.get("/api/civitai/model")
async def civitai_model(ref: str):
    """URL か ID からモデルの情報（バージョン・ファイル・画像）と、保存先の候補"""
    mid, vid = civdl.parse_ref(ref)
    if not mid and not vid:
        raise HTTPException(400, "Civitai のモデルのURL（https://civitai.com/models/… や https://civitai.red/models/…）かIDを入れてください")
    in_host = civdl.parse_host(ref)
    if not mid:
        mid = (await civ_fetch(f"model-versions/{vid}")).get("modelId")
    m = await civ_fetch(f"models/{mid}")
    installed = await run_in_threadpool(_installed_versions)
    dirs = {}
    for pid, prof in CFG["profiles"].items():
        dirs[pid] = {}
        for kind, key in (("ckpt", "checkpoint_dir"), ("lora", "lora_dir"), ("vae", "vae_dir"), ("te", "text_encoder_dir")):
            root = (prof.get(key) or "").strip()
            ok = bool(root) and Path(root).is_dir()
            dirs[pid][kind] = {"root": root, "ok": ok, "subdirs": await run_in_threadpool(_subdirs, Path(root)) if ok and kind in ("ckpt", "lora") else []}
    kind = CIV_KIND.get(re.sub(r"[^a-z]", "", (m.get("type") or "").lower()))
    versions = [_ver(v) for v in m.get("modelVersions") or []]
    for v in versions:
        for f in v["files"]:
            f["kind"] = file_kind(f, kind)
    # 保存先の推測（organize.py）。プロファイルを切り替えたとき用に全プロファイル分
    if kind in ("lora", "ckpt"):
        labels = {k: v.get("label") or k for k, v in CFG["profiles"].items()}
        subs = {pid: dirs[pid][kind]["subdirs"] for pid in dirs}
        for v in versions:
            first = organize.suggest(kind, v["base_model"], m.get("tags") or [], labels, subs)
            v["dest"] = {"default": first["profile"],
                         "by_profile": {pid: organize.suggest(kind, v["base_model"], m.get("tags") or [], labels, subs, pid=pid)
                                        for pid in labels}}
    nsfw = bool(m.get("nsfw"))
    return {
        "id": m.get("id"),
        "name": m.get("name"),
        "type": m.get("type"),
        "kind": kind,
        "kind_label": KIND_LABEL.get(kind or "", ""),
        "creator": (m.get("creator") or {}).get("username"),
        "tags": m.get("tags") or [],
        "nsfw": nsfw,
        "host": civdl.resolve_host(in_host, nsfw),
        "description": modelinfo.html_to_text(m.get("description") or ""),
        "stats": m.get("stats") or {},
        "versions": versions,
        "version_id": vid,
        "installed": {str(k): v for k, v in installed.items()},
        "dirs": dirs,
        "profiles": [{"id": k, "label": v.get("label") or k} for k, v in CFG["profiles"].items()],
        "key_set": bool(civitai_api_key()),
    }


class DownloadReq(BaseModel):
    version_id: int
    file_id: int
    profile: str
    kind: str
    subdir: str = ""
    filename: str = ""
    overwrite: bool = False
    host: str | None = None


@app.post("/api/downloads")
async def add_download(req: DownloadReq):
    pid, prof = get_profile(req.profile)
    key = KIND_DIR.get(req.kind)
    if req.kind not in KIND_LABEL or not key:
        raise HTTPException(400, "この種類のモデルは保存先がありません")
    root = (prof.get(key) or "").strip()
    if not root:
        raise HTTPException(400, f"設定の「{prof.get('label') or pid}」に {KIND_LABEL[req.kind]} のフォルダがありません（⚙ 設定 → モデル・フォルダ）")
    # ダウンロードURL・ハッシュはクライアントから受け取らず、Civitai から取り直す
    v = await civ_fetch(f"model-versions/{req.version_id}")
    f = next((x for x in v.get("files") or [] if x.get("id") == req.file_id), None)
    if not f:
        raise HTTPException(404, "ファイルが見つかりません")
    url = f.get("downloadUrl") or ""
    if httpx.URL(url).host not in civdl.CIVITAI_HOSTS:
        raise HTTPException(400, "Civitai 以外のダウンロード先には対応していません")
    m = await civ_fetch(f"models/{v.get('modelId')}")
    kind = file_kind(f, CIV_KIND.get(re.sub(r"[^a-z]", "", (m.get("type") or "").lower())))
    if kind != req.kind:
        raise HTTPException(400, "ファイルの種類と保存先が合いません。画面を読み直してください")

    orig = f.get("name") or "model.safetensors"
    ext = Path(orig).suffix or ".safetensors"
    name = civdl.safe_name(req.filename or orig)
    if not name:
        raise HTTPException(400, "ファイル名を入れてください")
    if not name.lower().endswith(ext.lower()):
        name += ext
    try:
        sub = civdl.safe_subdir(req.subdir)
    except civdl.DownloadError as e:
        raise HTTPException(400, str(e))
    base = Path(root).resolve()
    dest = (base / sub / name).resolve() if sub else (base / name).resolve()
    if base not in dest.parents:
        raise HTTPException(400, "保存先が正しくありません")
    if dest.exists() and not req.overwrite:
        raise HTTPException(409, f"同じ名前のファイルがもうあります: {dest.relative_to(base).as_posix()}")
    busy = [t for t in downloader.tasks.values() if t["dest"] == str(dest) and t["status"] in ("pending", "downloading", "verifying")]
    if busy:
        raise HTTPException(409, "同じファイルをダウンロード中です")

    img = next((i for i in v.get("images") or [] if (i.get("type") or "image") == "image"), None)
    task = await downloader.add(url=url, dest=dest, model=m, version=v, file=f,
                                preview_url=_civ_thumb(img["url"], 450) if img else None, profile=pid, kind=req.kind,
                                host=req.host)
    return task


@app.get("/api/downloads")
async def list_downloads():
    return {"tasks": downloader.list()}


@app.delete("/api/downloads/{tid}")
async def cancel_download(tid: str):
    """待ち・実行中は取り消し、終わったものは一覧から消す（ファイルは消さない）"""
    if not await downloader.cancel(tid):
        raise HTTPException(404, "見つかりません")
    return {"ok": True}


@app.post("/api/downloads/{tid}/retry")
async def retry_download(tid: str):
    if not await downloader.retry(tid):
        raise HTTPException(400, "再試行できません")
    return {"ok": True}


@app.post("/api/downloads/clear")
async def clear_downloads():
    await downloader.clear_finished()
    return {"ok": True}


@app.post("/api/downloads/{tid}/reveal")
async def reveal_download(tid: str):
    t = downloader.tasks.get(tid)
    if not t:
        raise HTTPException(404, "見つかりません")
    f = Path(t["dest"])
    if f.is_file():
        subprocess.Popen(["explorer", f"/select,{f}"])
    elif f.parent.is_dir():
        subprocess.Popen(["explorer", str(f.parent)])
    else:
        raise HTTPException(404, "フォルダが見つかりません")
    return {"ok": True}


def make_thumb(src: Path, dst: Path):
    from PIL import Image

    with Image.open(src) as im:
        im = im.convert("RGB")
        im.thumbnail((360, 540))
        dst.parent.mkdir(parents=True, exist_ok=True)
        im.save(dst, "JPEG", quality=85)


@app.get("/api/thumb/{kind}/{rel:path}")
async def thumb(kind: str, rel: str, profile: str | None = None):
    """プレビュー画像の縮小版（.cache/thumbs にキャッシュ）"""
    pid, prof = get_profile(profile)
    d = (prof.get(KIND_DIR.get(kind, "")) or "").strip()
    if not d:
        raise HTTPException(404)
    root = Path(d).resolve()
    src = (root / rel).resolve()
    if root not in src.parents or not src.is_file() or src.suffix.lower() not in IMG_EXT:
        raise HTTPException(404)
    key = f"{pid}/{kind}/{rel}".replace(":", "_")
    dst = THUMB_DIR / f"{zlib.crc32(key.encode()):08x}-{int(src.stat().st_mtime)}.jpg"
    if not dst.exists():
        try:
            await run_in_threadpool(make_thumb, src, dst)
        except Exception:
            return FileResponse(src)
    return FileResponse(dst, headers={"Cache-Control": "max-age=604800"})


@app.get("/api/checkpoints")
async def checkpoints(profile: str | None = None, backend: str | None = None):
    pid, prof = get_profile(profile)
    b = get_backend(backend)
    items, err = scan_items("checkpoint_dir", pid)
    b_models = await b.list_models(prof)
    for it in items:
        resolved = b.resolve_model(it["name"], b_models) if b_models is not None else None
        it["backend_name"] = resolved
        it["comfy"] = resolved  # 旧画面互換
    return {
        "items": items,
        "error": err,
        "backend": b.id,
        "backend_label": b.label,
        "backend_ok": b_models is not None,
        "comfy_ok": b_models is not None,
        "profile": pid,
    }


@app.get("/api/options")
async def options(backend: str | None = None):
    b = get_backend(backend)
    try:
        res = await b.options()
        return {**res, "backend": b.id}
    except BackendError as e:
        raise HTTPException(e.status_code, str(e))


@app.get("/api/loras")
async def loras(profile: str | None = None):
    pid, _prof = get_profile(profile)
    items, err = scan_items("lora_dir", pid)
    return {"loras": [i["name"] for i in items], "items": items, "error": err, "profile": pid}


# ---------- モデル管理（管理台帳・差分同期・編集・削除・Civitai情報補完） ----------
def _present_managed_entry(e: dict, ref_idx: dict) -> dict:
    profs = list(e.get("profiles") or [])
    primary_prof = profs[0] if profs else active_profile_id()
    plbl = (CFG["profiles"].get(primary_prof) or {}).get("label") or primary_prof
    return {
        **e,
        "profile": primary_prof,
        "profile_label": plbl,
        "kind_label": KIND_LABEL.get(e["kind"], e["kind"]),
        "refs": ref_idx.get(modelmgr._model_stem_norm(e["name"]), {"dict": [], "presets": []})
        if e["kind"] == "lora"
        else {"dict": [], "presets": []},
    }


def _registry_payload(errors: list[str] | None = None) -> dict:
    """台帳の現在内容から一覧レスポンスを組み立てる（ディスク走査・再判定なし）"""
    ref_idx = modelmgr.build_lora_ref_index(pstore().load_dict(), load_presets())
    raw_entries = model_registry.list_entries()
    items = [_present_managed_entry(e, ref_idx) for e in raw_entries]

    by_base: dict[str, int] = {}
    by_kind: dict[str, int] = {"ckpt": 0, "lora": 0, "vae": 0, "te": 0}
    missing_info = 0
    missing_preview = 0
    unclassified = 0
    total_bytes = 0
    for it in items:
        bm = (it.get("base_model") or "").strip()
        if bm:
            by_base[bm] = by_base.get(bm, 0) + 1
        else:
            unclassified += 1
        by_kind[it["kind"]] = by_kind.get(it["kind"], 0) + 1
        if not it.get("has_info"):
            missing_info += 1
        if not it.get("has_preview"):
            missing_preview += 1
        total_bytes += int(it.get("total_size") or 0)

    return {
        "items": items,
        "synced_at": model_registry.synced_at,
        "known_bases": list(modelmgr.KNOWN_BASE_MODELS),
        "roots": _configured_model_roots(),
        "counts": {
            "total": len(items),
            "by_base": by_base,
            "by_kind": by_kind,
            "missing_info": missing_info,
            "missing_preview": missing_preview,
            "unclassified": unclassified,
        },
        "total_bytes": total_bytes,
        "errors": list(errors or []),
    }


def _get_or_init_registry_payload() -> dict:
    errors: list[str] = []
    if model_registry.is_empty():
        res = model_registry.sync(_configured_model_roots())
        errors = res.get("errors") or []
    return _registry_payload(errors)


@app.get("/api/models/manage")
async def models_manage_list():
    """管理台帳からモデル一覧を返す（初回のみ自動同期、2回目以降は台帳参照のみ）"""
    return await run_in_threadpool(_get_or_init_registry_payload)


@app.post("/api/models/manage/sync")
async def models_manage_sync():
    """設定フォルダと管理台帳を差分同期（未変更ファイルは再判定せずスキップ）"""
    roots = _configured_model_roots()
    res = await run_in_threadpool(model_registry.sync, roots)
    _ckpt_map["t"] = 0.0
    payload = await run_in_threadpool(_registry_payload, res.get("errors") or [])
    return {"sync": res, **payload}


@app.get("/api/models/manage/thumb")
async def models_manage_thumb(id: str):
    """台帳エントリのプレビューサムネイルを返す"""
    e = model_registry.get(id)
    if not e or not e.get("preview"):
        raise HTTPException(404)
    root = Path(e["root"]).resolve()
    src = (root / e["preview"]).resolve()
    if root not in src.parents or not src.is_file() or src.suffix.lower() not in IMG_EXT:
        raise HTTPException(404)
    key = f"reg/{id}/{e['preview']}".replace(":", "_")
    dst = THUMB_DIR / f"{zlib.crc32(key.encode()):08x}-{int(src.stat().st_mtime)}.jpg"
    if not dst.exists():
        try:
            await run_in_threadpool(make_thumb, src, dst)
        except Exception:
            return FileResponse(src)
    return FileResponse(dst, headers={"Cache-Control": "max-age=604800"})


@app.get("/api/models/manage/detail")
async def models_manage_detail(id: str):
    """台帳エントリの詳細（サイドカー全文・safetensors 学習タグ等）"""
    e = model_registry.get(id)
    if not e:
        raise HTTPException(404, "台帳にモデルが見つかりません")
    root = Path(e["root"]).resolve()
    f = (root / e["name"]).resolve()
    if root not in f.parents or not f.is_file():
        raise HTTPException(404, "モデルファイルが見つかりません（同期をお試しください）")
    stem = str(f.with_suffix(""))
    sides = {sc: Path(stem + sc) for sc in modelinfo.SIDECARS if Path(stem + sc).is_file()}
    info = modelinfo.sidecar_info(sides)
    info["description"] = modelinfo.html_to_text(info.get("description", ""))
    train = await run_in_threadpool(modelinfo.training_info, f) if f.suffix.lower() == ".safetensors" else {}
    return {"id": id, "name": e["name"], "info": info, "training": train, "full_path": str(f)}


class ModelEntryUpdateReq(BaseModel):
    id: str
    base_model: str | None = None
    memo: str | None = None
    reset_base: bool = False


@app.patch("/api/models/manage/entry")
async def models_manage_update_entry(req: ModelEntryUpdateReq):
    try:
        updated = await run_in_threadpool(
            model_registry.update_entry,
            req.id,
            base_model=req.base_model,
            memo=req.memo,
            reset_base=req.reset_base,
        )
    except modelmgr.ModelManagerError as e:
        raise HTTPException(e.status_code, str(e))
    ref_idx = await run_in_threadpool(modelmgr.build_lora_ref_index, pstore().load_dict(), load_presets())
    return {"ok": True, "item": _present_managed_entry(updated, ref_idx)}


class ModelBulkBaseReq(BaseModel):
    ids: list[str]
    base_model: str


@app.post("/api/models/manage/bulk-base")
async def models_manage_bulk_base(req: ModelBulkBaseReq):
    if not req.ids:
        raise HTTPException(400, "対象モデルが指定されていません")
    updated = await run_in_threadpool(model_registry.bulk_update_base, req.ids, req.base_model)
    ref_idx = await run_in_threadpool(modelmgr.build_lora_ref_index, pstore().load_dict(), load_presets())
    return {"ok": True, "count": len(updated), "items": [_present_managed_entry(e, ref_idx) for e in updated]}


class ModelIdReq(BaseModel):
    id: str


class ModelDeleteReq(BaseModel):
    ids: list[str]
    include_sidecars: bool = True


@app.post("/api/models/manage/delete")
async def models_manage_delete(req: ModelDeleteReq):
    if not req.ids:
        raise HTTPException(400, "削除対象が指定されていません")
    deleted: list[dict] = []
    deleted_ids: list[str] = []
    errors: list[str] = []
    deleted_files = 0
    freed_bytes = 0

    for eid in req.ids:
        e = model_registry.get(eid)
        if not e:
            errors.append(f"{eid}: 台帳に見つかりません")
            continue
        try:
            res = await run_in_threadpool(
                modelmgr.delete_fileset, Path(e["root"]), e["name"], e["kind"], req.include_sidecars
            )
            deleted.append({"id": eid, "kind": e["kind"], "name": e["name"], "profiles": e.get("profiles") or [], **res})
            deleted_ids.append(eid)
            deleted_files += len(res["deleted"])
            freed_bytes += int(res["freed_bytes"])
        except modelmgr.ModelManagerError as err:
            errors.append(f"{e['name']}: {err}")

    if deleted_ids:
        await run_in_threadpool(model_registry.remove, deleted_ids)
        _ckpt_map["t"] = 0.0
    return {
        "ok": len(deleted) > 0,
        "deleted": deleted,
        "deleted_files": deleted_files,
        "freed_bytes": freed_bytes,
        "errors": errors,
    }


@app.post("/api/models/manage/reveal")
async def models_manage_reveal(req: ModelIdReq):
    e = model_registry.get(req.id)
    if not e:
        raise HTTPException(404, "台帳にモデルが見つかりません")
    root = Path(e["root"]).resolve()
    f = (root / e["name"]).resolve()
    if root not in f.parents:
        raise HTTPException(400, "場所が不正です")
    if f.is_file():
        subprocess.Popen(["explorer", f"/select,{f}"])
    elif f.parent.is_dir():
        subprocess.Popen(["explorer", str(f.parent)])
    else:
        raise HTTPException(404, "ファイルが見つかりません")
    return {"ok": True}


class ModelEnrichReq(BaseModel):
    id: str
    mode: str = "auto"  # "auto" | "ref" | "preview_only"
    ref: str = ""
    overwrite: bool = False


@app.post("/api/models/manage/enrich")
async def models_manage_enrich(req: ModelEnrichReq):
    if req.mode not in ("auto", "ref", "preview_only"):
        raise HTTPException(400, f"不明な補完モードです: {req.mode}")
    e = model_registry.get(req.id)
    if not e:
        raise HTTPException(404, "台帳にモデルが見つかりません")
    root = Path(e["root"])
    try:
        res = await modelmgr.enrich_model(
            http,
            CIVITAI_API,
            civitai_api_key(),
            root,
            e["name"],
            e["kind"],
            mode=req.mode,
            ref=req.ref,
            overwrite=req.overwrite,
            known_sha256=e.get("sha256") or "",
        )
    except modelmgr.ModelManagerError as err:
        raise HTTPException(err.status_code, str(err))

    _ckpt_map["t"] = 0.0
    updated = await run_in_threadpool(
        model_registry.upsert_single,
        kind=e["kind"],
        root=root,
        rel=e["name"],
        profiles=e.get("profiles") or [],
        root_label=e.get("root_label"),
        sha256=res.get("sha256") or e.get("sha256") or None,
    )
    ref_idx = await run_in_threadpool(modelmgr.build_lora_ref_index, pstore().load_dict(), load_presets())
    return {**res, "item": _present_managed_entry(updated, ref_idx)}


# ---------- 入力画像・マスク（I2I / Inpaint / After Detailer） ----------
@app.post("/api/inputs")
async def upload_input(request: Request, as_mask: bool = False):
    """ブラウザから送られた画像／マスクを .cache/inputs へ保存し ID を返す（raw bytes / JSON data_url 両対応）"""
    ctype = (request.headers.get("content-type") or "").lower()
    raw: bytes = b""
    mask_flag = as_mask
    if "application/json" in ctype:
        body = await request.json()
        data_url = str(body.get("data_url") or body.get("data") or "").strip()
        if "as_mask" in body:
            mask_flag = bool(body["as_mask"])
        if "," in data_url and data_url.startswith("data:"):
            data_url = data_url.split(",", 1)[1]
        try:
            raw = base64.b64decode(data_url)
        except Exception:
            raise HTTPException(400, "画像データのデコードに失敗しました")
    else:
        raw = await request.body()
    if not raw:
        raise HTTPException(400, "画像データが空です")
    try:
        info = await run_in_threadpool(
            input_store.save_bytes,
            raw,
            prefix="mask" if mask_flag else "inp",
            as_mask=mask_flag,
        )
    except Exception as e:
        raise HTTPException(400, f"画像を読み込めませんでした: {e}")
    input_store.cleanup(keep_ids=hub.active_input_ids() | {info["id"]})
    return info


class InputFromGalleryReq(BaseModel):
    rel: str
    temp: bool = False


@app.post("/api/inputs/from-gallery")
async def input_from_gallery(req: InputFromGalleryReq):
    """保存済み画像・一時保存画像を直接入力キャッシュへ登録する"""
    root = (temp_root() if req.temp else output_root()).resolve()
    src = (root / req.rel).resolve()
    if root not in src.parents or not src.is_file():
        raise HTTPException(404, "画像が見つかりません")
    try:
        info = await run_in_threadpool(input_store.save_from_path, src, prefix="inp")
    except Exception as e:
        raise HTTPException(400, f"画像を読み込めませんでした: {e}")
    input_store.cleanup(keep_ids=hub.active_input_ids() | {info["id"]})
    return info


@app.get("/api/inputs/{input_id}")
async def get_input(input_id: str):
    p = input_store.get_path(input_id)
    if not p:
        raise HTTPException(404, "入力画像が見つかりません")
    return FileResponse(p, headers={"Cache-Control": "no-cache"})


# ---------- After Detailer（検出モデル一覧・自動マスク下書き） ----------
@app.get("/api/adetailer/models")
async def adetailer_models():
    dirs = adetailer_dirs()
    sdirs = sam_dirs()
    models = await run_in_threadpool(detector.list_models, dirs)
    smodels = await run_in_threadpool(detector.list_sam_models, sdirs)
    rt = detector.runtime_status()
    return {
        "models": models,
        "sam_models": smodels,
        "dirs": [str(d) for d in dirs],
        "configured_dir": CFG.get("adetailer_dir") or "",
        "runtime": rt,
    }


class AdPreviewMaskReq(BaseModel):
    image_id: str
    model: str
    confidence: float = 0.3
    max_detections: int = 4
    sort_by: str = "area"
    min_area_ratio: float = 0.001
    use_sam: bool = False
    sam_model: str = "sam2.1_t.pt"
    sam_mask_threshold: float = 0.0


@app.post("/api/adetailer/preview-mask")
async def adetailer_preview_mask(req: AdPreviewMaskReq):
    """対象画像から YOLO 検出（任意で SAM 2.1 輪郭仕上げ）を実行し、合成マスク ID と検出枠を返す"""
    rt = detector.runtime_status()
    if not rt["available"]:
        raise HTTPException(400, rt["error"] or "検出ランタイムが利用できません")
    dirs = adetailer_dirs()
    mp = detector.find_model_path(req.model, dirs)
    if not mp:
        raise HTTPException(404, f"検出モデル「{req.model}」が見つかりません")
    try:
        img = await run_in_threadpool(input_store.load_image, req.image_id)
    except FileNotFoundError:
        raise HTTPException(404, "入力画像が見つかりません")
    try:
        dets = await run_in_threadpool(
            detector.detect,
            img,
            mp,
            confidence=req.confidence,
            max_detections=req.max_detections,
            sort_by=req.sort_by,
            min_area_ratio=req.min_area_ratio,
        )
    except Exception as e:
        raise HTTPException(500, f"検出に失敗しました: {e}")
    if not dets:
        return {"count": 0, "mask": None, "boxes": [], "sam_used": False}

    sam_used = False
    if req.use_sam:
        try:
            sam_path = detector.resolve_sam_target(req.sam_model, sam_dirs())
            dets = await run_in_threadpool(
                detector.refine_with_sam,
                img,
                dets,
                sam_path,
                mask_threshold=req.sam_mask_threshold,
            )
            sam_used = True
        except ValueError as e:
            raise HTTPException(400, str(e))
        except Exception as e:
            raise HTTPException(500, f"SAM 輪郭仕上げに失敗しました: {e}")

    merged = detector.combine_masks(img.size, dets)
    mask_info = await run_in_threadpool(input_store.save_image, merged, prefix="mask", as_mask=True)
    return {
        "count": len(dets),
        "mask": mask_info,
        "sam_used": sam_used,
        "boxes": [
            {"box": [round(x, 1) for x in d.box], "score": round(d.score, 3), "label": d.label}
            for d in dets
        ],
    }


# ---------- 生成 ----------
class GenReq(BaseModel):
    count: int = 1  # バッチ回数（この数だけキューに積む。シードは1ずつずらす）
    save_mode: str = "save"  # "save"（通常保存） / "temp"（一時保存）
    mode: str = "txt2img"  # "txt2img" | "img2img" | "inpaint" | "adetailer"
    backend: str | None = None
    profile: str | None = None
    workflow: str | None = None
    positive: str = ""
    negative: str = ""
    width: int | None = None
    height: int | None = None
    steps: int | None = None
    cfg: float | None = None
    seed: int | None = None
    sampler_name: str | None = None
    scheduler: str | None = None
    batch_size: int | None = None
    checkpoint: str | None = None
    i2i: dict | None = None
    adetailer: dict | None = None


@app.post("/api/generate")
async def generate(req: GenReq):
    b = get_backend(req.backend)
    pid, prof = get_profile(req.profile)
    base = req.model_dump()
    count = max(1, min(base.pop("count") or 1, 100))
    save_mode = "temp" if base.pop("save_mode", "save") == "temp" else "save"
    gen_mode = (base.pop("mode", "txt2img") or "txt2img").lower()
    if gen_mode not in ("txt2img", "img2img", "inpaint", "adetailer"):
        raise HTTPException(400, f"不明な生成モードです: {gen_mode}")
    i2i_req = dict(base.pop("i2i", None) or {})
    ad_req = dict(base.pop("adetailer", None) or {})
    base.pop("backend", None)
    base.pop("profile", None)
    if not base.get("workflow"):
        base["workflow"] = prof.get("comfy_workflow") or "txt2img"

    ad_units_in = [dict(u) for u in (ad_req.get("units") or []) if isinstance(u, dict)]
    ad_active = bool(ad_req.get("enabled") or gen_mode == "adetailer") and any(
        u.get("enabled") and (u.get("model") or "").strip() for u in ad_units_in
    )
    use_pipeline = (gen_mode != "txt2img") or ad_active

    # 入力画像・マスク・ADetailer モデルの事前チェック（キューに積む前に即時エラー返却）
    if gen_mode in ("img2img", "inpaint", "adetailer"):
        if not i2i_req.get("image_id") or not input_store.get_path(i2i_req.get("image_id")):
            raise HTTPException(400, "入力画像が設定されていません")
    if gen_mode == "inpaint":
        if not i2i_req.get("mask_id") or not input_store.get_path(i2i_req.get("mask_id")):
            raise HTTPException(400, "マスクが描かれていません。キャンバス上で修正したい箇所を塗ってください")
    if gen_mode == "adetailer" and not ad_active:
        raise HTTPException(400, "After Detailer の有効なユニット（検出モデル）がありません")
    if ad_active:
        rt = detector.runtime_status()
        if not rt["available"]:
            raise HTTPException(400, rt["error"] or "After Detailer の検出ランタイムが利用できません")
        dirs = adetailer_dirs()
        for u in ad_units_in:
            if u.get("enabled") and (u.get("model") or "").strip():
                if not detector.find_model_path(u["model"], dirs):
                    raise HTTPException(
                        400,
                        f"After Detailer の検出モデル「{u['model']}」が見つかりません。"
                        "設定の「モデル・フォルダ」を確認してください",
                    )

    # バッチ回数ぶんのループ前にバックエンド側のモデル・LoRA・追加モジュール一覧をまとめて取得
    avail_models = await b.list_models(prof) if req.checkpoint else None
    avail_loras = await b.list_loras()
    has_forge_mods = bool(prof.get("vae") or prof.get("text_encoder"))
    avail_modules = await b.list_modules() if (b.id == "forge" and has_forge_mods) else None

    managed = bool(CFG.get("auto_vram", False))
    if (managed or use_pipeline) and req.checkpoint:
        if avail_models is None:
            raise HTTPException(502, f"{b.label}に接続できません（起動状態やURLを確認してください）")
        if not b.resolve_model(req.checkpoint, avail_models):
            raise HTTPException(
                400,
                f"{b.label}から「{req.checkpoint}」が見えません。モデルフォルダ設定を確認してください",
            )

    sig = model_sig(pid, base, prof)
    m_bytes = await run_in_threadpool(estimate_model_bytes, pid, base, prof)

    st, warnings, missing, jobs_out = pstore(), [], [], []
    first_seed = None
    if managed or use_pipeline:
        s0 = base.get("seed")
        first_seed = s0 if (s0 is not None and s0 >= 0) else random.randint(0, 2**32 - 1)

    for i in range(count):
        p = dict(base)
        if first_seed is not None:
            p["seed"] = first_seed + i  # A1111と同じく1ずつずらす

        # 辞書・ワイルドカード・{a|b} を展開（1件ずつ別々に。バックエンド変換より前）
        templates = {}
        for key in ("positive", "negative"):
            if pexp.has_dynamic(p[key]):
                templates[key] = p[key]
                p[key], w = pexp.expand(p[key], st)
                warnings += [x for x in w if x not in warnings]

        # ADetailer 各ユニットの専用プロンプトも展開
        ad_for_job = None
        if ad_active:
            exp_units = []
            for u in ad_units_in:
                u2 = dict(u)
                if u2.get("enabled"):
                    upos = str(u2.get("prompt") or "")
                    uneg = str(u2.get("negative_prompt") or "")
                    if pexp.has_dynamic(upos):
                        upos, w = pexp.expand(upos, st)
                        warnings += [x for x in w if x not in warnings]
                    if pexp.has_dynamic(uneg):
                        uneg, w = pexp.expand(uneg, st)
                        warnings += [x for x in w if x not in warnings]
                    u2["expanded_prompt"] = upos
                    u2["expanded_negative"] = uneg
                exp_units.append(u2)
            ad_for_job = {**ad_req, "enabled": True, "units": exp_units}

        def _build_saved(saved_p):
            params = {
                k: saved_p.get(k)
                for k in (
                    "positive",
                    "negative",
                    "width",
                    "height",
                    "steps",
                    "cfg",
                    "sampler_name",
                    "scheduler",
                    "batch_size",
                    "checkpoint",
                    "seed",
                )
            }
            params.update(
                mode=gen_mode,
                backend=b.id,
                profile=pid,
                template=templates.get("positive"),
                negative_template=templates.get("negative"),
            )
            return params

        if use_pipeline:
            saved_params = _build_saved(p)
            pipe_spec = {
                "mode": gen_mode,
                "submit_params": dict(p),
                "saved_params": dict(saved_params),
                "i2i": dict(i2i_req),
                "adetailer": ad_for_job or {"enabled": False, "units": []},
            }
            jid = hub.enqueue_pipeline(
                b.id,
                pid,
                pipe_spec,
                prof,
                saved_params,
                sig=sig,
                model_bytes=m_bytes,
                save_mode=save_mode,
                available_models=avail_models,
                available_loras=avail_loras,
                available_modules=avail_modules,
            )
            jobs_out.append({"id": jid, "seed": p["seed"]})
            continue

        if managed:
            saved_params = _build_saved(p)
            jid = hub.enqueue_managed(
                b.id,
                pid,
                p,
                prof,
                saved_params,
                sig=sig,
                model_bytes=m_bytes,
                save_mode=save_mode,
                available_models=avail_models,
                available_loras=avail_loras,
                available_modules=avail_modules,
            )
            jobs_out.append({"id": jid, "seed": p["seed"]})
            continue

        def _register(job_id, number, saved_p, meta):
            merged_meta = dict(meta or {})
            merged_meta["model_sig"] = list(sig)
            merged_meta["model_bytes"] = m_bytes
            merged_meta["save_mode"] = save_mode
            hub.add(job_id, b.id, pid, number, _build_saved(saved_p), merged_meta)

        try:
            res = await b.submit(
                p,
                prof,
                _register,
                available_models=avail_models,
                available_loras=avail_loras,
                available_modules=avail_modules,
            )
        except BackendError as e:
            if not jobs_out:
                raise HTTPException(e.status_code, str(e))
            warnings.append(f"{i + 1}件目以降を積めませんでした: {e}")
            break

        if first_seed is None:
            first_seed = res["seed"]
        missing += [x for x in res.get("missing", []) if x not in missing]
        jobs_out.append({"id": res["id"], "seed": res["seed"]})

    await hub.send_queue()
    return {
        "jobs": jobs_out,
        "seed": first_seed,
        "missing": missing,
        "warnings": warnings,
        "backend": b.id,
        "profile": pid,
        "mode": gen_mode,
    }


# ---------- キュー ----------
@app.get("/api/queue")
async def get_queue():
    return hub.summary()


@app.delete("/api/queue/{prompt_id}")
async def cancel_job(prompt_id: str):
    if not await hub.cancel(prompt_id):
        raise HTTPException(404, "もう終わっています")
    return {"ok": True}


@app.delete("/api/queue")
async def cancel_all():
    await hub.cancel_all()
    return {"ok": True}


# ---------- 辞書・ワイルドカード（素材） ----------
@app.get("/api/sozai")
async def sozai():
    st = pstore()
    wcs = []
    for name, v in st.wildcards().items():
        ud, uw = set(), set()
        for ln in v["lines"]:
            d, w = pexp.refs_of(ln)
            ud.update(d)
            uw.update(w)
        wcs.append({
            "name": name,
            "file": v["file"],
            "editable": v["editable"],
            "count": len(v["lines"]),
            "samples": [ln[:60] for ln in v["lines"][:5]],
            "uses_dict": sorted(ud),
            "uses_wild": sorted(uw),
        })
    return {
        "dict": st.load_dict(),
        "wildcards": wcs,
        "wildcards_dir": str(wildcard_root()),
        "dir_ok": wildcard_root().is_dir(),
    }


class DictEntry(BaseModel):
    name: str
    category: str = ""
    content: str = ""
    memo: str = ""
    old_name: str | None = None


@app.put("/api/dict")
async def put_dict(e: DictEntry):
    name = e.name.strip().lstrip("$")
    if not re.fullmatch(rf"[{pexp.NAME_CH}]+", name):
        raise HTTPException(400, "名前に使えるのは英数字・_・-・日本語です（空白や記号は使えません）")
    st = pstore()
    entries = st.load_dict()
    old = (e.old_name or "").lstrip("$") or None
    if name != old and any(x["name"] == name for x in entries):
        raise HTTPException(409, f"「${name}」はもうあります")
    entries = [x for x in entries if x["name"] != (old or name)]
    entries.append({"name": name, "category": e.category.strip(), "content": e.content.strip(), "memo": e.memo.strip()})
    st.save_dict(entries)
    return {"ok": True, "name": name}


@app.delete("/api/dict/{name}")
async def delete_dict(name: str):
    st = pstore()
    st.save_dict([x for x in st.load_dict() if x["name"] != name])
    return {"ok": True}


@app.get("/api/wildcards/{name:path}")
async def get_wildcard(name: str):
    st = pstore()
    v = st.wildcards().get(name)
    if not v:
        raise HTTPException(404, "ワイルドカードが見つかりません")
    raw = st.wildcard_raw(name) if v.get("editable") else None
    return {"name": name, **v, **({"raw": raw.rstrip("\r\n")} if raw is not None else {})}


class WildText(BaseModel):
    text: str
    old_name: str | None = None


@app.put("/api/wildcards/{name:path}")
async def put_wildcard(name: str, w: WildText):
    st = pstore()
    try:
        path = st.wildcard_path(name)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if w.old_name and w.old_name != name:
        if path.exists():
            raise HTTPException(409, f"「__{name}__」はもうあります")
        old = st.wildcard_path(w.old_name)
        if old.exists():
            old.unlink()
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = [ln.rstrip() for ln in w.text.splitlines()]
    path.write_text("\n".join(lines).strip() + "\n", encoding="utf-8")
    return {"ok": True}


@app.delete("/api/wildcards/{name:path}")
async def delete_wildcard(name: str):
    try:
        path = pstore().wildcard_path(name)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if path.exists():
        path.unlink()
    return {"ok": True}


# ---------- プリセット（プロンプト全体を名前で保存。呼び出すと置き換え） ----------
def load_presets():
    try:
        return json.loads(PRESET_PATH.read_text(encoding="utf-8")).get("presets", [])
    except Exception:
        return []


def save_presets(items):
    USERDATA_DIR.mkdir(parents=True, exist_ok=True)
    items = sorted(items, key=lambda x: x["name"].lower())
    PRESET_PATH.write_text(json.dumps({"presets": items}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


@app.get("/api/presets")
async def get_presets():
    return {"presets": load_presets()}


class PresetReq(BaseModel):
    name: str
    positive: str = ""
    negative: str = ""
    thumb: str | None = None
    old_name: str | None = None
    overwrite: bool = False


@app.put("/api/presets")
async def put_preset(req: PresetReq):
    name = req.name.strip()
    if not name:
        raise HTTPException(400, "名前を入れてください")
    if req.thumb and not req.thumb.startswith("/api/out/"):
        raise HTTPException(400, "サムネイルには保存済みの生成画像を使ってください")
    items = load_presets()
    clash = any(x["name"] == name for x in items) and name != (req.old_name or None)
    if clash and not req.overwrite:
        raise HTTPException(409, f"「{name}」はもうあります")
    items = [x for x in items if x["name"] not in (name, req.old_name)]
    items.append({"name": name, "positive": req.positive, "negative": req.negative, "thumb": req.thumb or None})
    save_presets(items)
    return {"ok": True, "name": name}


@app.delete("/api/presets/{name}")
async def delete_preset(name: str):
    save_presets([x for x in load_presets() if x["name"] != name])
    return {"ok": True}


class ExpandReq(BaseModel):
    text: str
    n: int = 3


@app.post("/api/expand")
async def expand_preview(req: ExpandReq):
    st, out, warns = pstore(), [], []
    for _ in range(max(1, min(req.n, 10))):
        t, w = pexp.expand(req.text, st)
        out.append(t)
        warns += [x for x in w if x not in warns]
    return {"results": out, "warnings": warns}


# ---------- ギャラリー（保存済み・一時保存・ボツ箱） ----------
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


@app.get("/api/gallery")
async def gallery_list(
    q: str = "",
    day: str = "",
    model: str = "",
    lora: str = "",
    scope: str = "saved",
    trash: bool = False,
    offset: int = 0,
    limit: int = 200,
):
    eff_scope = "trash" if (scope == "saved" and trash) else scope
    r = await run_in_threadpool(gallery.query, q, day, model, lora, eff_scope, max(0, offset), max(1, min(limit, 500)))
    r["items"] = [with_ckpt(x) for x in r["items"]]
    r["trash_keep_days"] = int(CFG.get("trash_keep_days", 0) or 0)
    return r


@app.get("/api/gallery/item/{rel:path}")
async def gallery_item(rel: str, temp: bool = False):
    it = await run_in_threadpool(lambda: gallery.get(rel, is_temp=temp))
    if not it:
        raise HTTPException(404, "画像が見つかりません")
    return with_ckpt(it)


class TrashReq(BaseModel):
    rels: list[str]
    trash: bool = True  # False でボツ箱から戻す


@app.post("/api/gallery/trash")
async def gallery_trash(req: TrashReq):
    moved, errors = {}, []
    for rel in req.rels:
        try:
            moved[rel] = gallery.move(rel, req.trash)
        except Exception as e:
            errors.append(f"{rel}: {e}")
    return {"moved": moved, "errors": errors}


@app.post("/api/gallery/trash/clear")
async def gallery_trash_clear():
    deleted = await run_in_threadpool(gallery.clear_trash)
    return {"ok": True, "deleted": deleted}


class TempRelsReq(BaseModel):
    rels: list[str]


@app.post("/api/gallery/promote")
async def gallery_promote(req: TempRelsReq):
    """一時保存画像を通常保存フォルダへ移動する"""
    promoted, errors = {}, []
    for rel in req.rels:
        try:
            _troot, src = gallery.temp_path(rel)
            if not src.is_file():
                raise FileNotFoundError(rel)
            info = gallery.get(rel, is_temp=True)
            seed = ((info or {}).get("params") or {}).get("seed")
            new_rel, _dst = await hub.promote_temp_file(src, seed=seed)
            gallery.temp_items.pop(rel, None)
            new_item = await run_in_threadpool(lambda: gallery.get(new_rel, is_temp=False))
            promoted[rel] = with_ckpt(new_item) if new_item else {"rel": new_rel, "url": f"/api/out/{new_rel}", "temp": False, "trash": False}
        except Exception as e:
            errors.append(f"{rel}: {e}")
    return {"promoted": promoted, "errors": errors}


@app.post("/api/gallery/temp/delete")
async def gallery_temp_delete(req: TempRelsReq):
    deleted, errors = [], []
    for rel in req.rels:
        try:
            gallery.delete_temp(rel)
            deleted.append(rel)
        except Exception as e:
            errors.append(f"{rel}: {e}")
    return {"deleted": deleted, "errors": errors}


@app.post("/api/gallery/temp/clear")
async def gallery_temp_clear():
    deleted = await run_in_threadpool(_cleanup_temp_all)
    return {"ok": True, "deleted": deleted}


class RevealReq(BaseModel):
    rel: str = ""
    temp: bool = False


@app.post("/api/gallery/reveal")
async def gallery_reveal(req: RevealReq):
    """エクスプローラーで開く（画像を選んだ状態で）"""
    root = (temp_root() if req.temp else output_root()).resolve()
    f = (root / req.rel).resolve() if req.rel else root
    if f != root and root not in f.parents:
        raise HTTPException(400, "場所が不正です")
    if not f.exists():
        raise HTTPException(404, "見つかりません")
    subprocess.Popen(["explorer", f"/select,{f}"] if f.is_file() else ["explorer", str(f)])
    return {"ok": True}


@app.get("/api/othumb/{rel:path}")
async def out_thumb(rel: str):
    """保存した画像の縮小版（.cache/thumbs にキャッシュ）"""
    root = output_root().resolve()
    src = (root / rel).resolve()
    if root not in src.parents or not src.is_file() or src.suffix.lower() not in IMG_EXT:
        raise HTTPException(404)
    key = f"out/{rel}".replace(":", "_")
    dst = THUMB_DIR / f"{zlib.crc32(key.encode()):08x}-{int(src.stat().st_mtime)}.jpg"
    if not dst.exists():
        try:
            await run_in_threadpool(make_thumb, src, dst)
        except Exception:
            return FileResponse(src)
    return FileResponse(dst, headers={"Cache-Control": "max-age=604800"})


@app.get("/api/out/{rel:path}")
async def out_file(rel: str):
    root = output_root().resolve()
    f = (root / rel).resolve()
    if root not in f.parents or not f.is_file():
        raise HTTPException(404, "画像が見つかりません")
    return FileResponse(f)


@app.get("/api/tthumb/{rel:path}")
async def temp_thumb(rel: str):
    """一時保存画像の縮小版（.cache/thumbs_temp にキャッシュ）"""
    root = temp_root().resolve()
    src = (root / rel).resolve()
    if root not in src.parents or not src.is_file() or src.suffix.lower() not in IMG_EXT:
        raise HTTPException(404)
    key = f"temp/{rel}".replace(":", "_")
    dst = TEMP_THUMB_DIR / f"{zlib.crc32(key.encode()):08x}-{int(src.stat().st_mtime)}.jpg"
    if not dst.exists():
        try:
            await run_in_threadpool(make_thumb, src, dst)
        except Exception:
            return FileResponse(src)
    return FileResponse(dst, headers={"Cache-Control": "no-cache"})


@app.get("/api/temp/{rel:path}")
async def temp_file(rel: str):
    root = temp_root().resolve()
    f = (root / rel).resolve()
    if root not in f.parents or not f.is_file():
        raise HTTPException(404, "一時画像が見つかりません")
    return FileResponse(f, headers={"Cache-Control": "no-cache"})


# ---------- Danbooru タグ補完 ----------
tag_vocab = tagdb.TagVocab(BASE / ".cache")
tag_updater = tagdb.TagUpdater(tag_vocab)


def _tag_min() -> int:
    return int(CFG.get("tag_min_count") or tagdb.DEFAULT_MIN_COUNT)


@app.get("/api/tags/vocab")
async def tags_vocab(request: Request):
    """補完用のタグ一覧（gzip 済み）。作れないときは 404 で、画面側はタグ補完だけ無効にする"""
    meta = await run_in_threadpool(tag_vocab.ensure, _tag_min())
    if not meta:
        raise HTTPException(404, tag_vocab.error or "タグ一覧がありません")
    etag = tagdb.TagVocab.etag(meta)
    headers = {"ETag": etag, "Cache-Control": "no-cache", "Vary": "Accept-Encoding"}
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    if "gzip" in (request.headers.get("accept-encoding") or ""):
        return FileResponse(tag_vocab.gz_path, media_type="application/json", headers={**headers, "Content-Encoding": "gzip"})
    return FileResponse(tag_vocab.json_path, media_type="application/json", headers=headers)


@app.get("/api/tags/source")
async def tags_source():
    """設定画面用：今の一覧（同梱版か取得済みか・別名の有無・データの日付）と、更新の進み具合"""
    meta = await run_in_threadpool(tag_vocab.ensure, _tag_min())
    keys = ("src", "count", "has_alias", "data_date", "fetched_at", "min_count", "min_count_note")
    return {"current": {k: meta.get(k) for k in keys} if meta else None,
            "error": "" if meta else tag_vocab.error,
            "update": tag_updater.status(),
            "sources": [{"name": v[0], "url": "https://huggingface.co/datasets/" + v[0]} for v in tagdb.SOURCES.values()]}


@app.post("/api/tags/update")
async def tags_update():
    """Hugging Face から元データを取ってきて一覧を作り直す（裏で進む。進み具合は /api/tags/source）"""
    tag_updater.start(_tag_min())
    return tag_updater.status()


TAG_USER_PATH = USERDATA_DIR / "tag_alias_user.json"


def _load_tag_user() -> dict:
    try:
        d = json.loads(TAG_USER_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        d = {}
    return {k: [p for p in d.get(k, []) if isinstance(p, dict) and p.get("alias") and p.get("tag")] for k in ("hidden", "added")}


class TagAliasPair(BaseModel):
    alias: str
    tag: str


class TagUserReq(BaseModel):
    hidden: list[TagAliasPair] = []
    added: list[TagAliasPair] = []


@app.get("/api/tags/user")
async def tags_user_get():
    """日本語補完のユーザー設定：hidden = 出さない alias→タグ、added = 自分で登録した 日本語→タグ"""
    return _load_tag_user()


@app.put("/api/tags/user")
async def tags_user_put(req: TagUserReq):
    def clean(pairs):
        seen, out = set(), []
        for p in pairs:
            a, t = p.alias.strip(), p.tag.strip()
            if a and t and (a, t) not in seen and len(a) <= 40:
                seen.add((a, t)); out.append({"alias": a, "tag": t})
        return out
    data = {"hidden": clean(req.hidden), "added": clean(req.added)}
    TAG_USER_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return data


# ---------- 設定 ----------
@app.get("/api/config")
async def get_config():
    c = {k: v for k, v in CFG.items() if k != "civitai_api_key"}  # キーそのものは画面に返さない
    return {
        **c,
        "output_dir": str(output_root()),
        "temp_dir": CFG.get("temp_dir") or "",
        "temp_dir_default": str(output_root() / "_temp"),
        "wildcards_dir": str(wildcard_root()),
        "adetailer_dir": CFG.get("adetailer_dir") or "",
        "adetailer_dirs_auto": [str(d) for d in adetailer_dirs()],
        "civitai_key_set": bool(civitai_api_key()),
    }


class ProfileCfg(BaseModel):
    checkpoint_dir: str = ""
    lora_dir: str = ""
    vae_dir: str = ""
    text_encoder_dir: str = ""
    vae: str | None = None            # None のときは今の選択のまま（生成画面で選ぶ）
    text_encoder: str | None = None
    comfy_workflow: str = "txt2img"
    tag_style: dict | None = None     # None のときは今の設定のまま


class ConfigReq(BaseModel):
    backend: str | None = None
    profile: str | None = None
    comfy: str
    forge: str = DEFAULT_FORGE
    ollama: str
    profiles: dict[str, ProfileCfg] | None = None
    checkpoint_dir: str = ""
    lora_dir: str = ""
    output_dir: str = ""
    temp_dir: str = ""
    wildcards_dir: str = ""
    adetailer_dir: str | None = None
    civitai_api_key: str | None = None  # None のときは変更しない
    auto_vram: bool | None = None
    auto_vram_ollama: bool | None = None
    auto_vram_margin_gb: float | None = None
    trash_keep_days: int | None = None
    temp_on_start: str | None = None
    tag_min_count: int | None = None
    tag_categories: list[int] | None = None


@app.put("/api/config")
async def put_config(req: ConfigReq):
    out_candidate = Path(req.output_dir.strip() or (BASE.parent / "outputs"))
    temp_str = req.temp_dir.strip()
    if temp_str:
        if not is_safe_temp_dir(Path(temp_str), out_candidate):
            raise HTTPException(
                400,
                "一時保存フォルダには、画像の保存先と同じ場所・親フォルダ・ドライブ直下・ボツ箱（_trash）は指定できません",
            )

    comfy_changed = CFG.get("comfy", "") != req.comfy.strip()
    CFG["comfy"] = req.comfy.strip()
    CFG["forge"] = req.forge.strip()
    CFG["ollama"] = req.ollama.strip()
    if req.backend in hub.backends:
        CFG["backend"] = req.backend
    if req.auto_vram is not None:
        CFG["auto_vram"] = bool(req.auto_vram)
    if req.auto_vram_ollama is not None:
        CFG["auto_vram_ollama"] = bool(req.auto_vram_ollama)
    if req.auto_vram_margin_gb is not None:
        CFG["auto_vram_margin_gb"] = round(max(0.0, min(float(req.auto_vram_margin_gb), 32.0)), 2)
    purge_now = False
    if req.trash_keep_days is not None:
        new_days = _clamp_int(req.trash_keep_days, 0, 0, 3650)
        purge_now = new_days != CFG.get("trash_keep_days")
        CFG["trash_keep_days"] = new_days
    if req.temp_on_start in ("delete", "trash"):
        CFG["temp_on_start"] = req.temp_on_start

    if req.profiles is not None:
        for pid, meta in PROFILE_DEFS.items():
            pc = req.profiles.get(pid)
            if not pc:
                continue
            old = CFG["profiles"].get(pid, {})
            CFG["profiles"][pid] = {
                "label": meta["label"],
                "checkpoint_dir": pc.checkpoint_dir.strip(),
                "lora_dir": pc.lora_dir.strip(),
                "vae_dir": pc.vae_dir.strip(),
                "text_encoder_dir": pc.text_encoder_dir.strip() if meta["needs_components"] else "",
                "vae": (pc.vae if pc.vae is not None else old.get("vae", meta["default_vae"])).strip(),
                "text_encoder": (pc.text_encoder if pc.text_encoder is not None else old.get("text_encoder", meta["default_text_encoder"])).strip()
                if meta["needs_components"] else "",
                "comfy_workflow": pc.comfy_workflow.strip() or meta["comfy_workflow"],
                "forge_preset": meta["forge_preset"],
                # 送られてこなかった項目（タグ補完の設定など）は今の値を引き継ぐ
                **_tag_profile_cfg({"tag_style": pc.tag_style if pc.tag_style is not None else old.get("tag_style")}),
            }
    else:
        # 旧形式のリクエスト互換
        pid = active_profile_id()
        CFG["profiles"][pid]["checkpoint_dir"] = req.checkpoint_dir.strip()
        CFG["profiles"][pid]["lora_dir"] = req.lora_dir.strip()

    if req.profile and req.profile in CFG["profiles"]:
        CFG["profile"] = req.profile
    elif CFG.get("profile") not in CFG["profiles"]:
        CFG["profile"] = next(iter(CFG["profiles"]))

    CFG["output_dir"] = req.output_dir.strip()
    CFG["temp_dir"] = temp_str
    CFG["wildcards_dir"] = req.wildcards_dir.strip()
    if req.adetailer_dir is not None:
        CFG["adetailer_dir"] = req.adetailer_dir.strip()
    if req.civitai_api_key is not None:
        CFG["civitai_api_key"] = req.civitai_api_key.strip()
    if req.tag_min_count is not None:
        CFG["tag_min_count"] = _clamp_int(req.tag_min_count, tagdb.DEFAULT_MIN_COUNT, 1, 100000)
    if req.tag_categories is not None:
        CFG["tag_categories"] = [c for c in tagdb.CATEGORIES if c in req.tag_categories]

    _ckpt_map["t"] = 0.0
    gallery.invalidate()
    save_cfg()
    purged = await run_in_threadpool(_purge_trash) if purge_now else 0

    warn = []
    for pid, prof in CFG["profiles"].items():
        lbl = prof.get("label") or pid
        for flabel, key in (("チェックポイントのフォルダ", "checkpoint_dir"), ("LoRAのフォルダ", "lora_dir")):
            d = (prof.get(key) or "").strip()
            if d and not Path(d).is_dir():
                warn.append(f"[{lbl}] {flabel}が見つかりません: {d}")

    if comfy_changed:
        await hub.reconnect("comfy")
    return {"ok": True, "warnings": warn, "purged": purged}


@app.get("/api/view")
async def view(filename: str, subfolder: str = "", type: str = "output"):
    r = await comfy_backend.view(filename, subfolder, type)
    if r.status_code != 200:
        raise HTTPException(r.status_code, "画像が見つかりません")
    return Response(
        r.content,
        media_type=r.headers.get("content-type", "image/png"),
        headers={"Cache-Control": "max-age=86400"},
    )


@app.post("/api/interrupt")
async def interrupt():
    await get_backend().interrupt_active()
    return {"ok": True}


# ---------- 解放 ----------
@app.post("/api/free/backend")
async def free_active_backend():
    b = get_backend()
    return await b.free_memory()


@app.post("/api/free/comfy")
async def free_comfy():
    return await comfy_backend.free_memory()


@app.post("/api/free/forge")
async def free_forge():
    return await forge_backend.free_memory()


@app.post("/api/free/ollama")
async def free_ollama():
    names = await _unload_ollama_models()
    vram.invalidate()
    return {"ok": True, "unloaded": names}


# ---------- 進捗・プレビュー・キューの配信（共通 WebSocket） ----------
@app.websocket("/ws")
async def ws_clients(ws: WebSocket):
    await ws.accept()
    hub.clients.add(ws)
    try:
        await ws.send_text(json.dumps({"type": "hub_queue", "data": hub.summary()}, ensure_ascii=False))
        while True:
            await ws.receive_text()
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        hub.clients.discard(ws)


# ---------- LLM（Ollama）機能 ----------
llm.setup(http=http, ollama_url=ollama, userdata=USERDATA_DIR,
          profile_kind=lambda pid: "anima" if (pid or active_profile_id()) == "anima" else "sdxl")
app.include_router(llm.router)


# Windows 環境の一部で .js が text/plain と判定され ES Modules がブロックされるのを防ぐ
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/css", ".css")


class NoCacheStaticFiles(StaticFiles):
    async def get_response(self, path: str, scope):
        res = await super().get_response(path, scope)
        if res.status_code == 200:
            res.headers["Cache-Control"] = "no-cache"
        return res


app.mount("/", NoCacheStaticFiles(directory=BASE / "static", html=True), name="static")

if __name__ == "__main__":
    host, port = CFG.get("host", "127.0.0.1"), CFG.get("port", 7861)
    print(f"customUI hub: http://{host}:{port}")
    uvicorn.run(app, host=host, port=port)
