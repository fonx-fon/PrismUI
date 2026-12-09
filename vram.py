"""ローカル GPU の VRAM 使用量（全体およびサービスプロセス別）を OS / ドライバから直接計測する。

ComfyUI (comfy-aimdo / cudaMallocAsync) や Forge Neo の API が返す
torch_vram_total / vram_free は、独自アロケータ確保分が計上されない・
他プロセスの確保分が反映されないことがあるため、ローカル接続時は
OS / GPU ドライバ側の実測値で補完する。

- GPU 全体 (total / used / free):
    1. NVIDIA NVML (nvml.dll / libnvidia-ml.so.1) — nvidia-smi と同じ物理値
    2. Windows DXGI + PDH (\\GPU Adapter Memory(*)\\Dedicated Usage) — AMD / Intel GPU 向け
- プロセス別専用 VRAM (Windows):
    iphlpapi (GetExtendedTcpTable) で対象ポートの LISTEN PID を特定し、
    子孫プロセスを含めて PDH (\\GPU Process Memory(*)\\Dedicated Usage) を合算する。
    複数 GPU 環境（iGPU + dGPU 等）でも対象 GPU の LUID のみを集計する。
"""
from __future__ import annotations

import atexit
import ctypes
import os
import re
import threading
import time
from urllib.parse import urlparse

_LOCAL_HOSTS = frozenset({"127.0.0.1", "localhost", "::1", "0.0.0.0"})
_CACHE_TTL = 0.25  # 並列ステータス取得 (/api/status) で1回の計測を共有するための短いキャッシュ


def url_port(url: str | None) -> int | None:
    """ローカルホスト向け URL のポート番号を返す。リモート URL や不正値は None。"""
    if not url:
        return None
    try:
        u = urlparse(url.strip())
    except Exception:
        return None
    host = (u.hostname or "").lower()
    if host not in _LOCAL_HOSTS:
        return None
    if u.port is not None:
        return int(u.port)
    if u.scheme == "http":
        return 80
    if u.scheme == "https":
        return 443
    return None


def is_local_url(url: str | None) -> bool:
    return url_port(url) is not None


# ---------- NVML (NVIDIA GPU 全体の物理メモリ) ----------
class _NvmlMemory(ctypes.Structure):
    _fields_ = [
        ("total", ctypes.c_ulonglong),
        ("free", ctypes.c_ulonglong),
        ("used", ctypes.c_ulonglong),
    ]


class _NvmlMonitor:
    def __init__(self):
        self._lock = threading.Lock()
        self._lib = None
        self._handle = None
        self._initialized = False
        self._failed = False

    def _ensure_init(self) -> bool:
        if self._initialized and self._handle:
            return True
        if self._failed:
            return False
        lib = None
        candidates = ("nvml.dll",) if os.name == "nt" else ("libnvidia-ml.so.1", "libnvidia-ml.so")
        for name in candidates:
            try:
                lib = ctypes.WinDLL(name) if os.name == "nt" else ctypes.CDLL(name)
                break
            except OSError:
                continue
        if lib is None:
            self._failed = True
            return False
        try:
            if lib.nvmlInit_v2() != 0:
                self._failed = True
                return False
            cnt = ctypes.c_uint(0)
            if lib.nvmlDeviceGetCount_v2(ctypes.byref(cnt)) != 0 or cnt.value == 0:
                lib.nvmlShutdown()
                self._failed = True
                return False
            # 複数 NVIDIA GPU がある場合は VRAM 容量が最大のデバイスを選ぶ
            best_h = None
            best_total = -1
            for i in range(cnt.value):
                h = ctypes.c_void_p()
                if lib.nvmlDeviceGetHandleByIndex_v2(i, ctypes.byref(h)) != 0:
                    continue
                mem = _NvmlMemory()
                if lib.nvmlDeviceGetMemoryInfo(h, ctypes.byref(mem)) == 0:
                    if mem.total > best_total:
                        best_total = mem.total
                        best_h = h
            if not best_h:
                lib.nvmlShutdown()
                self._failed = True
                return False
            self._lib = lib
            self._handle = best_h
            self._initialized = True
            return True
        except Exception:
            try:
                lib.nvmlShutdown()
            except Exception:
                pass
            self._failed = True
            return False

    def memory(self) -> dict | None:
        with self._lock:
            if not self._ensure_init():
                return None
            mem = _NvmlMemory()
            try:
                ret = self._lib.nvmlDeviceGetMemoryInfo(self._handle, ctypes.byref(mem))
                if ret == 0 and mem.total > 0:
                    return {
                        "total": int(mem.total),
                        "used": int(mem.used),
                        "free": int(mem.free),
                        "source": "nvml",
                    }
            except Exception:
                pass
            return None

    def available(self) -> bool:
        with self._lock:
            return self._ensure_init()

    def info(self) -> dict | None:
        """GPU 名・compute capability・ドライバの版（エンジン導入の判定用）。取れなければ None"""
        with self._lock:
            if not self._ensure_init():
                return None
            lib, h = self._lib, self._handle
            try:
                name = ctypes.create_string_buffer(96)
                if lib.nvmlDeviceGetName(h, name, ctypes.c_uint(96)) != 0:
                    return None
                major, minor = ctypes.c_int(0), ctypes.c_int(0)
                if lib.nvmlDeviceGetCudaComputeCapability(h, ctypes.byref(major), ctypes.byref(minor)) != 0:
                    return None
                drv = ctypes.create_string_buffer(80)
                if lib.nvmlSystemGetDriverVersion(drv, ctypes.c_uint(80)) != 0:
                    return None
                return {
                    "name": name.value.decode("utf-8", "replace"),
                    "cc": [major.value, minor.value],
                    "driver": drv.value.decode("ascii", "replace"),
                }
            except Exception:
                return None

    def shutdown(self):
        with self._lock:
            if self._initialized and self._lib is not None:
                try:
                    self._lib.nvmlShutdown()
                except Exception:
                    pass
            self._initialized = False
            self._handle = None
            self._lib = None


