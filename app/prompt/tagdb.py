"""Danbooru タグ補完用の一覧を作る

元データは次のどちらか（取得済みのものを優先）:
  - 取得済み: 設定の「タグ一覧を更新」で Hugging Face から .cache/tagsrc/ に取ってきたファイル
      qdlabs/danbooru-tags の tags.parquet（タグ名・投稿数・カテゴリ。Apache-2.0）
      newtextdoc1111/danbooru-tag-csv の danbooru_tags.csv（日本語などの別名）
  - 同梱版: data/tags_ac.json.gz（qdlabs だけから作った英字のみの一覧。別名なし）

ブラウザに渡す一覧 .cache/tags_ac.json（と .json.gz）:

    {"meta": {"src": …, "min_count": …, "schema_version": …, "count": …, "has_alias": …, "data_date": …},
     "tags": [[name, post_count, category, "alias1,alias2"], …]}   # 投稿数の降順

meta が今の設定・元データと食い違うときだけ作り直す。

同梱版の作り方（app/ を作業フォルダにして、モジュールとして動かす。python prompt/tagdb.py では core などを import できない）:
    uv run python -m prompt.tagdb bundle <tags.parquet> <データの日付 例 2025-09-02>
"""
from __future__ import annotations

import csv
import gzip
import hashlib
import json
import re
import shutil
import sys
import threading
import time
import unicodedata
from pathlib import Path
from core.i18n import tr
from paths import APP_DIR

SCHEMA_VERSION = 3  # 3: 元データを Parquet/CSV（または同梱版）に変更
# 0=general, 3=copyright, 4=character, 5=meta（1=artist は元データにほぼ無いので対象外）
CATEGORIES = (0, 3, 4, 5)
DEFAULT_MIN_COUNT = 50

BUNDLE_PATH = APP_DIR / "data" / "tags_ac.json.gz"

# Hugging Face から取ってくる元データ（key: (表示名, ダウンロードURL, データセットAPI, 保存名)）
SOURCES = {
    "tags": ("qdlabs/danbooru-tags",
             "https://huggingface.co/datasets/qdlabs/danbooru-tags/resolve/main/tags.parquet",
             "https://huggingface.co/api/datasets/qdlabs/danbooru-tags",
             "qdlabs_tags.parquet"),
    "alias": ("newtextdoc1111/danbooru-tag-csv",
              "https://huggingface.co/datasets/newtextdoc1111/danbooru-tag-csv/resolve/main/danbooru_tags.csv",
              "https://huggingface.co/api/datasets/newtextdoc1111/danbooru-tag-csv",
              "newtextdoc_tags.csv"),
}

# alias は英数字・記号と、かな・漢字だけのものを残す（ハングル・キリル文字などは落とす）
_ALIAS_OK = re.compile(r"^[\x20-\x7e　-ヿ㐀-䶿一-鿿＀-￯]+$")
_MAX_ALIAS_LEN = 40


def _clean_aliases(raw: str | None, name: str) -> str:
    if not raw:
        return ""
    out, seen = [], {name.lower()}
    for a in raw.split(","):
        a = a.strip()
        if not a or len(a) > _MAX_ALIAS_LEN or a.lower() in seen or not _ALIAS_OK.match(a):
            continue
        seen.add(a.lower())
        out.append(a)
    return ",".join(out)


_NON_ASCII = re.compile(r"[^\x00-\x7f]")
JP_ALIAS_MAX_TAGS = 2   # 1つの日本語 alias が指してよいタグの数（投稿数の上位から）


def jp_key(s: str) -> str:
    """日本語 alias の照合キー。画面側の jpKey() と同じ処理（NFKC・カタカナ→ひらがな・小文字・空白除去）"""
    s = unicodedata.normalize("NFKC", s).lower()
    s = "".join(chr(ord(c) - 0x60) if "ァ" <= c <= "ヶ" else c for c in s)
    return re.sub(r"\s+", "", s)


