"""LoRA シートの記号を @ から % に変えたときの、保存済みデータの書き換え（起動時に 1 回だけ）

前の書き方の @シート名 を %シート名 にする。名前がどれかのプロファイルのシートと完全に一致するものだけで、
それ以外の @（Anima の絵師タグなど）は触らない（決まりは promptexpand.legacy_sheet と同じ）。
対象は辞書・プリセット・画面の状態・シート・ワイルドカードのファイル。ギャラリーの画像に埋め込んだ設定は
書き換えず、展開するときに legacy_sheet で読み替える。

書き換える前のファイルは userdata/backup/sheet-pct-<日時>/ に同じ並びで残す。終わったら
userdata/migrations.json に印を残し、2 回目からは何もしない。書き換えた件数は、画面が最初に
/api/lora-sheet/status を読んだときに 1 回だけ知らせる（take_notice）。
"""
import json
import os
import shutil
import time
from pathlib import Path

from core.util import atomic_write_json
from prompt import promptexpand as pexp

KEY = "sheet_pct"
WILDCARD_EXTS = (".txt", ".yaml", ".yml")


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    # 改行（CRLF / LF）や BOM をそのまま残すため、テキストではなくバイト列で書く
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def _walk(v):
    """JSON の値の中の文字列をすべて読み替える → (新しい値, 書き換えた数)"""
    if isinstance(v, str):
        nv = pexp.legacy_sheet(v)
        return nv, int(nv != v)
    if isinstance(v, list):
        out, n = [], 0
        for x in v:
            nx, k = _walk(x)
            out.append(nx)
            n += k
        return out, n
    if isinstance(v, dict):
        out, n = {}, 0
        for key, x in v.items():
            nx, k = _walk(x)
            out[key] = nx
            n += k
        return out, n
    return v, 0


def _load_marks(path: Path) -> dict:
    try:
        d = json.loads(path.read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def run(userdata: Path, json_files: list[Path], wildcard_dir: Path | None) -> dict | None:
    """まだなら書き換える。書き換えた結果（印に残したもの）を返す。もう済んでいれば None"""
    marks_path = userdata / "migrations.json"
    marks = _load_marks(marks_path)
    if KEY in marks:
        return None
    backup = userdata / "backup" / time.strftime("sheet-pct-%Y%m%d-%H%M%S")
    changed: list[str] = []
    count = 0

    def keep(p: Path, rel: str):
        dst = backup / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(p, dst)

    # シートが 1 つもなければ読み替えるものはない（legacy_sheet が何も変えない）
    for p in json_files:
        try:
            raw = p.read_text(encoding="utf-8")
        except OSError:
            continue
        if "@" not in raw:
            continue
        try:
            data = json.loads(raw)
        except ValueError:
            continue
        new, n = _walk(data)
        if not n:
            continue
        keep(p, p.name)
        atomic_write_json(p, new)
        changed.append(p.name)
        count += n

    if wildcard_dir and wildcard_dir.is_dir():
        for p in sorted(wildcard_dir.rglob("*")):
            if not p.is_file() or p.suffix.lower() not in WILDCARD_EXTS:
                continue
            try:
                data = p.read_bytes()
                text = data.decode("utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            if "@" not in text:
                continue
            new = "".join(pexp.legacy_sheet(line) for line in text.splitlines(keepends=True))
            if new == text:
                continue
            n = sum(a != b for a, b in zip(text.splitlines(), new.splitlines()))
            rel = p.relative_to(wildcard_dir).as_posix()
            keep(p, "wildcards/" + rel)
            _atomic_write_bytes(p, new.encode("utf-8"))
            changed.append("wildcards/" + rel)
            count += n

    res = {"at": time.strftime("%Y-%m-%d %H:%M:%S"), "count": count, "files": changed,
           "backup": str(backup) if changed else "", "notified": not changed}
    marks[KEY] = res
    atomic_write_json(marks_path, marks)
    if changed:
        print(f"[PrismUI] LoRA sheet syntax: rewrote {count} '@name' to '%name' in {len(changed)} files (backup: {backup})")
    return res


def take_notice(userdata: Path) -> dict | None:
    """書き換えたことをまだ画面に知らせていなければ、件数を返して知らせ済みにする"""
    marks_path = userdata / "migrations.json"
    marks = _load_marks(marks_path)
    res = marks.get(KEY)
    if not isinstance(res, dict) or res.get("notified", True):
        return None
    res["notified"] = True
    atomic_write_json(marks_path, marks)
    return {"count": res.get("count", 0), "files": len(res.get("files") or []), "backup": res.get("backup", "")}
