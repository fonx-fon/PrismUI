"""保存した画像（output_dir）と一時保存画像（temp_dir）の索引。ボツ箱もここで扱う。

- PNG の文字情報（A1111形式の parameters）を読み、画面の履歴と同じ形のパラメータにして持つ
- 通常・ボツ箱の索引は .cache/gallery.json に置き、更新日時とサイズが変わったファイルだけ読み直す
- 一時保存（temp_dir）は保存しないモードで生成した画像の仮置き場。起動時に掃除し、必要な画像だけ通常フォルダへ昇格できる
- ボツは output_dir/_trash/ に移す（ボツ箱から戻すことも、まとめて完全削除することもできる）
"""
import json
import re
import shutil
import struct
import time
import zlib
from pathlib import Path

from gen import spectrum as spectrum_mod
from backends.mapping import A1111_SAMPLER, A1111_SCHED
from core.i18n import tr

TRASH = "_trash"
DAY_RE = re.compile(r"\d{4}-\d{2}-\d{2}$")
IMG_EXT = (".png", ".jpg", ".jpeg", ".webp")
LORA_RE = re.compile(r"<lora:([^:>]+)(?::[^>]*)?>", re.I)
PARAM_RE = re.compile(r'\s*([\w \-/.+]+?):\s*("(?:\\.|[^\\"])*"|[^,]*)(?:,|$)')
SAMPLER_REV = {v.lower(): k for k, v in A1111_SAMPLER.items()}
SCHED_REV = {v.lower(): k for k, v in A1111_SCHED.items()}
REFRESH_SEC = 2.0
CACHE_VER = 1


# ---------- PNG の読み取り ----------
def png_info(path: Path):
    """(幅, 高さ, parameters の文字列) を返す。画像本体（IDAT）は読み飛ばす"""
    w = h = None
    text = None
    with open(path, "rb") as f:
        if f.read(8) != b"\x89PNG\r\n\x1a\n":
            return None, None, None
        while True:
            head = f.read(8)
            if len(head) < 8:
                break
            n, ctype = struct.unpack(">I", head[:4])[0], head[4:]
            if ctype == b"IHDR":
                d = f.read(n)
                w, h = struct.unpack(">II", d[:8])
                f.seek(4, 1)
            elif ctype in (b"tEXt", b"iTXt", b"zTXt") and text is None:
                d = f.read(n)
                f.seek(4, 1)
                key, _, rest = d.partition(b"\0")
                if key != b"parameters":
                    continue
                try:
                    if ctype == b"tEXt":
                        text = rest.decode("latin-1")
                    elif ctype == b"zTXt":
                        text = zlib.decompress(rest[1:]).decode("latin-1")
                    else:   # iTXt: 圧縮フラグ, 方式, 言語\0, 訳語\0, 本文
                        comp = rest[0]
                        body = rest[2:].split(b"\0", 2)[-1]
                        text = (zlib.decompress(body) if comp else body).decode("utf-8")
                except Exception:
                    pass
            elif ctype == b"IEND":
                break
            else:
                f.seek(n + 4, 1)
    return w, h, text


def _num(s, conv):
    try:
        return conv(s)
    except Exception:
        return None


