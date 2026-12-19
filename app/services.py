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

from modellib import civdl
from system import engines
from prompt import llm
from modellib import modelmgr
from modellib import modelupdate
from prompt import promptexpand as pexp
from prompt import sheetmigrate
from system import vram
from backends import ComfyBackend, ForgeBackend
from gen.gallery import Gallery
from gen.inputs import InputStore
from gen.jobs import MIN_SELF_VRAM, Hub
from modellib.modelscan import estimate_model_bytes, scan_items
from paths import ROOT
from core.settings import (
    CFG,
    DICT_PATH,
    MODEL_REG_PATH,
    PRESET_PATH,
    SHEET_PATH,
    UI_STATE_PATH,
    USERDATA_DIR,
    PROFILE_DEFS,
    TEMP_THUMB_DIR,
    WORKFLOW_DIRS,
    active_profile_id,
    adetailer_dirs,
    backend_enabled,
    civitai_api_key,
    comfy_url,
    forge_url,
    llm_enabled,
    ollama,
    output_root,
    pstore,
    sam_dirs,
    temp_root,
    wildcard_root,
)
from core.i18n import tr

pexp.ensure_starter(pstore())

http = httpx.AsyncClient(timeout=60)
hub = Hub(output_root, ROOT / ".cache" / "jobs.json", temp_root)
hub.save_patterns = lambda: (CFG.get("save_dir_pattern", "[date]"), CFG.get("save_name_pattern") or "[number]-[seed]")
hub.gen_time_in_png = lambda: bool(CFG.get("gen_time_in_png"))
hub.profile_label = lambda pid: (PROFILE_DEFS.get(pid) or {}).get("label") or pid or ""
comfy_backend = ComfyBackend(http, comfy_url, hub, WORKFLOW_DIRS)
forge_backend = ForgeBackend(http, forge_url, hub)
hub.register_backend(comfy_backend)
hub.register_backend(forge_backend)


async def ollama_loaded() -> list[str]:
    r = await http.get(f"{ollama()}/api/ps", timeout=5)
    r.raise_for_status()
    return [m["name"] for m in r.json().get("models", []) if m.get("name")]


async def unload_ollama_models(wait: float = 0.0) -> list[str]:
    """Ollama のモデルをメモリから降ろす。降ろした（降ろそうとした）モデル名を返す。
    作りかけの依頼があると Ollama は作り終わるまで降ろさない（ps に Stopping... と出る）ので、先に打ち切る。
    wait 秒まで、実際に降りたかを確かめて待つ"""
    if not ollama():
        return []
    if llm.cancel_inflight():
        await asyncio.sleep(0.3)
    names = await ollama_loaded()
    for n in names:
        await http.post(f"{ollama()}/api/generate", json={"model": n, "keep_alive": 0}, timeout=15)
    deadline = time.monotonic() + wait
    while names and time.monotonic() < deadline:
        await asyncio.sleep(0.5)
        try:
            if not set(names) & set(await ollama_loaded()):
                break
        except Exception:
            break
    return names


def _ollama_name(n: str) -> str:
    return n if ":" in n else n + ":latest"


async def prepare_vram_for_llm(model: str):
    """自動 VRAM がオンなら、LLM の前に VRAM の空きを確かめ、足りなければ画像生成側のメモリを空ける。
    画像の生成の前にだけ働いていたので、「画像を生成したあと LLM」の順だと Ollama が VRAM に入りきらず、
    CPU に回されて極端に遅くなっていた。生成中のバックエンドは邪魔しない"""
    if not CFG.get("auto_vram", False) or not ollama():
        return
    try:
        want = _ollama_name(model)
        if want in {_ollama_name(n) for n in await ollama_loaded()}:
            return  # すでに載っている
        r = await http.get(f"{ollama()}/api/tags", timeout=5)
        size = next((int(m.get("size") or 0) for m in r.json().get("models", []) if _ollama_name(m.get("name") or "") == want), 0)
    except Exception:
        return
    if not size:
        return
    # 本体に加えて、文脈（KV キャッシュ）などの分を少し見込む
    needed = int(size * 1.2) + int(max(0.0, float(CFG.get("auto_vram_margin_gb", 2.0))) * 1024 ** 3)

    async def free_now():
        vram.invalidate()
        mem = await asyncio.to_thread(vram.gpu_memory, force=True)
        return None if not mem or mem.get("free") is None else int(mem["free"])

    free = await free_now()
    if free is None or free >= needed:
        return
    for b in hub.backends.values():
        try:
            st = await b.status()
            if not st.get("ok"):
                continue
            used = st.get("vram_used_self")
            if used is not None and used < MIN_SELF_VRAM:
                continue
            if await b.is_busy():
                continue
            await b.free_memory()
        except Exception:
            continue
        hub.clear_loaded_model(b.id)
        await hub.notify(tr("server.llm.freedForLlm", label=b.label))
        await asyncio.sleep(0.5)
        free = await free_now()
        if free is None or free >= needed:
            return


hub.vram_cfg_fn = lambda: {
    "enabled": bool(CFG.get("auto_vram", False)),
    "ollama": bool(CFG.get("auto_vram_ollama", True)) and llm_enabled(),
    "margin_gb": float(CFG.get("auto_vram_margin_gb", 2.0)),
}
hub.free_ollama_fn = lambda: unload_ollama_models(wait=5.0)

input_store = InputStore(ROOT / ".cache" / "inputs")


hub.input_store = input_store
hub.adetailer_dirs_fn = adetailer_dirs
hub.sam_dirs_fn = sam_dirs
hub.estimate_bytes_fn = estimate_model_bytes
hub.prompt_store_fn = pstore

gallery = Gallery(output_root, temp_root, ROOT / ".cache" / "gallery.json")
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


