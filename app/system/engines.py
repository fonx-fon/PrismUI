"""エンジン（ComfyUI / Forge Neo）を PrismUI フォルダの中に入れ、起動・停止を管理する（docs/engine-install.md）

- 置き場所はすべて PrismUI フォルダの中（engines/・models/・.tools/）。PC 全体の設定は変えない
- エンジンは窓を出さずに子プロセスとして起動し、出力は logs/ に残す。エンジンごとに別のジョブオブジェクトに入れ、
  PrismUI が落ちても孫プロセスまで止まるようにする（KILL_ON_JOB_CLOSE）。「停止」もジョブを閉じて止める
- 導入の最後（初回起動で API が返ったあと）に「導入完了」の印を書く。印のないフォルダは途中で止まったものとみなし、作り直す
- 画面に出す文言は持たない（失敗の理由は tr() で作る。状態はコードで返す）
"""
import asyncio
import hashlib
import json
import os
import platform
import shutil
import socket
import stat
import subprocess
import sys
import time
import urllib.request
import zipfile
from pathlib import Path

import httpx

import applog
from system import vram
from core.i18n import tr
from paths import APP_DIR, ROOT
from core.settings import CFG, DEFAULT_ENGINE_PORT, DIR_KEYS, ENGINE_IDS, MODELS_DIR, PROFILE_DEFS, backend_enabled, save_cfg
from core.util import atomic_write_json

SUPPORTED = sys.platform == "win32"

TOOLS = ROOT / ".tools"
ENGINES_DIR = ROOT / "engines"
CACHE = ENGINES_DIR / "cache"
MANIFEST_PATH = APP_DIR / "engines.json"
UV_CONFIG = APP_DIR / "scripts" / "uv-isolated.toml"
STATE_PATH = ROOT / ".cache" / "engines" / "install.json"
GIT_EXE = TOOLS / "git" / "cmd" / "git.exe"
UV_EXE = TOOLS / "uv" / "uv.exe"
MARKER = ".prismui-installed.json"

ENGINE_DEFS = {
    "comfy": {"label": "ComfyUI", "dir": "ComfyUI", "venv": ".venv", "ready": "/system_stats", "seed": False, "gb": 3},
    "forge": {"label": "Forge Neo", "dir": "Forge-Neo", "venv": "venv", "ready": "/sdapi/v1/options", "seed": True, "gb": 4},
}
TOOLS_GB = 7          # Python・torch のキャッシュ・git など（2 つのエンジンで共有）
SPARE_GB = 3          # 余裕
MAX_BASE_PATH = 80    # PrismUI フォルダのパスの長さの上限（venv の中は深いので、Windows の 260 文字を超えないように）
READY_TIMEOUT = 30 * 60   # 初回起動の待ち時間の上限（Forge Neo は内蔵拡張の依存を入れる）

# models/ の下に先に作るフォルダ（StabilityMatrix と同じ分け方。setupwiz・detector の推測がそのまま効く）
MODEL_SUBDIRS = (
    "StableDiffusion", "DiffusionModels", "Lora", "VAE", "TextEncoders", "ESRGAN", "Embeddings",
    "ControlNet", "ClipVision", "Ultralytics/bbox", "Ultralytics/segm", "Sams",
)

# 子プロセスに残す PC の環境変数（プロキシの下で要りそうなネットの設定だけ）。ほかの UV_*・PIP_* は消す
KEEP_UV = {"UV_NATIVE_TLS", "UV_HTTP_TIMEOUT", "UV_HTTP_RETRIES", "UV_REQUEST_TIMEOUT",
           "UV_CONCURRENT_DOWNLOADS", "UV_CONCURRENT_BUILDS", "UV_CONCURRENT_INSTALLS"}
KEEP_PIP = {"PIP_PROXY", "PIP_CERT", "PIP_CLIENT_CERT", "PIP_TIMEOUT", "PIP_RETRIES", "PIP_TRUSTED_HOST"}
# PC 側の設定で、エンジンの入れるもの・書く場所を変えてしまうもの（9 章）
DROP_ENV = {
    "VIRTUAL_ENV", "PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP", "CONDA_PREFIX",
    "HUGGINGFACE_HUB_CACHE", "HF_HUB_CACHE", "TRANSFORMERS_CACHE", "HF_DATASETS_CACHE", "HUGGINGFACE_ASSETS_CACHE",
    "COMMANDLINE_ARGS", "TORCH_COMMAND", "TORCH_INDEX_URL", "INDEX_URL", "REQS_FILE",
    "PACKAGING_PACKAGE", "GRADIO_PACKAGE", "XFORMERS_PACKAGE",
}


def manifest() -> dict:
    return json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))


def engine_dir(eid: str) -> Path:
    return ENGINES_DIR / ENGINE_DEFS[eid]["dir"]


def venv_dir(eid: str) -> Path:
    return engine_dir(eid) / ENGINE_DEFS[eid]["venv"]


def venv_python(eid: str) -> Path:
    return venv_dir(eid) / "Scripts" / "python.exe"