def parse_params(text: str) -> dict:
    """A1111形式の文字列を、画面の履歴と同じ形（generate に渡すのと同じキー）にする"""
    lines = (text or "").strip().split("\n")
    si = next((i for i in range(len(lines) - 1, -1, -1) if lines[i].startswith("Steps: ")), -1)
    body = "\n".join(lines[:si] if si >= 0 else lines)
    settings = {}
    for m in PARAM_RE.finditer("\n".join(lines[si:]) if si >= 0 else ""):
        v = m.group(2).strip()
        if v.startswith('"'):
            try:
                v = json.loads(v)
            except Exception:
                pass
        settings[m.group(1).strip()] = v
    ni = body.find("Negative prompt:")
    pos = (body[:ni] if ni >= 0 else body).strip()
    neg = body[ni + 16:].strip() if ni >= 0 else ""
    size = re.match(r"(\d+)\s*x\s*(\d+)", settings.get("Size", ""))
    smp = settings.get("Sampler", "")
    sch = settings.get("Schedule type", "")
    p = {"positive": pos, "negative": neg,
         "steps": _num(settings.get("Steps"), int), "cfg": _num(settings.get("CFG scale"), float),
         "seed": _num(settings.get("Seed"), int),
         "width": int(size.group(1)) if size else None, "height": int(size.group(2)) if size else None,
         "sampler_name": SAMPLER_REV.get(smp.lower(), smp or None),
         "scheduler": SCHED_REV.get(sch.lower(), sch or None),
         "batch_size": _num(settings.get("Batch size"), int) or 1,
         "model": settings.get("Model") or None,
         "template": settings.get("Template") or None,
         "negative_template": settings.get("Negative Template") or None}
    if settings.get("Denoising strength") is not None:
        p["denoise"] = _num(settings.get("Denoising strength"), float)
    cs = _num(settings.get("Clip skip"), int)
    if cs is not None and 1 <= cs <= 12:   # 範囲外・数でない値は書かれていないもの（= 1）とみなす
        p["clip_skip"] = cs
    gt = _num(str(settings.get("Generation time") or "").rstrip("s"), float)
    if gt is not None:
        p["gen_time"] = gt
    if settings.get("Mask blur") is not None:
        p["mask_blur"] = _num(settings.get("Mask blur"), int)
    if settings.get("Inpaint area"):
        p["inpaint_only_masked"] = str(settings.get("Inpaint area")).strip().lower() == "only masked"
    if settings.get("Masked area padding") is not None:
        p["inpaint_padding"] = _num(settings.get("Masked area padding"), int)
    if settings.get("Hires upscaler") or settings.get("Hires upscale") is not None:
        hr = {
            "upscaler": str(settings.get("Hires upscaler") or "Lanczos"),
            "scale": _num(settings.get("Hires upscale"), float),
            "steps": _num(settings.get("Hires steps"), int),
            "denoise": _num(settings.get("Hires denoising strength") or settings.get("Denoising strength"), float),
            "cfg": _num(settings.get("Hires CFG Scale"), float),
        }
        hr_smp = settings.get("Hires sampler", "")
        hr_sch = settings.get("Hires schedule type", "")
        if hr_smp:
            hr["sampler_name"] = SAMPLER_REV.get(hr_smp.lower(), hr_smp)
        if hr_sch:
            hr["scheduler"] = SCHED_REV.get(hr_sch.lower(), hr_sch)
        hr["refine"] = hr["denoise"] is not None or hr["steps"] is not None
        p["hires"] = {k: v for k, v in hr.items() if v is not None}
    sp = spectrum_mod.from_infotext(settings)
    if sp:
        p["spectrum"] = sp
    ad_units = []
    for idx, suf in enumerate(("", " 2nd", " 3rd", " 4th")):
        m_name = settings.get(f"ADetailer model{suf}")
        if not m_name:
            continue
        st_val = str(settings.get(f"ADetailer status{suf}") or "").strip()
        det_val = _num(settings.get(f"ADetailer detected{suf}"), int)
        if det_val is None and st_val in ("未検出", "not detected"):
            det_val = 0
        sam_m = settings.get(f"ADetailer SAM model{suf}")
        sam_thr = _num(settings.get(f"ADetailer SAM threshold{suf}"), float)
        ad_units.append({
            "unit": idx + 1,
            "enabled": True,
            "model": str(m_name),
            "prompt": str(settings.get(f"ADetailer prompt{suf}") or ""),
            "negative_prompt": str(settings.get(f"ADetailer negative prompt{suf}") or ""),
            "confidence": _num(settings.get(f"ADetailer confidence{suf}"), float),
            "mask_dilation": _num(settings.get(f"ADetailer dilate erode{suf}"), int),
            "mask_blur": _num(settings.get(f"ADetailer mask blur{suf}"), int),
            "denoise": _num(settings.get(f"ADetailer denoising strength{suf}"), float),
            "padding": _num(settings.get(f"ADetailer inpaint padding{suf}"), int),
            "resolution": _num(settings.get(f"ADetailer inpaint width{suf}"), int),
            "detected": det_val,
            "use_sam": bool(sam_m),
            "sam_model": str(sam_m) if sam_m else None,
            "sam_mask_threshold": sam_thr,
        })
    if ad_units:
        p["adetailer"] = ad_units
    if p["cfg"] is not None and p["cfg"].is_integer():
        p["cfg"] = int(p["cfg"])
    return p


def _lora_stems(text):
    return sorted({m.group(1).replace("\\", "/").split("/")[-1].lower() for m in LORA_RE.finditer(text or "")})