def _trim_shared_jp_aliases(tags: list) -> list:
    """複数のタグを指す日本語 alias を、投稿数の上位 JP_ALIAS_MAX_TAGS 件だけに残す。
    （提督→6タグ、黒森峰女学園→所属キャラ5人 のように候補が埋まるのを防ぐ）
    tags は投稿数の降順なので、先に出てきたものが上位。落としたものの一覧を返す"""
    owners: dict[str, list[int]] = {}
    for i, t in enumerate(tags):
        for a in t[3].split(",") if t[3] else []:
            if _NON_ASCII.search(a):
                owners.setdefault(jp_key(a), []).append(i)
    drop: dict[int, set[str]] = {}
    report = []
    for key, idxs in owners.items():
        idxs = list(dict.fromkeys(idxs))
        if len(idxs) <= JP_ALIAS_MAX_TAGS:
            continue
        for i in idxs[JP_ALIAS_MAX_TAGS:]:
            drop.setdefault(i, set()).add(key)
        report.append({"alias": key, "kept": [tags[i][0] for i in idxs[:JP_ALIAS_MAX_TAGS]],
                       "dropped": [tags[i][0] for i in idxs[JP_ALIAS_MAX_TAGS:]]})
    for i, keys in drop.items():
        tags[i][3] = ",".join(a for a in tags[i][3].split(",") if not (_NON_ASCII.search(a) and jp_key(a) in keys))
    report.sort(key=lambda r: -len(r["dropped"]))
    return report


# ---------- 元データの読み込み ----------
def read_parquet_tags(path: Path) -> list[list]:
    """qdlabs の tags.parquet → [[name, count, category, ""], …]（廃止タグを除き、同名は投稿数の多い方）"""
    import pyarrow.parquet as pq
    t = pq.read_table(path, columns=["name", "post_count", "category", "is_deprecated"]).to_pydict()
    best: dict[str, list] = {}
    for n, c, k, dep in zip(t["name"], t["post_count"], t["category"], t["is_deprecated"]):
        if dep or not n:
            continue
        cur = best.get(n)
        if cur is None or c > cur[1]:
            best[n] = [str(n), int(c), int(k), ""]
    return list(best.values())


