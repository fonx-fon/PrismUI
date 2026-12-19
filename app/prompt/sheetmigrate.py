"""LoRA シートの記号を @ から % に変えたときの、保存済みデータの書き換え（起動時に 1 回だけ）

前の書き方の @シート名 を %シート名 にする。名前がどれかのプロファイルのシートと完全に一致するものだけで、
それ以外の @（Anima の絵師タグなど）は触らない（promptexpand.legacy_sheet）。
対象は辞書・プリセット・画面の状態・シートのプロンプトの欄（PROMPT_KEYS）と、ワイルドカードのファイル。
名前・ファイル名などほかの欄は書き換えない。ギャラリーの画像に埋め込んだ設定や、ここで書き換えなかったものは、
展開するときに legacy_sheet で読み替える。

書き換える前のファイルは userdata/backup/sheet-pct-<日時>/ に同じ並びで残す。終わったら
userdata/migrations.json に印を残し、2 回目からは何もしない（書き込めなかったファイルがあっても印は残し、
起動のたびに失敗を繰り返さない。書き込めなかったファイルは印とログに残す）。書き換えた数は、画面が最初に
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
# プロンプトを入れる欄の名前（辞書・シートの content / off_content / common、プリセットの positive / negative、
# 画面の状態の pos / neg / prompt / negative_prompt、XYZ Plot の軸の values）
PROMPT_KEYS = frozenset({"content", "off_content", "common", "positive", "negative",
                         "pos", "neg", "prompt", "negative_prompt", "values"})


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    # 改行（CRLF / LF）や BOM・文字コードをそのまま残すため、テキストではなくバイト列で書く
    tmp = path.with_name(path.name + ".tmp")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def _walk(v, in_prompt: bool = False):
    """JSON の値の中の、プロンプトの欄（PROMPT_KEYS。その中のリストも）の文字列を読み替える → (新しい値, 読み替えた数)"""
    if isinstance(v, str):
        return pexp.legacy_sheet_n(v) if in_prompt else (v, 0)
    if isinstance(v, list):
        out, n = [], 0
        for x in v:
            nx, k = _walk(x, in_prompt)
            out.append(nx)
            n += k
        return out, n
    if isinstance(v, dict):
        out, n = {}, 0
        for key, x in v.items():
            nx, k = _walk(x, key in PROMPT_KEYS)
            out[key] = nx
            n += k
        return out, n
    return v, 0


def _decode(data: bytes) -> tuple[str, str] | None:
    # ワイルドカードの読み方（promptexpand._txt_lines）と同じく UTF-8、だめなら cp932。どちらでもなければ触らない
    for enc in ("utf-8", "cp932"):
        try:
            return data.decode(enc), enc
        except UnicodeDecodeError:
            continue
    return None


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
    failed: list[str] = []
    count = 0

    def keep(p: Path, rel: str):
        dst = backup / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(p, dst)

    # シートが 1 つもなければ読み替えるものはない（legacy_sheet_n が何も変えない）
    for p in json_files:
        try:
            raw = p.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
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
        try:
            keep(p, p.name)
            atomic_write_json(p, new)
        except OSError as e:
            failed.append(p.name)
            print(f"[PrismUI] LoRA sheet syntax: could not rewrite {p}: {e}")
            continue
        changed.append(p.name)
        count += n

    if wildcard_dir and wildcard_dir.is_dir():
        for p in sorted(wildcard_dir.rglob("*")):
            if not p.is_file() or p.suffix.lower() not in WILDCARD_EXTS:
                continue
            try:
                dec = _decode(p.read_bytes())
            except OSError:
                continue
            if not dec or "@" not in dec[0]:
                continue
            text, enc = dec
            new, n = pexp.legacy_sheet_n(text)
            if not n:
                continue
            rel = "wildcards/" + p.relative_to(wildcard_dir).as_posix()
            try:
                keep(p, rel)
                _atomic_write_bytes(p, new.encode(enc))
            except (OSError, UnicodeEncodeError) as e:
                failed.append(rel)
                print(f"[PrismUI] LoRA sheet syntax: could not rewrite {p}: {e}")
                continue
            changed.append(rel)
            count += n

    res = {"at": time.strftime("%Y-%m-%d %H:%M:%S"), "count": count, "files": changed, "failed": failed,
           "backup": str(backup) if changed else "", "notified": not changed}
    marks[KEY] = res
    atomic_write_json(marks_path, marks)
    if changed:
        print(f"[PrismUI] LoRA sheet syntax: rewrote {count} '@name' to '%name' in {len(changed)} files (backup: {backup})")
    return res


def take_notice(userdata: Path) -> dict | None:
    """書き換えたことをまだ画面に知らせていなければ、数を返して知らせ済みにする"""
    marks_path = userdata / "migrations.json"
    marks = _load_marks(marks_path)
    res = marks.get(KEY)
    if not isinstance(res, dict) or res.get("notified", True):
        return None
    res["notified"] = True
    atomic_write_json(marks_path, marks)
    return {"count": res.get("count", 0), "files": len(res.get("files") or []), "backup": res.get("backup", "")}