def is_safe_temp_dir(troot: Path, oroot: Path) -> bool:
    """一時保存フォルダとして安全か判定（保存先本体・その親・ドライブ直下・ボツ箱との重複を拒否）"""
    try:
        t = troot.resolve()
        o = oroot.resolve()
        trash = (o / TRASH).resolve()
    except Exception:
        return False
    if t == t.parent:
        return False
    if t == o or t in o.parents:
        return False
    if t == trash or trash in t.parents or t in trash.parents:
        return False
    return True


def _remove_empty_dirs(root: Path):
    """root 配下の空サブフォルダだけを下から順に消す（root 自体は残す）"""
    if not root.is_dir():
        return
    dirs = sorted((p for p in root.rglob("*") if p.is_dir()), key=lambda p: len(p.parts), reverse=True)
    for d in dirs:
        try:
            d.rmdir()
        except OSError:
            pass


def _read_entry(p: Path, old: dict | None) -> tuple[dict, bool]:
    st = p.stat()
    if old and old["mtime"] == st.st_mtime and old["size"] == st.st_size:
        return old, False
    w = h = text = None
    if p.suffix.lower() == ".png":
        try:
            w, h, text = png_info(p)
        except Exception:
            pass
    params = parse_params(text) if text else {}
    return {
        "mtime": st.st_mtime,
        "size": st.st_size,
        "w": w,
        "h": h,
        "params": params,
        "loras": _lora_stems(params.get("positive")),
    }, True