def migrate_sheet_syntax():
    """LoRA シートの記号を @ から % に変えたときの、保存済みデータの書き換え（1 回だけ。prompt/sheetmigrate.py）"""
    try:
        sheetmigrate.run(USERDATA_DIR, [DICT_PATH, PRESET_PATH, UI_STATE_PATH, SHEET_PATH], wildcard_root())
    except Exception as e:
        print(f"[PrismUI] Failed to update LoRA sheet syntax in saved data: {e}")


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
        new_root: Path | None = None
        new_rel: str | None = None
        new_entry_id: str | None = None
        for spec in roots:
            if spec["kind"] != kind:
                continue
            rpath = Path(spec["root"]).resolve()
            if rpath in dest_res.parents:
                rel = dest_res.relative_to(rpath).as_posix()
                sha = ((task.get("_info") or {}).get("Hashes") or {}).get("SHA256") or ""
                entry = model_registry.upsert_single(
                    kind=kind,
                    root=Path(spec["root"]),
                    rel=rel,
                    profiles=spec["profiles"] or ([pid] if pid else []),
                    root_label=spec["root_label"],
                    sha256=sha.lower() or None,
                )
                new_root = Path(spec["root"])
                new_rel = rel
                new_entry_id = entry.get("id")
                break
        replace_meta = task.get("_replace")
        if replace_meta:
            if not new_root or not new_rel:
                old_root_str = str(replace_meta.get("old_root") or "").strip()
                if old_root_str:
                    old_root = Path(old_root_str)
                    try:
                        new_rel = dest_res.relative_to(old_root.resolve()).as_posix()
                        new_root = old_root
                    except Exception:
                        new_root = dest.parent
                        new_rel = dest.name
                else:
                    new_root = dest.parent
                    new_rel = dest.name
            res = modelupdate.finalize_replacement(
                registry=model_registry,
                replace_meta=replace_meta,
                new_root=new_root,
                new_rel=new_rel,
                new_entry_id=new_entry_id,
                new_version_id=task.get("version_id"),
            )
            task["replace_result"] = res
            if res.get("warnings"):
                extra = " / ".join(res["warnings"])
                task["warning"] = f"{task['warning']} / {extra}" if task.get("warning") else extra
    except Exception as e:
        if task.get("_replace"):
            msg = tr("server.modelUpdate.postProcessFailed", e=e)
            task["warning"] = f"{task['warning']} / {msg}" if task.get("warning") else msg
            task.setdefault("replace_result", {
                "old_rel": str(task["_replace"].get("old_rel") or ""),
                "new_rel": Path(task.get("dest") or "").name,
                "old_entry_id": task["_replace"].get("entry_id"),
                "new_entry_id": None,
                "same_path": False,
                "old_deleted": False,
                "freed_bytes": 0,
                "meta_carried": False,
                "refs_updated": {"dict": [], "presets": [], "param_presets": []},
                "warnings": [msg],
            })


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


# PrismUI で入れたエンジンの起動管理（engines.py）。状態は /ws で画面に流す
engines.manager.broadcast = hub.broadcast
engines.manager.reconnect = hub.reconnect
engines.manager.on_cfg_changed = invalidate_ckpt_map
hub.engine_state_fn = engines.manager.state_of   # 起動が終わる前に積んだ生成を待たせる（14 章）


async def autostart_backend(request=None):
    """PrismUI の起動時・バックエンドを切り替えたあと。今のバックエンドが PrismUI で管理しているエンジンなら起動を始める
    （14 章。設定でオフなら起動しない）。request があるときは、この PC からの操作のときだけ起動する（10 章）"""
    if request is not None and engines.local_problem(request):
        return
    try:
        await engines.manager.autostart(active_backend_id())
    except Exception:
        pass


async def engine_pending(b, request) -> bool:
    """生成するバックエンドが PrismUI で管理しているエンジンで、まだ使えないなら起動を始め、生成をキューで待たせる（14 章）。
    待たせるなら True。別の PC からの操作では起動も待ちもしない（起動済みのエンジンだけを使える。
    起動中でも、今までどおり「接続できません」になる。画面の /api/status の startable と揃える）"""
    m = engines.manager
    if not m.startable(b.id) or engines.local_problem(request):
        return False
    st = m.state_of(b.id)
    if st == "ready":
        return False
    if st == "starting":
        return True
    return await m.ensure_started(b.id)

_bg_tasks: set[asyncio.Task] = set()


def models_changed(kinds):
    """LoRA・チェックポイントを入れた・消したあとに呼ぶ（イベントループから）。
    Forge Neo は呼ばないと一覧を読み直さないので、印を付け、使う設定なら裏で読み直させる
    （時間がかかることがあるので待たない）。Forge が動いていない・生成中で読み直せなかったときは、
    次に一覧を取るときに読み直させる。ComfyUI は自分で読み直すので何もしない"""
    kinds = set(kinds)
    jobs = []
    if "lora" in kinds:
        forge_backend.mark_loras_stale()
        jobs.append(forge_backend.refresh_loras)
    if "ckpt" in kinds:
        forge_backend.mark_models_stale()
        jobs.append(forge_backend.refresh_models)
    if not (jobs and backend_enabled("forge") and forge_backend.url()):
        return  # 使わない設定なら、印だけ付けておく（あとで使うようにしたときに読み直す）
    for job in jobs:
        t = asyncio.create_task(job())
        _bg_tasks.add(t)
        t.add_done_callback(_bg_tasks.discard)


async def _after_download_done(task):
    models_changed([task.get("kind")])


downloader = civdl.Downloader(hub.broadcast, lambda: civitai_api_key() or None,
                              ROOT / ".cache" / "downloads.json", on_done=_on_download_done,
                              after_done=_after_download_done)