# ---------- Windows 固有: DXGI / iphlpapi / Toolhelp32 / PDH ----------
if os.name == "nt":
    from ctypes import wintypes

    _AF_INET = 2
    _AF_INET6 = 23
    _TCP_TABLE_OWNER_PID_LISTENER = 3
    _TH32CS_SNAPPROCESS = 0x00000002
    _PDH_FMT_LARGE = 0x00000400
    _PDH_MORE_DATA = 0x800007D2
    _DXGI_ADAPTER_FLAG_SOFTWARE = 2
    _PID_LUID_RE = re.compile(r"^pid_(\d+)_(luid_0x[0-9a-f]+_0x[0-9a-f]+)_", re.I)
    _ADAP_LUID_RE = re.compile(r"^(luid_0x[0-9a-f]+_0x[0-9a-f]+)_", re.I)

    class _LUID(ctypes.Structure):
        _fields_ = [("LowPart", wintypes.DWORD), ("HighPart", wintypes.LONG)]

    class _DXGI_ADAPTER_DESC1(ctypes.Structure):
        _fields_ = [
            ("Description", wintypes.WCHAR * 128),
            ("VendorId", wintypes.UINT),
            ("DeviceId", wintypes.UINT),
            ("SubSysId", wintypes.UINT),
            ("Revision", wintypes.UINT),
            ("DedicatedVideoMemory", ctypes.c_size_t),
            ("DedicatedSystemMemory", ctypes.c_size_t),
            ("SharedSystemMemory", ctypes.c_size_t),
            ("AdapterLuid", _LUID),
            ("Flags", wintypes.UINT),
        ]

    class _GUID(ctypes.Structure):
        _fields_ = [
            ("Data1", wintypes.DWORD),
            ("Data2", wintypes.WORD),
            ("Data3", wintypes.WORD),
            ("Data4", ctypes.c_ubyte * 8),
        ]

    _IID_IDXGIFactory1 = _GUID(
        0x770AAE78, 0xF26F, 0x4DBA,
        (ctypes.c_ubyte * 8)(0xA8, 0x29, 0x25, 0x3C, 0x83, 0xD1, 0xB3, 0x87),
    )

    class _MIB_TCPROW_OWNER_PID(ctypes.Structure):
        _fields_ = [
            ("dwState", wintypes.DWORD),
            ("dwLocalAddr", wintypes.DWORD),
            ("dwLocalPort", wintypes.DWORD),
            ("dwRemoteAddr", wintypes.DWORD),
            ("dwRemotePort", wintypes.DWORD),
            ("dwOwningPid", wintypes.DWORD),
        ]

    class _MIB_TCP6ROW_OWNER_PID(ctypes.Structure):
        _fields_ = [
            ("ucLocalAddr", ctypes.c_ubyte * 16),
            ("dwLocalScopeId", wintypes.DWORD),
            ("dwLocalPort", wintypes.DWORD),
            ("ucRemoteAddr", ctypes.c_ubyte * 16),
            ("dwRemoteScopeId", wintypes.DWORD),
            ("dwRemotePort", wintypes.DWORD),
            ("dwState", wintypes.DWORD),
            ("dwOwningPid", wintypes.DWORD),
        ]

    class _PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", wintypes.LONG),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", wintypes.WCHAR * 260),
        ]

    class _PDH_FMT_COUNTERVALUE(ctypes.Structure):
        _fields_ = [
            ("CStatus", wintypes.DWORD),
            ("largeValue", ctypes.c_longlong),
        ]

    class _PDH_FMT_COUNTERVALUE_ITEM_W(ctypes.Structure):
        _fields_ = [
            ("szName", wintypes.LPWSTR),
            ("FmtValue", _PDH_FMT_COUNTERVALUE),
        ]

    def _ntohs(p: int) -> int:
        return ((p & 0xFF) << 8) | ((p >> 8) & 0xFF)

    def _enum_dxgi_adapters() -> list[dict]:
        """ハードウェア GPU アダプタ一覧を DXGI から取得する。"""
        try:
            dxgi = ctypes.WinDLL("dxgi.dll")
        except OSError:
            return []
        factory = ctypes.c_void_p()
        if dxgi.CreateDXGIFactory1(ctypes.byref(_IID_IDXGIFactory1), ctypes.byref(factory)) != 0:
            return []
        out: list[dict] = []
        try:
            vtbl = ctypes.cast(factory, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
            release_fn = ctypes.WINFUNCTYPE(wintypes.ULONG, ctypes.c_void_p)(vtbl[2])
            enum1_fn = ctypes.WINFUNCTYPE(
                ctypes.c_long, ctypes.c_void_p, wintypes.UINT, ctypes.POINTER(ctypes.c_void_p)
            )(vtbl[12])
            idx = 0
            while True:
                adap = ctypes.c_void_p()
                if enum1_fn(factory, idx, ctypes.byref(adap)) != 0:
                    break
                idx += 1
                try:
                    avtbl = ctypes.cast(adap, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
                    arelease = ctypes.WINFUNCTYPE(wintypes.ULONG, ctypes.c_void_p)(avtbl[2])
                    get_desc1 = ctypes.WINFUNCTYPE(
                        ctypes.c_long, ctypes.c_void_p, ctypes.POINTER(_DXGI_ADAPTER_DESC1)
                    )(avtbl[10])
                    desc = _DXGI_ADAPTER_DESC1()
                    if get_desc1(adap, ctypes.byref(desc)) == 0:
                        if desc.Flags & _DXGI_ADAPTER_FLAG_SOFTWARE:
                            continue
                        luid = f"luid_0x{desc.AdapterLuid.HighPart & 0xFFFFFFFF:08x}_0x{desc.AdapterLuid.LowPart:08x}"
                        out.append({
                            "name": desc.Description,
                            "vendor_id": int(desc.VendorId),
                            "dedicated_vram": int(desc.DedicatedVideoMemory),
                            "luid": luid,
                        })
                finally:
                    arelease(adap)
            release_fn(factory)
        except Exception:
            pass
        return out

    def _get_listening_pids() -> dict[int, set[int]]:
        """TCP LISTEN 中のポート番号 → PID 集合（IPv4 / IPv6 両対応）。"""
        iphlp = ctypes.windll.iphlpapi
        res: dict[int, set[int]] = {}
        for af, row_cls in ((_AF_INET, _MIB_TCPROW_OWNER_PID), (_AF_INET6, _MIB_TCP6ROW_OWNER_PID)):
            size = wintypes.DWORD(0)
            iphlp.GetExtendedTcpTable(None, ctypes.byref(size), False, af, _TCP_TABLE_OWNER_PID_LISTENER, 0)
            if not size.value:
                continue
            buf = ctypes.create_string_buffer(size.value)
            if iphlp.GetExtendedTcpTable(buf, ctypes.byref(size), False, af, _TCP_TABLE_OWNER_PID_LISTENER, 0) != 0:
                continue
            count = ctypes.cast(buf, ctypes.POINTER(wintypes.DWORD)).contents.value
            offset = ctypes.sizeof(wintypes.DWORD)
            row_size = ctypes.sizeof(row_cls)
            for i in range(count):
                if offset + (i + 1) * row_size > size.value:
                    break
                row = row_cls.from_buffer_copy(buf, offset + i * row_size)
                pid = int(row.dwOwningPid)
                if pid <= 4:
                    continue
                port = _ntohs(int(row.dwLocalPort))
                res.setdefault(port, set()).add(pid)
        return res

    def _get_process_tree() -> dict[int, list[int]]:
        """親 PID → 子 PID リスト。"""
        k32 = ctypes.windll.kernel32
        k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
        k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
        snap = k32.CreateToolhelp32Snapshot(_TH32CS_SNAPPROCESS, 0)
        if not snap or snap == wintypes.HANDLE(-1).value:
            return {}
        children: dict[int, list[int]] = {}
        try:
            pe = _PROCESSENTRY32W()
            pe.dwSize = ctypes.sizeof(pe)
            if k32.Process32FirstW(snap, ctypes.byref(pe)):
                while True:
                    pid = int(pe.th32ProcessID)
                    ppid = int(pe.th32ParentProcessID)
                    if pid > 4 and pid != ppid:
                        children.setdefault(ppid, []).append(pid)
                    if not k32.Process32NextW(snap, ctypes.byref(pe)):
                        break
        finally:
            k32.CloseHandle(snap)
        return children

    def _expand_pids(roots: set[int], tree: dict[int, list[int]]) -> set[int]:
        out = set(roots)
        stack = list(roots)
        while stack:
            p = stack.pop()
            for c in tree.get(p, ()):
                if c not in out:
                    out.add(c)
                    stack.append(c)
        return out

    def _query_pdh_array(counter_path: str) -> list[tuple[str, int]]:
        pdh = ctypes.windll.pdh
        q = wintypes.HANDLE()
        c = wintypes.HANDLE()
        if pdh.PdhOpenQueryW(None, 0, ctypes.byref(q)) != 0:
            return []
        try:
            if pdh.PdhAddEnglishCounterW(q, counter_path, 0, ctypes.byref(c)) != 0:
                return []
            if pdh.PdhCollectQueryData(q) != 0:
                return []
            bs = wintypes.DWORD(0)
            ic = wintypes.DWORD(0)
            ret = pdh.PdhGetFormattedCounterArrayW(c, _PDH_FMT_LARGE, ctypes.byref(bs), ctypes.byref(ic), None)
            if (ret & 0xFFFFFFFF) != _PDH_MORE_DATA or not bs.value:
                return []
            buf = ctypes.create_string_buffer(bs.value)
            if pdh.PdhGetFormattedCounterArrayW(c, _PDH_FMT_LARGE, ctypes.byref(bs), ctypes.byref(ic), buf) != 0:
                return []
            items = ctypes.cast(buf, ctypes.POINTER(_PDH_FMT_COUNTERVALUE_ITEM_W))
            out: list[tuple[str, int]] = []
            for i in range(ic.value):
                it = items[i]
                if it.FmtValue.CStatus == 0 and it.szName:
                    val = int(it.FmtValue.largeValue)
                    if val >= 0:
                        out.append((it.szName, val))
            return out
        except Exception:
            return []
        finally:
            pdh.PdhCloseQuery(q)


class _VramMonitor:
    def __init__(self):
        self._lock = threading.Lock()
        self._nvml = _NvmlMonitor()
        self._primary_adapter: dict | None = None
        self._adapter_checked = False
        self._cache_ts = 0.0
        self._cache_gpu: dict | None = None
        self._cache_ports: dict[int, set[int]] = {}
        self._cache_tree: dict[int, list[int]] = {}
        self._cache_pid_vram: dict[int, int] | None = None  # None = PDH 利用不可

    def _get_primary_adapter(self) -> dict | None:
        if self._adapter_checked:
            return self._primary_adapter
        self._adapter_checked = True
        if os.name != "nt":
            return None
        adaps = _enum_dxgi_adapters()
        if not adaps:
            return None
        # NVML が使える場合は NVIDIA (0x10DE) を優先し、VRAM 最大のハードウェア GPU を選ぶ
        if self._nvml.available():
            nv = [a for a in adaps if a["vendor_id"] == 0x10DE]
            if nv:
                adaps = nv
        self._primary_adapter = max(adaps, key=lambda a: a["dedicated_vram"])
        return self._primary_adapter

    def _refresh_locked(self, force: bool = False):
        now = time.monotonic()
        if not force and (now - self._cache_ts) < _CACHE_TTL:
            return
        self._cache_ts = now

        # 1. GPU 全体
        gpu = self._nvml.memory()
        primary = self._get_primary_adapter() if os.name == "nt" else None
        target_luid = primary["luid"] if primary else None

        if gpu is None and os.name == "nt" and primary and primary["dedicated_vram"] > 0:
            adap_items = _query_pdh_array(r"\GPU Adapter Memory(*)\Dedicated Usage")
            used = 0
            found = False
            for name, val in adap_items:
                m = _ADAP_LUID_RE.match(name)
                if m and m.group(1).lower() == target_luid:
                    used += val
                    found = True
            if found:
                total = primary["dedicated_vram"]
                gpu = {
                    "total": total,
                    "used": used,
                    "free": max(0, total - used),
                    "source": "pdh",
                }
        self._cache_gpu = gpu

        # 2. プロセス別専用 VRAM (Windows PDH + iphlpapi)
        if os.name == "nt":
            proc_items = _query_pdh_array(r"\GPU Process Memory(*)\Dedicated Usage")
            if proc_items:
                by_pid: dict[int, int] = {}
                for name, val in proc_items:
                    if val <= 0:
                        continue
                    m = _PID_LUID_RE.match(name)
                    if not m:
                        continue
                    if target_luid and m.group(2).lower() != target_luid:
                        continue
                    pid = int(m.group(1))
                    by_pid[pid] = by_pid.get(pid, 0) + val
                self._cache_pid_vram = by_pid
                self._cache_ports = _get_listening_pids()
                self._cache_tree = _get_process_tree()
            else:
                self._cache_pid_vram = None
                self._cache_ports = {}
                self._cache_tree = {}
        else:
            self._cache_pid_vram = None

    def invalidate(self):
        with self._lock:
            self._cache_ts = 0.0

    def gpu_memory(self, *, force: bool = False) -> dict | None:
        with self._lock:
            self._refresh_locked(force=force)
            return dict(self._cache_gpu) if self._cache_gpu else None

    def process_vram(self, url: str | None, *, force: bool = False) -> int | None:
        port = url_port(url)
        if port is None:
            return None
        with self._lock:
            self._refresh_locked(force=force)
            if self._cache_pid_vram is None:
                return None
            roots = self._cache_ports.get(port)
            if not roots:
                return None
            pids = _expand_pids(roots, self._cache_tree)
            return sum(self._cache_pid_vram.get(p, 0) for p in pids)

    def gpu_info(self) -> dict | None:
        return self._nvml.info()

    def shutdown(self):
        self._nvml.shutdown()


_MONITOR = _VramMonitor()
atexit.register(_MONITOR.shutdown)


def gpu_memory(*, force: bool = False) -> dict | None:
    """ローカル GPU 全体の VRAM 情報 {"total", "used", "free", "source"} を返す（取得不可時は None）。"""
    return _MONITOR.gpu_memory(force=force)


def gpu_info() -> dict | None:
    """NVIDIA GPU の {"name", "cc": [major, minor], "driver": "616.64"}。NVIDIA でない・取れないときは None。
    NVML の初期化は VRAM の計測と共有する"""
    return _MONITOR.gpu_info()


def process_vram(url: str | None, *, force: bool = False) -> int | None:
    """ローカルサービス URL に対応するプロセスツリーの専用 VRAM 使用量（バイト）を返す。"""
    return _MONITOR.process_vram(url, force=force)


def measure_service(url: str | None, *, force: bool = False) -> tuple[dict | None, int | None]:
    """ローカルサービス URL に対し (gpu_memory, process_vram) をまとめて取得する。リモート URL は (None, None)。"""
    if not is_local_url(url):
        return None, None
    return _MONITOR.gpu_memory(force=force), _MONITOR.process_vram(url, force=False)


def invalidate():
    """直近キャッシュを破棄する（メモリ解放直後など）。"""
    _MONITOR.invalidate()