class Gallery:
    def __init__(self, root_fn, temp_root_fn, cache_path: Path):
        self.root_fn = root_fn              # 設定で変わるので関数で受け取る
        self.temp_root_fn = temp_root_fn
        self.cache_path = cache_path
        self.items: dict[str, dict] = {}
        self.temp_items: dict[str, dict] = {}
        self.root: str | None = None
        self.temp_root: str | None = None
        self.last = 0.0
        self._load()

    # ---------- キャッシュ ----------
    def _load(self):
        try:
            d = json.loads(self.cache_path.read_text(encoding="utf-8"))
            if d.get("ver") == CACHE_VER:
                self.root, self.items = d.get("root"), d.get("items", {})
        except Exception:
            pass

    def _save_cache(self):
        try:
            self.cache_path.parent.mkdir(parents=True, exist_ok=True)
            self.cache_path.write_text(json.dumps({"ver": CACHE_VER, "root": self.root, "items": self.items},
                                                  ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass

    # ---------- 索引の更新 ----------
    def refresh(self, force=False):
        root = Path(self.root_fn()).resolve()
        troot = Path(self.temp_root_fn()).resolve()
        root_changed = str(root) != self.root
        temp_changed = str(troot) != self.temp_root
        if root_changed:
            self.root, self.items = str(root), {}
        if temp_changed:
            self.temp_root, self.temp_items = str(troot), {}
        if not force and not root_changed and not temp_changed and time.time() - self.last < REFRESH_SEC:
            return
        self.last = time.time()

        # temp_dir が output_dir 配下にある場合は通常スキャンから除外する
        skip_prefix = None
        if root in troot.parents:
            skip_prefix = troot.relative_to(root).as_posix()

        seen, changed = set(), False
        if root.is_dir():
            for p in root.rglob("*"):
                if p.suffix.lower() not in IMG_EXT or not p.is_file():
                    continue
                rel = p.relative_to(root).as_posix()
                if skip_prefix and (rel == skip_prefix or rel.startswith(skip_prefix + "/")):
                    continue
                seen.add(rel)
                entry, mod = _read_entry(p, self.items.get(rel))
                if mod:
                    self.items[rel] = entry
                    changed = True
        for rel in [r for r in self.items if r not in seen]:
            del self.items[rel]
            changed = True
        if changed:
            self._save_cache()

        # 一時保存フォルダのスキャン
        tseen = set()
        if is_safe_temp_dir(troot, root) and troot.is_dir():
            for p in troot.rglob("*"):
                if p.suffix.lower() not in IMG_EXT or not p.is_file():
                    continue
                rel = p.relative_to(troot).as_posix()
                tseen.add(rel)
                entry, mod = _read_entry(p, self.temp_items.get(rel))
                if mod:
                    self.temp_items[rel] = entry
        for rel in [r for r in self.temp_items if r not in tseen]:
            del self.temp_items[rel]

    def invalidate(self):
        self.last = 0.0

    # ---------- 検索 ----------
    @staticmethod
    def _day(rel, it, is_temp=False):
        """絞り込みに使う日付。いちばん上のフォルダが日付（既定の [date]）ならそれ、
        ほかの書き方で保存したものはファイルの日付"""
        if is_temp:
            return ""
        parts = rel.split("/")
        if parts[0] == TRASH:
            parts = parts[1:]
        if len(parts) > 1 and DAY_RE.match(parts[0]):
            return parts[0]
        return time.strftime("%Y-%m-%d", time.localtime(it["mtime"])) if it.get("mtime") else ""

    def query(self, q="", day="", model="", lora="", scope="saved", offset=0, limit=200):
        self.refresh()
        saved_pool = [(rel, it, False) for rel, it in self.items.items() if not rel.startswith(TRASH + "/")]
        trash_pool = [(rel, it, False) for rel, it in self.items.items() if rel.startswith(TRASH + "/")]
        temp_pool = [(rel, it, True) for rel, it in self.temp_items.items()]
        counts = {"saved": len(saved_pool), "temp": len(temp_pool), "trash": len(trash_pool)}

        if scope == "temp":
            pool = temp_pool
        elif scope == "trash":
            pool = trash_pool
        elif scope == "all":
            pool = saved_pool + temp_pool
        else:
            scope = "saved"
            pool = saved_pool

        days, models, loras = {}, {}, {}
        for rel, it, is_t in pool:
            if not is_t:
                d = self._day(rel, it, False)
                days[d] = days.get(d, 0) + 1
            if m := it["params"].get("model"):
                models[m] = models.get(m, 0) + 1
            for x in it["loras"]:
                loras[x] = loras.get(x, 0) + 1
        words = [w.lower() for w in re.split(r"[\s,]+", q or "") if w]

        def hit(rel, it, is_t):
            p = it["params"]
            if day and self._day(rel, it, is_t) != day:
                return False
            if model and p.get("model") != model:
                return False
            if lora and lora.lower() not in it["loras"]:
                return False
            if words:
                hay = " ".join(str(p.get(k) or "") for k in ("positive", "negative", "template", "negative_template")).lower()
                hay += " " + str(p.get("seed") or "") + " " + rel.lower()
                if not all(w in hay for w in words):
                    return False
            return True

        found = sorted(((rel, it, is_t) for rel, it, is_t in pool if hit(rel, it, is_t)), key=lambda x: (-x[1]["mtime"], x[0]))
        return {
            "scope": scope,
            "total": len(found),
            "offset": offset,
            "counts": counts,
            "items": [self.item(rel, it, is_temp=is_t) for rel, it, is_t in found[offset:offset + limit]],
            "days": sorted(days.items(), reverse=True),
            "models": sorted(models.items(), key=lambda x: (-x[1], x[0].lower())),
            "loras": sorted(loras.items(), key=lambda x: (-x[1], x[0])),
        }

    def item(self, rel, it=None, *, is_temp=False):
        if is_temp:
            it = it or self.temp_items.get(rel)
            return {
                "rel": rel,
                "url": f"/api/temp/{rel}",
                "thumb": f"/api/tthumb/{rel}",
                "scope": "temp",
                "temp": True,
                "trash": False,
                "w": it["w"],
                "h": it["h"],
                "t": int(it["mtime"] * 1000),
                "params": it["params"],
            }
        it = it or self.items.get(rel)
        is_trash = rel.startswith(TRASH + "/")
        return {
            "rel": rel,
            "url": f"/api/out/{rel}",
            "thumb": f"/api/othumb/{rel}",
            "scope": "trash" if is_trash else "saved",
            "temp": False,
            "trash": is_trash,
            "w": it["w"],
            "h": it["h"],
            "t": int(it["mtime"] * 1000),
            "params": it["params"],
        }

    def get(self, rel, *, is_temp=False):
        target = self.temp_items if is_temp else self.items
        self.refresh(force=rel not in target)
        return self.item(rel, is_temp=is_temp) if rel in target else None

    # ---------- パス解決・ボツ箱・一時保存操作 ----------
    def _path(self, rel):
        root = Path(self.root_fn()).resolve()
        f = (root / rel).resolve()
        if root not in f.parents:
            raise ValueError(tr("server.common.invalidLocation"))
        return root, f

    def temp_path(self, rel):
        root = Path(self.temp_root_fn()).resolve()
        oroot = Path(self.root_fn()).resolve()
        if not is_safe_temp_dir(root, oroot):
            raise ValueError(tr("server.gallery.invalidTemporaryFolderSetting"))
        f = (root / rel).resolve()
        if root not in f.parents:
            raise ValueError(tr("server.common.invalidLocation"))
        return root, f

    def move(self, rel, to_trash: bool):
        """ボツ箱へ移す / ボツ箱から戻す。移った先の rel を返す"""
        root, src = self._path(rel)
        if not src.is_file():
            raise FileNotFoundError(rel)
        if to_trash:
            if rel.startswith(TRASH + "/"):
                return rel
            new_rel = f"{TRASH}/{rel}"
        else:
            if not rel.startswith(TRASH + "/"):
                return rel
            new_rel = rel[len(TRASH) + 1:]
        dst = root / new_rel
        n = 1
        while dst.exists():            # 同じ名前があったら _1, _2 … を付ける
            dst = dst.with_name(f"{Path(new_rel).stem}_{n}{dst.suffix}")
            n += 1
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(src), str(dst))
        new_rel = dst.relative_to(root).as_posix()
        if rel in self.items:
            it = self.items.pop(rel)
            it["mtime"] = dst.stat().st_mtime    # 移動で変わることがあるので合わせる（読み直さない）
            self.items[new_rel] = it
            self._save_cache()
        if not to_trash:
            _remove_empty_dirs(root / TRASH)
        return new_rel

    def delete_temp(self, rel: str):
        """一時保存画像を1枚削除する"""
        _troot, src = self.temp_path(rel)
        if not src.is_file():
            self.temp_items.pop(rel, None)
            raise FileNotFoundError(rel)
        src.unlink()
        self.temp_items.pop(rel, None)

    def clear_temp(self) -> int:
        """一時保存フォルダ内の画像ファイルをすべて削除する"""
        troot = Path(self.temp_root_fn()).resolve()
        oroot = Path(self.root_fn()).resolve()
        if not is_safe_temp_dir(troot, oroot):
            return 0
        deleted = 0
        if troot.is_dir():
            for p in list(troot.rglob("*")):
                if p.is_file() and p.suffix.lower() in IMG_EXT:
                    try:
                        p.unlink()
                        deleted += 1
                    except OSError:
                        pass
            _remove_empty_dirs(troot)
        self.temp_items.clear()
        self.invalidate()
        return deleted

    def purge_trash(self, days: int) -> int:
        """ボツ箱の画像のうち、ファイルの日付（生成日）から days 日を過ぎたものを完全削除する"""
        if days <= 0:
            return 0
        root = Path(self.root_fn()).resolve()
        trash_dir = root / TRASH
        if not trash_dir.is_dir():
            return 0
        limit = time.time() - days * 86400
        deleted = 0
        for p in list(trash_dir.rglob("*")):
            if not (p.is_file() and p.suffix.lower() in IMG_EXT):
                continue
            try:
                if p.stat().st_mtime < limit:
                    p.unlink()
                    deleted += 1
                    self.items.pop(p.relative_to(root).as_posix(), None)
            except OSError:
                pass
        if deleted:
            _remove_empty_dirs(trash_dir)
            self._save_cache()
            self.invalidate()
        return deleted

    def temp_to_trash(self) -> int:
        """一時保存の画像をボツ箱（output_dir/_trash）へ移す。ファイルの日付は生成日のまま"""
        troot = Path(self.temp_root_fn()).resolve()
        oroot = Path(self.root_fn()).resolve()
        if not is_safe_temp_dir(troot, oroot) or not troot.is_dir():
            return 0
        moved = 0
        for p in list(troot.rglob("*")):
            if not (p.is_file() and p.suffix.lower() in IMG_EXT):
                continue
            rel = p.relative_to(troot)
            dst = oroot / TRASH / rel
            n = 1
            while dst.exists():
                dst = dst.with_name(f"{rel.stem}_{n}{dst.suffix}")
                n += 1
            try:
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(p), str(dst))
                moved += 1
            except OSError:
                pass
        _remove_empty_dirs(troot)
        self.temp_items.clear()
        self.invalidate()
        return moved

    def clear_trash(self) -> int:
        """ボツ箱（output_dir/_trash）内の画像ファイルをすべて完全削除する"""
        root = Path(self.root_fn()).resolve()
        trash_dir = root / TRASH
        deleted = 0
        if trash_dir.is_dir():
            for p in list(trash_dir.rglob("*")):
                if p.is_file() and p.suffix.lower() in IMG_EXT:
                    try:
                        p.unlink()
                        deleted += 1
                    except OSError:
                        pass
            _remove_empty_dirs(trash_dir)
        removed = [r for r in self.items if r.startswith(TRASH + "/")]
        for r in removed:
            del self.items[r]
        if removed:
            self._save_cache()
        self.invalidate()
        return deleted