def read_alias_csv(path: Path) -> dict[str, str]:
    """newtextdoc の danbooru_tags.csv（tag,category,count,alias）→ {tag: "alias1,alias2"}"""
    out = {}
    with path.open(encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            if row.get("tag") and row.get("alias"):
                out[row["tag"]] = row["alias"]
    return out


def read_bundle(path: Path = BUNDLE_PATH) -> tuple[dict, list[list]]:
    d = json.loads(gzip.decompress(path.read_bytes()))
    return d.get("meta") or {}, d.get("tags") or []


def make_vocab(rows: list[list], aliases: dict[str, str] | None, min_count: int, meta: dict) -> dict:
    """行を絞って並べ、別名を付けた一覧を作る。trimmed（絞った日本語 alias の一覧）も返す"""
    aliases = aliases or {}
    tags = [[n, c, k, _clean_aliases(aliases.get(n) or a, n)] for n, c, k, a in rows
            if k in CATEGORIES and c >= min_count]
    tags.sort(key=lambda t: (-t[1], t[0]))
    trimmed = _trim_shared_jp_aliases(tags)
    return {
        "trimmed": trimmed,
        "meta": {**meta, "min_count": min_count, "schema_version": SCHEMA_VERSION, "count": len(tags),
                 "has_alias": any(t[3] for t in tags)},
        "tags": tags,
    }


def _dump(data: dict) -> bytes:
    return json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def build_bundle(parquet: Path, data_date: str, out: Path = BUNDLE_PATH, min_count: int = DEFAULT_MIN_COUNT) -> dict:
    """配布用の同梱版（英字のみ・別名なし）を作る"""
    data = make_vocab(read_parquet_tags(parquet), None, min_count,
                      {"src": f"bundle:{data_date}", "data_date": data_date, "source": SOURCES["tags"][0]})
    data.pop("trimmed")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(gzip.compress(_dump(data), compresslevel=9, mtime=0))
    return data["meta"]


# ---------- 一覧の作成と作り直しの判定 ----------
class TagVocab:
    def __init__(self, cache_dir: Path, bundle: Path = BUNDLE_PATH):
        self.json_path = cache_dir / "tags_ac.json"
        self.gz_path = cache_dir / "tags_ac.json.gz"
        self.src_dir = cache_dir / "tagsrc"
        self.bundle = bundle
        self._lock = threading.Lock()
        self.error = ""

    # 取得済みの元データ
    def src_file(self, key: str) -> Path:
        return self.src_dir / SOURCES[key][3]

    def src_info(self) -> dict:
        try:
            return json.loads((self.src_dir / "info.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def _source(self) -> tuple[str, str] | None:
        """(種類, 識別子)。取得済み > 同梱版。どちらも無ければ None"""
        p = self.src_file("tags")
        if p.is_file():
            a = self.src_file("alias")
            return "download", f"dl:{int(p.stat().st_mtime)}:{int(a.stat().st_mtime) if a.is_file() else 0}"
        if self.bundle.is_file():
            return "bundle", f"bundle:{int(self.bundle.stat().st_mtime)}"
        return None

    def _read_meta(self) -> dict | None:
        try:
            with self.json_path.open(encoding="utf-8") as f:
                head = f.read(1024)  # meta は先頭に書いてある
            m = re.search(r'"meta":\s*(\{[^{}]*\})', head)
            return json.loads(m.group(1)) if m else None
        except (OSError, ValueError):
            return None

    def current(self) -> dict | None:
        """今の一覧の meta（作り直しはしない）"""
        return self._read_meta()

    def ensure(self, min_count: int, force: bool = False) -> dict | None:
        """一覧を最新にして meta を返す。元データが無ければ None"""
        src = self._source()
        if not src:
            self.error = tr("server.tags.noTagListDownloadSettings")
            return None
        kind, sid = src
        with self._lock:
            cur = self._read_meta()
            if (not force and cur and cur.get("sid") == sid and cur.get("min_count_req") == min_count
                    and cur.get("schema_version") == SCHEMA_VERSION and self.gz_path.is_file()):
                return cur
            try:
                if kind == "download":
                    info = self.src_info()
                    a = self.src_file("alias")
                    rows = read_parquet_tags(self.src_file("tags"))
                    aliases = read_alias_csv(a) if a.is_file() else None
                    meta = {"src": "download", "data_date": info.get("tags_modified") or "",
                            "fetched_at": info.get("fetched_at") or ""}
                    eff = min_count
                else:
                    bmeta, rows = read_bundle(self.bundle)
                    aliases = None
                    meta = {"src": "bundle", "data_date": bmeta.get("data_date") or ""}
                    # 同梱版は作ったときの下限より下は無い
                    eff = max(min_count, int(bmeta.get("min_count") or DEFAULT_MIN_COUNT))
                    if eff != min_count:
                        meta["min_count_note"] = tr("server.tags.bundledListOnlyHasTags", eff=eff)
                data = make_vocab(rows, aliases, eff, {**meta, "sid": sid, "min_count_req": min_count})
            except Exception as e:  # noqa: BLE001 壊れたファイルなど
                self.error = tr("server.tags.cannotBuildTagList", e=e)
                return None
            # 絞った alias の一覧は確認用にテキストで残す（画面には送らない）
            self._write_report(data.pop("trimmed", []))
            body = _dump(data)
            self.json_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.json_path.with_suffix(".tmp")
            tmp.write_bytes(body)
            tmp.replace(self.json_path)
            tmpgz = self.gz_path.with_suffix(".tmp")
            tmpgz.write_bytes(gzip.compress(body, compresslevel=6))
            tmpgz.replace(self.gz_path)
            self.error = ""
            return data["meta"]

    def _write_report(self, trimmed: list) -> None:
        lines = [f"# 複数のタグを指すため、投稿数の上位{JP_ALIAS_MAX_TAGS}件に絞った日本語 alias（{len(trimmed)}件）",
                 "# alias\t残したタグ\t落としたタグ"]
        lines += [f"{r['alias']}\t{', '.join(r['kept'])}\t{', '.join(r['dropped'])}" for r in trimmed]
        try:
            (self.json_path.parent / "tags_alias_trimmed.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
        except OSError:
            pass

    @staticmethod
    def etag(meta: dict) -> str:
        key = json.dumps({k: meta.get(k) for k in ("sid", "min_count_req", "schema_version")}, sort_keys=True)
        return '"' + hashlib.sha1(key.encode()).hexdigest()[:16] + '"'


# ---------- Hugging Face からの取得 ----------
class TagUpdater:
    """設定の「タグ一覧を更新」。元データを取ってきて一覧を作り直す（1回に1つだけ）"""

    def __init__(self, vocab: TagVocab):
        self.vocab = vocab
        self._lock = threading.Lock()
        self.state = {"running": False, "step": "", "done": 0, "total": 0, "error": ""}

    def status(self) -> dict:
        return dict(self.state)

    def start(self, min_count: int) -> bool:
        with self._lock:
            if self.state["running"]:
                return False
            self.state = {"running": True, "step": tr("server.tags.preparing"), "done": 0, "total": 0, "error": ""}
        threading.Thread(target=self._run, args=(min_count,), daemon=True).start()
        return True

    def _run(self, min_count: int) -> None:
        import httpx
        tmp_dir = self.vocab.src_dir.with_name("tagsrc.tmp")
        try:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            tmp_dir.mkdir(parents=True)
            info = {"fetched_at": time.strftime("%Y-%m-%d")}
            with httpx.Client(follow_redirects=True, timeout=httpx.Timeout(30, read=120)) as cl:
                for key, (label, url, api, fname) in SOURCES.items():
                    try:  # データの更新日（表示用。取れなくても続ける）
                        info[f"{key}_modified"] = (cl.get(api).json().get("lastModified") or "")[:10]
                    except Exception:  # noqa: BLE001
                        pass
                    self.state.update(step=tr("server.tags.fetching", label=label), done=0, total=0)
                    with cl.stream("GET", url) as r:
                        r.raise_for_status()
                        self.state["total"] = int(r.headers.get("content-length") or 0)
                        with (tmp_dir / fname).open("wb") as f:
                            for chunk in r.iter_bytes(1 << 16):
                                f.write(chunk)
                                self.state["done"] += len(chunk)
            # 中身を確かめてから入れ替える
            self.state.update(step=tr("server.tags.buildingList"), done=0, total=0)
            if not read_parquet_tags(tmp_dir / SOURCES["tags"][3]):
                raise ValueError(tr("server.tags.tagSourceDataEmpty"))
            read_alias_csv(tmp_dir / SOURCES["alias"][3])
            (tmp_dir / "info.json").write_text(json.dumps(info, ensure_ascii=False), encoding="utf-8")
            old = self.vocab.src_dir.with_name("tagsrc.old")
            shutil.rmtree(old, ignore_errors=True)
            if self.vocab.src_dir.exists():
                self.vocab.src_dir.rename(old)
            tmp_dir.rename(self.vocab.src_dir)
            shutil.rmtree(old, ignore_errors=True)
            if not self.vocab.ensure(min_count, force=True):
                raise RuntimeError(self.vocab.error)
            self.state.update(running=False, step=tr("server.tags.done"), error="")
        except Exception as e:  # noqa: BLE001
            shutil.rmtree(tmp_dir, ignore_errors=True)
            msg = str(e) or type(e).__name__
            if "httpx" in type(e).__module__:
                msg = tr("server.tags.downloadFailed", msg=msg)
            self.state.update(running=False, step="", error=msg)


if __name__ == "__main__":
    if len(sys.argv) >= 4 and sys.argv[1] == "bundle":
        print(build_bundle(Path(sys.argv[2]), sys.argv[3]))
    else:
        print(__doc__)