def installed_info(eid: str) -> dict | None:
    """導入完了の印（無ければ None）"""
    try:
        return json.loads((engine_dir(eid) / MARKER).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def is_installed(eid: str) -> bool:
    return installed_info(eid) is not None


def is_partial(eid: str) -> bool:
    """フォルダはあるのに導入完了の印がない（導入が途中で止まった）"""
    return engine_dir(eid).exists() and not is_installed(eid)


# ---------- 導入の前の確認 ----------
def need_gb(selected: list[str]) -> int:
    # 片方を入れたあとなら、道具と torch のキャッシュはもうある
    tools = 0 if any(is_installed(e) for e in ENGINE_IDS) else TOOLS_GB
    return tools + SPARE_GB + sum(ENGINE_DEFS[e]["gb"] for e in selected if not is_installed(e))


def preflight(selected: list[str]) -> dict:
    """入れられるかを確かめる。checks の ok は True（よい）/ False（入れられない）"""
    base = str(ROOT.resolve())
    checks = []
    if not SUPPORTED:
        checks.append({"id": "platform", "ok": False})
        return {"ok": False, "checks": checks, "path": base}
    m = manifest()
    min_cc = tuple(m["torch"].get("min_cc") or (7, 5))
    min_drv = int(m["torch"].get("min_driver") or 580)
    gpu = vram.gpu_info()
    if not gpu:
        checks.append({"id": "gpu_none", "ok": False})
    else:
        cc = tuple(gpu["cc"])
        checks.append({"id": "gpu", "ok": cc >= min_cc, "detail": {
            "name": gpu["name"], "cc": f"{cc[0]}.{cc[1]}", "min": f"{min_cc[0]}.{min_cc[1]}"}})
        try:
            drv_major = int(str(gpu["driver"]).split(".")[0])
        except ValueError:
            drv_major = 0
        checks.append({"id": "driver", "ok": drv_major >= min_drv, "detail": {"version": gpu["driver"], "min": str(min_drv)}})
    # 全角文字・空白のあるパスは、エンジンの部品が読めないことがあるので止める（6 章）
    checks.append({"id": "path_chars", "ok": base.isascii() and " " not in base, "detail": {"path": base}})
    checks.append({"id": "path_len", "ok": len(base) <= MAX_BASE_PATH, "detail": {"path": base, "len": len(base), "max": MAX_BASE_PATH}})
    need = need_gb(selected)
    try:
        free = shutil.disk_usage(ROOT).free / 1024 ** 3
    except OSError:
        free = 0.0
    checks.append({"id": "disk", "ok": free >= need, "detail": {"free": round(free, 1), "need": need}})
    return {"ok": all(c["ok"] for c in checks), "checks": checks, "path": base, "need_gb": need}


# ---------- ポート ----------
def port_busy(port: int) -> bool:
    """だれかが待ち受けている・使えないポートなら True"""
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.3):
            return True
    except OSError:
        pass
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.bind(("127.0.0.1", port))
        return False
    except OSError:
        return True
    finally:
        s.close()


def pick_port(eid: str, avoid: set[int] | None = None) -> int:
    """設定のポートが空いていればそれ、使われていれば次から空いている番号（8 章）"""
    avoid = avoid or set()
    start = int(CFG["engines"][eid]["port"] or DEFAULT_ENGINE_PORT[eid])
    for p in range(start, min(start + 200, 65535)):
        if p not in avoid and not port_busy(p):
            return p
    return start


# ---------- 子プロセスの環境変数（PrismUI フォルダの外に書かせない・PC の設定に左右されない。9 章） ----------
def _drop_env(name: str) -> bool:
    n = name.upper()
    if n.startswith("UV_"):
        return n not in KEEP_UV
    if n.startswith("PIP_"):
        return n not in KEEP_PIP
    return n in DROP_ENV


def child_env(eid: str | None, tmp_name: str) -> dict:
    env = {k: v for k, v in os.environ.items() if not _drop_env(k)}
    paths = []
    if eid:
        paths.append(str(venv_dir(eid) / "Scripts"))
        env["VIRTUAL_ENV"] = str(venv_dir(eid))   # Forge Neo の --uv が呼ぶ uv pip が入れる先を見つけるため
    paths += [str(TOOLS / "uv"), str(TOOLS / "git" / "cmd")]
    env["PATH"] = os.pathsep.join(paths + [os.environ.get("PATH", "")])
    git = str(GIT_EXE)
    env.update({
        "GIT": git, "GIT_PYTHON_GIT_EXECUTABLE": git,
        "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": str(TOOLS / "git" / "gitconfig"),
        "GIT_TERMINAL_PROMPT": "0",
        "UV_CACHE_DIR": str(TOOLS / "cache"),
        "UV_PYTHON_INSTALL_DIR": str(TOOLS / "python"),
        "UV_PYTHON_BIN_DIR": str(TOOLS / "python" / "bin"),
        "UV_TOOL_DIR": str(TOOLS / "tool"),
        "UV_TOOL_BIN_DIR": str(TOOLS / "tool" / "bin"),
        "UV_CREDENTIALS_DIR": str(TOOLS / "credentials"),
        "UV_PYTHON_PREFERENCE": "only-managed",
        "UV_CONFIG_FILE": str(UV_CONFIG),
        "PIP_CACHE_DIR": str(CACHE / "pip"),
        "PIP_CONFIG_FILE": os.devnull,   # PC の pip.ini を読ませない
        "PIP_DISABLE_PIP_VERSION_CHECK": "1",
        "HF_HOME": str(CACHE / "huggingface"),
        "TORCH_HOME": str(CACHE / "torch"),
        "TRITON_CACHE_DIR": str(CACHE / "triton"),
        "TORCHINDUCTOR_CACHE_DIR": str(CACHE / "inductor"),
        "CUDA_CACHE_PATH": str(CACHE / "cuda"),
        "MPLCONFIGDIR": str(CACHE / "matplotlib"),
        "YOLO_CONFIG_DIR": str(CACHE / "ultralytics"),
        "XDG_CACHE_HOME": str(CACHE / "xdg"),
        # ログをすぐファイルに出す・文字化けで落ちない・%APPDATA%\Python の部品を読まない
        "PYTHONUNBUFFERED": "1",
        "PYTHONIOENCODING": "utf-8",
        "PYTHONNOUSERSITE": "1",
    })
    tmp = CACHE / "tmp" / tmp_name
    tmp.mkdir(parents=True, exist_ok=True)
    env["TEMP"] = env["TMP"] = env["GRADIO_TEMP_DIR"] = str(tmp)
    return env


def _clear_dir(d: Path):
    """フォルダの中身だけ消す（一時ファイル。動いているもう片方のは別フォルダなので消さない）"""
    if not d.is_dir():
        return
    for c in d.iterdir():
        try:
            shutil.rmtree(c, onexc=_force_remove) if c.is_dir() else c.unlink()
        except OSError:
            pass


def _force_remove(func, path, _exc):
    """読み取り専用のファイル（git のオブジェクトなど）も消す"""
    try:
        os.chmod(path, stat.S_IWRITE)
        func(path)
    except OSError:
        pass


def remove_tree(d: Path):
    if d.exists():
        shutil.rmtree(d, onexc=_force_remove)
    if d.exists():
        raise OSError(tr("server.engines.cantRemove", path=str(d)))


# ---------- ジョブオブジェクト（Windows） ----------
if SUPPORTED:
    import ctypes
    from ctypes import wintypes

    _k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _ntdll = ctypes.WinDLL("ntdll")
    _JobObjectExtendedLimitInformation = 9
    _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
    _CREATE_SUSPENDED = 0x4

    class _IO_COUNTERS(ctypes.Structure):
        _fields_ = [(n, ctypes.c_ulonglong) for n in (
            "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
            "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

    class _BASIC_LIMIT(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_longlong),
            ("PerJobUserTimeLimit", ctypes.c_longlong),
            ("LimitFlags", wintypes.DWORD),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", wintypes.DWORD),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", wintypes.DWORD),
            ("SchedulingClass", wintypes.DWORD),
        ]

    class _EXTENDED_LIMIT(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", _BASIC_LIMIT),
            ("IoInfo", _IO_COUNTERS),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    _k32.CreateJobObjectW.restype = wintypes.HANDLE
    _k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    _k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    _k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    _k32.CloseHandle.argtypes = [wintypes.HANDLE]
    _ntdll.NtResumeProcess.argtypes = [wintypes.HANDLE]
    _ntdll.NtResumeProcess.restype = ctypes.c_long


def _new_job() -> int:
    # セキュリティ属性は NULL（ハンドルを子に継承させない。もう片方のエンジンが持つとジョブが閉じなくなる）
    job = _k32.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    info = _EXTENDED_LIMIT()
    info.BasicLimitInformation.LimitFlags = _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not _k32.SetInformationJobObject(job, _JobObjectExtendedLimitInformation, ctypes.byref(info), ctypes.sizeof(info)):
        err = ctypes.get_last_error()
        _k32.CloseHandle(job)
        raise ctypes.WinError(err)
    return job


def close_job(job: int | None):
    """ジョブを閉じる。KILL_ON_JOB_CLOSE で、ジョブの中のプロセス（孫まで）がすべて止まる"""
    if job:
        _k32.CloseHandle(job)


def spawn_in_job(argv: list[str], *, cwd: Path, env: dict, log, job: int | None = None) -> tuple[subprocess.Popen, int]:
    """窓を出さずに起動し、孫が生まれる前にジョブに入れる（CREATE_SUSPENDED → 割り当て → 再開）。
    標準入力はつながない（Forge Neo の input() で裏で止まらないように）。出力は log へ"""
    own = job is None
    job = job or _new_job()
    try:
        p = subprocess.Popen(
            argv, cwd=str(cwd), env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
            creationflags=_CREATE_SUSPENDED | subprocess.CREATE_NO_WINDOW,
        )
    except OSError:
        if own:
            close_job(job)
        raise
    if not _k32.AssignProcessToJobObject(job, int(p._handle)):
        err = ctypes.get_last_error()
        p.kill()
        p.wait()
        if own:
            close_job(job)
        raise ctypes.WinError(err)
    status = _ntdll.NtResumeProcess(int(p._handle))
    if status != 0:   # NTSTATUS。0 以外は失敗（止まったままのプロセスを残さない）
        p.kill()
        p.wait()
        if own:
            close_job(job)
        raise OSError(f"NtResumeProcess failed: 0x{status & 0xFFFFFFFF:08X}")
    return p, job


# ---------- モデルのフォルダ（7 章。起動のたびに今の場所・今の設定から作り直す） ----------
def _existing(paths) -> list[str]:
    out, seen = [], set()
    for p in paths:
        s = str(p or "").strip()
        if not s:
            continue
        try:
            key = str(Path(s).resolve()).lower()
        except OSError:
            continue
        if key in seen or not Path(s).is_dir():
            continue
        seen.add(key)
        out.append(s)
    return out


def model_dirs() -> dict[str, list[str]]:
    """エンジンに見せるフォルダ。プロファイルに設定したフォルダと models/ の下の両方"""
    profs = CFG.get("profiles") or {}
    sd, an = profs.get("sdxl") or {}, profs.get("anima") or {}
    M = MODELS_DIR

    def every(key):
        return [p.get(key) for p in profs.values()]

    return {
        "checkpoints": _existing([sd.get("checkpoint_dir"), M / "StableDiffusion"]),
        "diffusion_models": _existing([an.get("checkpoint_dir"), M / "DiffusionModels"]),
        "loras": _existing(every("lora_dir") + [M / "Lora"]),
        "vae": _existing(every("vae_dir") + [M / "VAE"]),
        "text_encoders": _existing(every("text_encoder_dir") + [M / "TextEncoders"]),
        "upscale_models": _existing([M / "ESRGAN"]),
        "embeddings": _existing([M / "Embeddings"]),
    }


def write_comfy_paths():
    """ComfyUI の extra_model_paths.yaml（値は JSON の文字列で書く。YAML としてそのまま読め、記号で壊れない）"""
    lines = ["# PrismUI が起動のたびに書き直します（手で書き換えても戻ります）"]
    entries = [f"  {key}: {json.dumps(chr(10).join(d.replace(chr(92), '/') for d in dirs), ensure_ascii=False)}"
               for key, dirs in model_dirs().items() if dirs]
    if entries:   # 1 つも無いときは節ごと書かない（中身が空の節は ComfyUI が None として読む）
        lines += ["prismui:"] + entries
    (engine_dir("comfy") / "extra_model_paths.yaml").write_text("\n".join(lines) + "\n", encoding="utf-8")


def forge_model_args() -> list[str]:
    d = model_dirs()
    args: list[str] = []
    for key, opt in (("checkpoints", "--ckpt-dirs"), ("diffusion_models", "--ckpt-dirs"), ("loras", "--lora-dirs"),
                     ("vae", "--vae-dirs"), ("text_encoders", "--text-encoder-dirs")):
        for p in d[key]:
            args += [opt, p]
    if d["upscale_models"]:
        args += ["--esrgan-models-path", d["upscale_models"][0]]
    if d["embeddings"]:
        args += ["--embeddings-dir", d["embeddings"][0]]
    return args


def engine_argv(eid: str, port: int) -> list[str]:
    """PrismUI が必ず付ける引数 ＋ 利用者が足した引数（シェルは通さない。9 章）"""
    py = str(venv_python(eid))
    extra = list(CFG["engines"][eid].get("args") or [])
    if eid == "comfy":
        return [py, "main.py", "--port", str(port), "--preview-method", "auto"] + extra
    # --server-name が無いと 0.0.0.0（LAN 全体）で待ち受ける。--nowebui で Gradio の画面とブラウザを開かない。
    # --api は /sdapi/v1/loras のため。--uv で拡張の依存も uv で入れる
    return [py, "launch.py", "--nowebui", "--api", "--uv", "--server-name", "127.0.0.1", "--port", str(port)] \
        + forge_model_args() + extra


# ---------- この PC からの操作か（10 章） ----------
LOOPBACK = ("127.0.0.1", "::1", "localhost")


def local_problem(request) -> str | None:
    """入れる・起動する・消す操作は、この PC で開いた PrismUI の画面からだけ許す。許すなら None、断るなら文言のキー。
    別のサイトのページから POST されてプロセスを起動されないよう、Origin / Sec-Fetch-Site も確かめる"""
    if not (request.client and request.client.host in LOOPBACK):
        return "server.engines.notLocal"
    # Host もこの PC の名前であること（DNS リバインディングで別の名前から 127.0.0.1 に来たものを断る）
    if (request.url.hostname or "").lower() not in LOOPBACK:
        return "server.engines.badOrigin"
    site = request.headers.get("sec-fetch-site")
    if site and site not in ("same-origin", "none"):
        return "server.engines.badOrigin"
    origin = request.headers.get("origin")
    if origin and origin.rstrip("/").lower() != f"{request.url.scheme}://{request.headers.get('host', '')}".lower():
        return "server.engines.badOrigin"
    return None


# ---------- 起動・停止 ----------
class _Proc:
    def __init__(self):
        self.popen: subprocess.Popen | None = None
        self.job: int | None = None
        self.log_f = None
        self.log_path: Path | None = None
        self.state = "stopped"   # stopped / starting / ready / stopping / exited（異常終了）
        self.exit_code: int | None = None
        self.port: int | None = None
        self.started = 0.0
        self.task: asyncio.Task | None = None


class EngineManager:
    def __init__(self):
        self.procs = {eid: _Proc() for eid in ENGINE_IDS}
        self.locks = {eid: asyncio.Lock() for eid in ENGINE_IDS}
        self.broadcast = None       # services.py が hub.broadcast を入れる
        self.reconnect = None       # services.py が hub.reconnect を入れる（ComfyUI の WebSocket をつなぎ直す）
        self.on_cfg_changed = None  # services.py が入れる（モデルのフォルダを変えたあとの読み直し）
        self.install_state: dict = self._load_state()
        self._install_task: asyncio.Task | None = None
        self._install_job: int | None = None
        self._loop: asyncio.AbstractEventLoop | None = None

    # ----- 状態 -----
    def snapshot(self) -> dict:
        engines = {}
        for eid in ENGINE_IDS:
            p = self.procs[eid]
            ec = CFG["engines"][eid]
            info = installed_info(eid)
            log = p.log_path or applog.latest_log(eid)
            engines[eid] = {
                "id": eid,
                "label": ENGINE_DEFS[eid]["label"],
                "installed": info is not None,
                "partial": engine_dir(eid).exists() and info is None,
                "ref": (info or {}).get("ref", ""),
                "managed": ec["managed"],
                "enabled": bool(CFG["backends_enabled"].get(eid, True)),
                "port": ec["port"],
                # 画面に出す接続先。動いている間は実際に起動したポート（設定のポートは次の起動から効くため）
                "url": f"http://127.0.0.1:{p.port or ec['port']}",
                "args": ec.get("args") or [],
                "state": p.state,
                "exit_code": p.exit_code,
                "log": log.name if log else "",
            }
        return {"supported": SUPPORTED, "engines": engines, "install": self.install_state,
                "autostart": bool(CFG.get("engines_autostart", True)),
                "install_enabled": bool(CFG.get("engine_install", False))}

    async def notify(self):
        if self.broadcast:
            try:
                await self.broadcast({"type": "engines", "data": self.snapshot()})
            except Exception:
                pass

    def _load_state(self) -> dict:
        try:
            st = json.loads(STATE_PATH.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"running": False}
        if st.get("running"):
            # 前回の PrismUI が導入の途中で終わった。次に入れるときに作り直す（13 章）
            st["running"] = False
            st["interrupted"] = True
        return st

    def _save_state(self):
        try:
            atomic_write_json(STATE_PATH, self.install_state)
        except OSError:
            pass

    def installing(self, eid: str | None = None) -> bool:
        st = self.install_state
        return bool(st.get("running")) and (eid is None or eid in (st.get("engines") or []))

    # ----- 必要になった時点で起動する（14 章） -----
    def startable(self, eid: str) -> bool:
        """PrismUI が起動を任されていて、使う設定で、入り終わっていて、導入中でないエンジン"""
        return (SUPPORTED and eid in self.procs and bool(CFG["engines"][eid]["managed"])
                and backend_enabled(eid) and is_installed(eid) and not self.installing(eid))

    async def ensure_started(self, eid: str) -> bool:
        """止まっていれば（停止中・異常終了）起動を始める。起動中・準備完了・起動を始めたら True"""
        if not self.startable(eid):
            return False
        if self.procs[eid].state in ("starting", "ready"):
            return True
        if self.procs[eid].state == "stopping":   # 利用者が止めている途中
            return False
        try:
            await self.start(eid)
        except RuntimeError:
            return False
        return self.procs[eid].state in ("starting", "ready")

    async def autostart(self, eid: str):
        """PrismUI の起動時・バックエンドを切り替えたとき。設定でオフなら何もしない"""
        if CFG.get("engines_autostart", True):
            await self.ensure_started(eid)

    def state_of(self, eid: str) -> str:
        return self.procs[eid].state if eid in self.procs else "ready"

    # ----- 起動 -----
    async def start(self, eid: str, *, first: bool = False) -> dict:
        """起動して、準備ができるのを裏で見張る（待たずに返る）。first は導入中の初回起動（印がまだ無い）"""
        if not SUPPORTED:
            raise RuntimeError(tr("server.engines.unsupported"))
        async with self.locks[eid]:
            p = self.procs[eid]
            if p.state in ("starting", "ready"):
                return self.snapshot()
            if not first and not is_installed(eid):
                raise RuntimeError(tr("server.engines.notInstalled", label=ENGINE_DEFS[eid]["label"]))
            port = await asyncio.to_thread(self._choose_port, eid)
            if eid == "comfy":
                await asyncio.to_thread(write_comfy_paths)
            env = child_env(eid, eid)
            await asyncio.to_thread(_clear_dir, CACHE / "tmp" / eid)
            argv = engine_argv(eid, port)
            p.log_path = applog.new_log_path(eid)
            p.log_f = open(p.log_path, "ab")
            p.log_f.write(f"[PrismUI] {' '.join(argv)}\n".encode("utf-8"))
            p.log_f.flush()
            try:
                p.popen, p.job = spawn_in_job(argv, cwd=engine_dir(eid), env=env, log=p.log_f)
            except OSError as e:
                p.log_f.close()
                p.log_f = None
                p.state = "exited"
                raise RuntimeError(tr("server.engines.cantStart", label=ENGINE_DEFS[eid]["label"], msg=str(e))) from e
            p.state, p.exit_code, p.port, p.started = "starting", None, port, time.time()
            p.task = asyncio.create_task(self._watch(eid, p, p.popen, port))
        await self.notify()
        return self.snapshot()

    def _choose_port(self, eid: str) -> int:
        """設定のポートが使われていたら空いている番号に変えて保存する（ComfyUI Desktop などが使っているとき）"""
        ec = CFG["engines"][eid]
        other = {self.procs[o].port for o in ENGINE_IDS if o != eid and self.procs[o].port}
        other |= {CFG["engines"][o]["port"] for o in ENGINE_IDS if o != eid and CFG["engines"][o]["managed"]}
        port = ec["port"]
        if port in other or port_busy(port):
            port = pick_port(eid, avoid=other)
        if port != ec["port"] or CFG.get(eid) != f"http://127.0.0.1:{port}":
            ec["port"] = port
            if ec["managed"]:
                CFG[eid] = f"http://127.0.0.1:{port}"
            save_cfg()
        return port

    async def _watch(self, eid: str, p: _Proc, popen: subprocess.Popen, port: int):
        """この回の起動（popen）だけを見張る。止められた・起動し直されたら何も書き換えずに抜ける"""
        url = f"http://127.0.0.1:{port}{ENGINE_DEFS[eid]['ready']}"
        async with httpx.AsyncClient(timeout=5) as client:
            while True:
                await asyncio.sleep(1.5)
                if p.popen is not popen or p.state == "stopping":
                    return
                rc = popen.poll()
                if rc is not None:
                    async with self.locks[eid]:
                        if p.popen is not popen:
                            return
                        self._cleanup(p)
                        p.state, p.exit_code = "exited", rc
                    await self.notify()
                    return
                if p.state == "starting":
                    try:
                        r = await client.get(url)
                        if r.status_code == 200 and p.popen is popen and p.state == "starting":
                            # ComfyUI は WebSocket をつなぎ直してから「準備完了」にする
                            # （待っていた生成を先に流すと、進み具合や完了の知らせを取りこぼすため）
                            # （つながらないまま長く待たせないよう、待つのは 10 秒まで。そのあとは 2 秒ごとのつなぎ直しに任せる）
                            if self.reconnect and eid == "comfy":
                                try:
                                    await self.reconnect(eid, wait=10)
                                except Exception:
                                    pass
                            if p.popen is not popen or p.state != "starting":
                                return
                            p.state = "ready"
                            await self.notify()
                    except httpx.HTTPError:
                        pass

    def _cleanup(self, p: _Proc):
        """この回の起動の後片付け（ジョブ・ログを閉じ、ポートと見張りを外す）。何度呼んでもよい"""
        close_job(p.job)
        p.job = None
        p.popen = None
        p.port = None
        p.task = None
        if p.log_f:
            try:
                p.log_f.close()
            except OSError:
                pass
            p.log_f = None

    async def wait_ready(self, eid: str, timeout: float) -> bool:
        p = self.procs[eid]
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if p.state == "ready":
                return True
            if p.state in ("exited", "stopped"):
                return False
            await asyncio.sleep(1)
        return False

    # ----- 停止 -----
    async def stop(self, eid: str) -> dict:
        """ジョブを閉じてすぐに止める（13 章）"""
        async with self.locks[eid]:
            p = self.procs[eid]
            popen, port, task = p.popen, p.port, p.task
            if task and task is not asyncio.current_task():
                task.cancel()
            if popen is None:
                if p.state != "exited":
                    p.state = "stopped"
            elif popen.poll() is not None:
                # 見張りが気づく前に落ちていた
                self._cleanup(p)
                p.state, p.exit_code = "exited", popen.returncode
            else:
                p.state = "stopping"
                close_job(p.job)
                p.job = None
                try:
                    await asyncio.to_thread(popen.wait, 30)
                except subprocess.TimeoutExpired:
                    popen.kill()
                self._cleanup(p)
                p.state = "stopped"
                # ポートが空くのを待つ（すぐに起動し直したときにぶつからないように）
                for _ in range(20):
                    if not port or not await asyncio.to_thread(port_busy, port):
                        break
                    await asyncio.sleep(0.5)
        await self.notify()
        return self.snapshot()

    def shutdown(self):
        """PrismUI の終了時。全部のジョブを閉じる（落ちたときは OS が閉じるので同じく止まる）"""
        for p in self.procs.values():
            if p.task:
                p.task.cancel()
            p.state = "stopped"
            self._cleanup(p)
        close_job(self._install_job)
        self._install_job = None

    # ----- 導入 -----
    def start_install(self, selected: list[str]) -> dict:
        if self.installing():
            raise RuntimeError(tr("server.engines.alreadyInstalling"))
        log_path = applog.new_log_path("install")
        self.install_state = {
            "running": True, "engines": selected, "current": None, "step": None, "done": [],
            "error": None, "interrupted": False, "log": log_path.name, "started": time.time(),
        }
        self._save_state()
        self._loop = asyncio.get_running_loop()
        self._install_task = asyncio.create_task(self._install(selected, log_path))
        return self.snapshot()

    async def _set_step(self, eid: str | None, step: str):
        self.install_state.update(current=eid, step=step)
        self._save_state()
        await self.notify()

    async def _install(self, selected: list[str], log_path: Path):
        st = self.install_state
        log = None
        restore: dict[str, tuple] = {}   # 初回起動まで行かずに失敗したら戻す設定（R1-5）
        try:
            log = open(log_path, "ab")
            self._install_job = _new_job()
            await self._set_step(None, "tools")
            await asyncio.to_thread(self._ensure_tools, log)
            await asyncio.to_thread(ensure_model_dirs)
            for eid in selected:
                if self.procs[eid].state in ("starting", "ready"):
                    await self.stop(eid)
                await asyncio.to_thread(self._install_files, eid, log)
                # 初回起動（Forge Neo は内蔵拡張の依存をここで入れる）。API が返ったら導入完了
                await self._set_step(eid, "first_start")
                ec = CFG["engines"][eid]
                if not ec["managed"]:
                    restore[eid] = (ec["port"], CFG.get(eid))
                    ec["managed"] = True
                    ec["port"] = await asyncio.to_thread(pick_port, eid, {CFG["engines"][o]["port"] for o in ENGINE_IDS if o != eid and CFG["engines"][o]["managed"]})
                    CFG[eid] = f"http://127.0.0.1:{ec['port']}"
                    save_cfg()
                await self.start(eid, first=True)
                if not await self.wait_ready(eid, READY_TIMEOUT):
                    raise RuntimeError(tr("server.engines.firstStartFailed", label=ENGINE_DEFS[eid]["label"], log=self.procs[eid].log_path.name if self.procs[eid].log_path else ""))
                if eid == "forge":
                    # 内蔵拡張の install.py（pip）が torch を入れ替えていないか
                    await self._set_step(eid, "verify")
                    await asyncio.to_thread(self._verify_torch, eid, log)
                (engine_dir(eid) / MARKER).write_text(json.dumps({
                    "ref": manifest()[eid]["ref"], "installed": time.strftime("%Y-%m-%d %H:%M:%S"),
                }, ensure_ascii=False), encoding="utf-8")
                restore.pop(eid, None)
                st["done"].append(eid)
                self._save_state()
                await self.notify()
            await asyncio.to_thread(self._after_install, selected)
            if self.on_cfg_changed:
                self.on_cfg_changed()
            st.update(running=False, current=None, step="finished", finished=time.time())
        except asyncio.CancelledError:
            raise
        except Exception as e:
            msg = str(e) or e.__class__.__name__
            try:
                if log:
                    log.write(f"\n[PrismUI] {msg}\n".encode("utf-8"))
            except OSError:
                pass
            st.update(running=False, error=msg)
            # 初回起動の途中で失敗したら、動きかけのエンジンも止める
            cur = st.get("current")
            if cur in self.procs and not is_installed(cur):
                await self.stop(cur)
            # 入り終わらなかったエンジンは、管理する前の設定（URL・ポート）に戻す
            for eid, (port, url) in restore.items():
                CFG["engines"][eid].update(managed=False, port=port)
                CFG[eid] = url
            if restore:
                save_cfg()
            # 入り終わった方は使えるようにする
            if st["done"]:
                try:
                    await asyncio.to_thread(self._after_install, list(st["done"]))
                    if self.on_cfg_changed:
                        self.on_cfg_changed()
                except Exception:
                    pass
        finally:
            close_job(self._install_job)
            self._install_job = None
            if log:
                log.close()
            self._save_state()
            await self.notify()
        if self.reconnect:
            for eid in list(st["done"]) + list(restore):
                try:
                    await self.reconnect(eid)
                except Exception:
                    pass

    def _after_install(self, selected: list[str]):
        """入れたエンジンを使うようにし、入れなかった方は「使わない」にする（6 章の後処理）。
        モデルのフォルダがまだ無いプロファイルは models/ の下にする（7 章）"""
        for eid in ENGINE_IDS:
            if eid in selected:
                CFG["backends_enabled"][eid] = True
            elif not CFG["engines"][eid]["managed"] and not self._reachable(eid):
                CFG["backends_enabled"][eid] = False
        if not CFG["backends_enabled"].get(CFG.get("backend")):
            CFG["backend"] = selected[0]
        defaults = {
            "sdxl": {"checkpoint_dir": "StableDiffusion", "lora_dir": "Lora", "vae_dir": "VAE"},
            "anima": {"checkpoint_dir": "DiffusionModels", "lora_dir": "Lora", "vae_dir": "VAE", "text_encoder_dir": "TextEncoders"},
        }
        for pid, dirs in defaults.items():
            prof = (CFG.get("profiles") or {}).get(pid)
            if not prof or (prof.get("checkpoint_dir") or "").strip():
                continue
            for k, sub in dirs.items():
                if k in DIR_KEYS and (k != "text_encoder_dir" or PROFILE_DEFS[pid]["needs_components"]):
                    prof[k] = str(MODELS_DIR / sub)
        save_cfg()

    @staticmethod
    def _reachable(eid: str) -> bool:
        """入れなかった方が、いま設定の URL で動いているか（StabilityMatrix などで使っているなら「使わない」にしない）"""
        port = vram.url_port(CFG.get(eid))
        return bool(port) and port_busy(port)

    # 以下はスレッドで動く（ブロッキング）
    def _run(self, argv: list[str], log, *, cwd: Path, env: dict, what: str):
        log.write(f"\n[PrismUI] $ {' '.join(argv)}\n".encode("utf-8"))
        log.flush()
        p, _ = spawn_in_job(argv, cwd=cwd, env=env, log=log, job=self._install_job)
        rc = p.wait()
        if rc != 0:
            raise RuntimeError(tr("server.engines.stepFailed", step=what, code=rc))

    def _download(self, url: str, sha256: str, dest: Path, log):
        log.write(f"\n[PrismUI] download {url}\n".encode("utf-8"))
        log.flush()
        dest.parent.mkdir(parents=True, exist_ok=True)
        part = dest.with_suffix(dest.suffix + ".part")
        h = hashlib.sha256()
        with urllib.request.urlopen(url, timeout=60) as r, open(part, "wb") as f:
            while chunk := r.read(1 << 20):
                h.update(chunk)
                f.write(chunk)
        if h.hexdigest().lower() != sha256.lower():
            part.unlink(missing_ok=True)
            raise RuntimeError(tr("server.engines.shaMismatch", name=dest.name))
        part.replace(dest)

    def _extract(self, zip_path: Path, dest: Path, members_filter=None):
        tmp = dest.with_name(dest.name + ".part")
        remove_tree(tmp)
        with zipfile.ZipFile(zip_path) as z:
            for m in z.infolist():
                if members_filter and not members_filter(m.filename):
                    continue
                target = (tmp / m.filename).resolve()
                if not target.is_relative_to(tmp.resolve()):
                    raise RuntimeError(tr("server.engines.badZip"))
                z.extract(m, tmp)
        remove_tree(dest)
        tmp.replace(dest)

    def _ensure_tools(self, log):
        m = manifest()
        dl = TOOLS / "_dl"
        if not UV_EXE.is_file():
            arch = {"amd64": "x86_64", "x86_64": "x86_64", "arm64": "aarch64", "aarch64": "aarch64", "x86": "i686"}.get(platform.machine().lower(), "x86_64")
            f = m["uv"]["files"][arch]
            z = dl / "uv.zip"
            self._download(f["url"], f["sha256"], z, log)
            self._extract(z, TOOLS / "uv", lambda n: n.lower().endswith(".exe"))
            z.unlink(missing_ok=True)
        if not GIT_EXE.is_file():
            z = dl / "MinGit.zip"
            self._download(m["git"]["url"], m["git"]["sha256"], z, log)
            self._extract(z, TOOLS / "git")
            z.unlink(missing_ok=True)
        cfg = TOOLS / "git" / "gitconfig"
        if not cfg.is_file():
            # PrismUI 専用の git の設定（PC の .gitconfig は読まない）
            cfg.write_text("[core]\n\tlongpaths = true\n\tautocrlf = false\n[advice]\n\tdetachedHead = false\n", encoding="utf-8")
        shutil.rmtree(dl, ignore_errors=True)

    def _install_files(self, eid: str, log):
        """取得 → venv → 依存（6 章）。印が無いフォルダ・venv は途中で止まったものなので作り直す"""
        m = manifest()
        em = m[eid]
        d = engine_dir(eid)
        env = child_env(eid, "install")
        cwd = ENGINES_DIR
        ENGINES_DIR.mkdir(parents=True, exist_ok=True)
        if d.exists() and not (d / ".git").is_dir():
            remove_tree(d)
        if d.exists():
            # 取得は済んでいる。途中で止まった取得でも、決めた版を取り出し直せば元に戻る。
            # 強制終了で残ったロック（index.lock など）は先に消す
            for lock in (d / ".git").rglob("*.lock"):
                try:
                    lock.unlink()
                except OSError:
                    pass
            ok = subprocess.run([str(GIT_EXE), "-C", str(d), "cat-file", "-e", em["ref"] + "^{commit}"],
                                env=env, capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW).returncode == 0
            if not ok:
                remove_tree(d)
        if not d.exists():
            self._set_step_sync(eid, "clone")
            argv = [str(GIT_EXE), "clone", "-c", "core.longpaths=true", "--filter=blob:none", "--no-checkout"]
            if em.get("branch"):
                argv += ["--branch", em["branch"]]
            self._run(argv + [em["repo"], str(d)], log, cwd=cwd, env=env, what="git clone")
        self._run([str(GIT_EXE), "-C", str(d), "checkout", "--force", "--detach", em["ref"]], log, cwd=d, env=env, what="git checkout")
        # 前回の途中で書きかけたもの（Forge Neo の repositories/ など）も消す。venv はこの下で作り直すので消さない
        self._run([str(GIT_EXE), "-C", str(d), "clean", "-ffdx", "-e", "/.venv", "-e", "/venv"], log, cwd=d, env=env, what="git clean")

        # venv は毎回作り直す（途中で止まった venv の上から入れると、書きかけの部品を「入っている」と見て飛ばすことがある）
        self._set_step_sync(eid, "venv")
        venv = [str(UV_EXE), "venv", str(venv_dir(eid)), "--python", m.get("python", "3.13"), "--clear"]
        if ENGINE_DEFS[eid]["seed"]:
            venv.append("--seed")
        self._run(venv, log, cwd=d, env=env, what="uv venv")

        torch = m["torch"]
        cons = CACHE / "constraints.txt"
        cons.parent.mkdir(parents=True, exist_ok=True)
        cons.write_text("\n".join(torch["packages"]) + "\n", encoding="utf-8")
        pip = [str(UV_EXE), "pip", "install", "--python", str(venv_python(eid))]
        idx = ["--extra-index-url", torch["index"], "--index-strategy", "unsafe-best-match", "-c", str(cons)]
        self._set_step_sync(eid, "deps")
        if eid == "comfy":
            # torch と requirements.txt を 1 回で（PyPI の CPU 版に置き換わらないように）
            self._run(pip + torch["packages"] + ["-r", "requirements.txt"] + idx, log, cwd=d, env=env, what="uv pip install")
        else:
            # Forge Neo は launch_utils.prepare_environment と同じ順に別々に（1 回では解けない。6 章）
            self._run(pip + torch["packages"] + idx, log, cwd=d, env=env, what="uv pip install torch")
            self._run(pip + list(em.get("pre_requirements") or []), log, cwd=d, env=env, what="uv pip install gradio")
            self._run(pip + ["-r", "requirements.txt"] + idx, log, cwd=d, env=env, what="uv pip install -r requirements.txt")
        self._set_step_sync(eid, "verify")
        self._verify_torch(eid, log)

    def _verify_torch(self, eid: str, log):
        want = next((p.split("==", 1)[1] for p in manifest()["torch"]["packages"] if p.startswith("torch==")), "")
        r = subprocess.run(
            [str(venv_python(eid)), "-c", "import json, torch; print(json.dumps([torch.__version__, torch.cuda.is_available()]))"],
            cwd=str(engine_dir(eid)), env=child_env(eid, "install"), capture_output=True, text=True,
            creationflags=subprocess.CREATE_NO_WINDOW, timeout=300,
        )
        log.write(f"\n[PrismUI] torch check: {r.stdout.strip()} {r.stderr.strip()[-2000:]}\n".encode("utf-8"))
        log.flush()
        try:
            ver, cuda = json.loads(r.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError):
            raise RuntimeError(tr("server.engines.torchBroken")) from None
        if not cuda:
            raise RuntimeError(tr("server.engines.noCuda", version=ver))
        if want and ver != want:
            raise RuntimeError(tr("server.engines.torchVersion", version=ver, want=want))

    def _set_step_sync(self, eid: str, step: str):
        """スレッドの中から進み具合を知らせる"""
        self.install_state.update(current=eid, step=step)
        self._save_state()
        if self._loop:
            asyncio.run_coroutine_threadsafe(self.notify(), self._loop)

    # ----- アンインストール -----
    async def uninstall(self, eid: str) -> dict:
        if self.installing(eid):
            raise RuntimeError(tr("server.engines.busyInstalling"))
        await self.stop(eid)
        for i in range(5):   # 止めた直後はファイルがまだ掴まれていることがある
            try:
                await asyncio.to_thread(remove_tree, engine_dir(eid))
                break
            except OSError:
                if i == 4:
                    raise
                await asyncio.sleep(1)
        CFG["engines"][eid]["managed"] = False
        save_cfg()
        await self.notify()
        return self.snapshot()


def ensure_model_dirs():
    """models/ の下のフォルダを全部先に作る（setupwiz は実在するフォルダを探すので、空の models/ だけでは見つからない）"""
    for sub in MODEL_SUBDIRS:
        (MODELS_DIR / sub).mkdir(parents=True, exist_ok=True)


manager = EngineManager()
