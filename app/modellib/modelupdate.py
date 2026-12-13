"""Civitai モデルの更新チェック・バージョン比較・置き換え後処理（メモ引き継ぎ・参照書き換え・旧版削除）

- モデル詳細モーダル・モデル管理タブの右ペインからオンデマンドで 1 件ずつ確認する
- 同じモデルを何度も開いたときの Civitai 負荷を避けるため、model_id 単位で TTL キャッシュを持つ
  （明示的な「再確認」ボタンのときは force=True で取り直す）
- ベースモデル違い（Illustrious / Pony / Flux 等）が同一ページに混在するため、
  同じベース系統の新しい版を優先して更新候補とする
"""
from __future__ import annotations

import json
import re
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any

from core.i18n import tr
from core.settings import USERDATA_DIR, load_presets, pstore, save_presets
from core.util import atomic_write_json
from modellib import civdl, modelinfo, modelmgr

CACHE_TTL_SEC = 1800.0  # 30 分キャッシュ
PARAM_PRESETS_PATH = USERDATA_DIR / "param_presets.json"

# LoRA タグの書き換え用（<lora:name:weight:clip> の name 部分だけを安全に差し替える）
_LORA_REPLACE_RE = re.compile(r"(<lora:)([^:>]+)((?::\s*[-\d.]+)?(?::\s*[-\d.]+)?\s*>)", re.I)

# Civitai の type → PrismUI の kind（routes/downloads.py と同じ対応）
_CIV_KIND = {"checkpoint": "ckpt", "lora": "lora", "locon": "lora", "dora": "lora", "lycoris": "lora", "vae": "vae"}
_FILE_KIND = {"vae": "vae", "textencoder": "te"}


class ModelCache:
    """model_id ごとの Civitai /models/{id} レスポンス TTL キャッシュ"""

    def __init__(self, ttl: float = CACHE_TTL_SEC):
        self.ttl = ttl
        self._lock = threading.Lock()
        self._store: dict[int, tuple[float, dict[str, Any]]] = {}

    def get(self, model_id: int) -> tuple[float, dict[str, Any]] | None:
        with self._lock:
            hit = self._store.get(model_id)
            if not hit:
                return None
            fetched_at, data = hit
            if time.time() - fetched_at > self.ttl:
                self._store.pop(model_id, None)
                return None
            return fetched_at, data

    def set(self, model_id: int, data: dict[str, Any]) -> float:
        now = time.time()
        with self._lock:
            # 肥大化防止（最大 300 件）
            if len(self._store) >= 300 and model_id not in self._store:
                oldest = min(self._store.items(), key=lambda kv: kv[1][0])[0]
                self._store.pop(oldest, None)
            self._store[model_id] = (now, data)
        return now

    def invalidate(self, model_id: int | None = None) -> None:
        with self._lock:
            if model_id is None:
                self._store.clear()
            else:
                self._store.pop(model_id, None)


model_cache = ModelCache()


def _parse_iso_ts(raw: str | None) -> float | None:
    s = (raw or "").strip()
    if not s:
        return None
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        return datetime.fromisoformat(s).timestamp()
    except ValueError:
        return None


def _civ_thumb(url: str, w: int = 450) -> str:
    return re.sub(r"/(original=true|width=\d+)/", f"/width={w}/", url or "")


def file_kind_of(f: dict[str, Any], model_type: str | None) -> str | None:
    m_kind = _CIV_KIND.get(re.sub(r"[^a-z]", "", (model_type or "").lower()))
    return _FILE_KIND.get(re.sub(r"[^a-z]", "", (f.get("type") or "").lower())) or m_kind


def diff_trained_words(old_words: list[str], new_words: list[str]) -> dict[str, list[str]]:
    """旧版と新版のトリガーワード差分（大文字小文字無視で比較し、元の表記を残す）"""
    old_norm = [w.strip() for w in (old_words or []) if str(w).strip()]
    new_norm = [w.strip() for w in (new_words or []) if str(w).strip()]
    old_keys = {w.lower() for w in old_norm}
    new_keys = {w.lower() for w in new_norm}
    added = [w for w in new_norm if w.lower() not in old_keys]
    removed = [w for w in old_norm if w.lower() not in new_keys]
    return {"added": added, "removed": removed}


def _extract_version_files(v: dict[str, Any], model_type: str | None, expected_kind: str | None) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for f in v.get("files") or []:
        if not isinstance(f, dict) or not f.get("id"):
            continue
        fk = file_kind_of(f, model_type)
        # 置き換え対象と同種のファイル（または種別判定不能なモデル本体）を残す
        if expected_kind and fk and fk != expected_kind:
            continue
        meta = f.get("metadata") or {}
        hashes = f.get("hashes") or {}
        out.append({
            "id": int(f["id"]),
            "name": str(f.get("name") or ""),
            "size_kb": float(f.get("sizeKB") or 0),
            "type": str(f.get("type") or ""),
            "kind": fk or expected_kind,
            "format": meta.get("format"),
            "fp": meta.get("fp"),
            "size": meta.get("size"),
            "primary": bool(f.get("primary")),
            "sha256": str(hashes.get("SHA256") or "").lower(),
            "scan_ok": f.get("pickleScanResult") in (None, "Success") and f.get("virusScanResult") in (None, "Success"),
        })
    # primary を先頭に
    out.sort(key=lambda x: (not x["primary"], x["id"]))
    return out


def analyze_versions(
    model_data: dict[str, Any],
    *,
    current_version_id: int | None,
    current_base_model: str = "",
    current_sha256: str = "",
    current_trained_words: list[str] | None = None,
    expected_kind: str | None = None,
    installed_versions: dict[int, list[str]] | None = None,
    host_hint: str | None = None,
) -> dict[str, Any]:
    """Civitai の /models/{id} レスポンスと手元のモデル情報を突き合わせて更新状態を判定する"""
    installed = installed_versions or {}
    cur_sha = (current_sha256 or "").strip().lower()
    cur_words = modelinfo._words(current_trained_words or [])
    raw_versions = [v for v in (model_data.get("modelVersions") or []) if isinstance(v, dict) and v.get("id") is not None]
    model_type = str(model_data.get("type") or "")

    # 現在版がリストにあるか探す
    cur_idx: int | None = None
    cur_raw: dict[str, Any] | None = None
    if current_version_id is not None:
        for i, v in enumerate(raw_versions):
            if int(v["id"]) == int(current_version_id):
                cur_idx = i
                cur_raw = v
                break

    # ベースモデル系統は、手元の値（なければ Civitai 側の現在版の値）を正規化して使う
    cur_base_raw = (current_base_model or "").strip() or str((cur_raw or {}).get("baseModel") or "").strip()
    cur_base_norm = modelmgr.normalize_base_model(cur_base_raw)
    cur_ts = _parse_iso_ts((cur_raw or {}).get("publishedAt") or (cur_raw or {}).get("createdAt")) if cur_raw else None

    versions: list[dict[str, Any]] = []
    file_replaced = False

    for i, v in enumerate(raw_versions):
        vid = int(v["id"])
        v_base_raw = str(v.get("baseModel") or "").strip()
        v_base_norm = modelmgr.normalize_base_model(v_base_raw)
        pub = str(v.get("publishedAt") or v.get("createdAt") or "")
        v_ts = _parse_iso_ts(pub)
        is_current = current_version_id is not None and vid == int(current_version_id)
        early_access = str(v.get("availability") or "") == "EarlyAccess"
        files = _extract_version_files(v, model_type, expected_kind)
        if not files and expected_kind:
            # フィルタで空になったら全ファイルから拾う（モデル種別が特殊なケースの保険）
            files = _extract_version_files(v, model_type, None)

        # 現在版より新しいかの判定
        if is_current:
            is_newer = False
        elif cur_raw is None:
            # 現在版が Civitai 側から消えている → 他に公開中の版があれば新しい候補とみなす
            is_newer = True
        elif v_ts is not None and cur_ts is not None:
            if v_ts != cur_ts:
                is_newer = v_ts > cur_ts
            else:
                is_newer = (cur_idx is not None and i < cur_idx) or (vid > int(current_version_id))
        else:
            is_newer = (cur_idx is not None and i < cur_idx) or (
                current_version_id is not None and vid > int(current_version_id)
            )

        # 同一バージョン内のファイル差し替え判定（SHA256 が両方 64 文字あり一致するファイルが無い）
        if is_current and len(cur_sha) == 64 and files:
            known_shas = {f["sha256"] for f in files if len(f.get("sha256") or "") == 64}
            if known_shas and cur_sha not in known_shas:
                file_replaced = True

        same_base = bool(not cur_base_norm or not v_base_norm or v_base_norm == cur_base_norm)
        words = modelinfo._words(v.get("trainedWords") or [])
        inst_paths = list(installed.get(vid) or [])
        img = next(
            (im for im in (v.get("images") or []) if isinstance(im, dict) and (im.get("type") or "image") == "image" and im.get("url")),
            None,
        )
        versions.append({
            "id": vid,
            "name": str(v.get("name") or f"v{vid}"),
            "base_model": v_base_raw,
            "base_norm": v_base_norm,
            "same_base": same_base,
            "published": pub,
            "is_current": is_current,
            "is_newer": is_newer,
            "early_access": early_access,
            "installed": bool(inst_paths),
            "installed_paths": inst_paths,
            "trained_words": words,
            "word_diff": diff_trained_words(cur_words, words) if not is_current else {"added": [], "removed": []},
            "description": modelinfo.html_to_text(v.get("description") or ""),
            "preview": _civ_thumb(img["url"], 450) if img else None,
            "files": files,
            "has_files": bool(files),
        })

    newer_same_base = [v for v in versions if v["is_newer"] and v["same_base"] and v["has_files"]]
    newer_other_base = [v for v in versions if v["is_newer"] and not v["same_base"] and v["has_files"]]

    dl_ready_same = [v for v in newer_same_base if not v["early_access"]]
    uninstalled_ready_same = [v for v in dl_ready_same if not v["installed"]]
    uninstalled_ea_same = [v for v in newer_same_base if v["early_access"] and not v["installed"]]

    recommended_id: int | None = None
    if uninstalled_ready_same:
        status = "update_available"
        recommended_id = uninstalled_ready_same[0]["id"]
    elif dl_ready_same and all(v["installed"] for v in dl_ready_same):
        # ダウンロード可能な同ベース新版はすべて別ファイルとして導入済み
        if uninstalled_ea_same:
            status = "early_access"
            recommended_id = uninstalled_ea_same[0]["id"]
        else:
            status = "installed_newer"
            recommended_id = dl_ready_same[0]["id"]
    elif uninstalled_ea_same:
        status = "early_access"
        recommended_id = uninstalled_ea_same[0]["id"]
    elif file_replaced and current_version_id is not None:
        status = "file_replaced"
        recommended_id = int(current_version_id)
    elif newer_other_base:
        status = "other_base_available"
        cand = next((v for v in newer_other_base if not v["early_access"] and not v["installed"]), newer_other_base[0])
        recommended_id = cand["id"]
    else:
        status = "up_to_date"
        if versions:
            recommended_id = versions[0]["id"]

    nsfw = bool(model_data.get("nsfw"))
    return {
        "status": status,
        "model_id": model_data.get("id"),
        "model_name": str(model_data.get("name") or ""),
        "type": model_type,
        "nsfw": nsfw,
        "host": civdl.resolve_host(host_hint, nsfw),
        "current": {
            "version_id": current_version_id,
            "version_name": str((cur_raw or {}).get("name") or ""),
            "base_model": cur_base_raw,
            "base_norm": cur_base_norm,
            "sha256": cur_sha,
            "trained_words": cur_words,
        },
        "recommended_version_id": recommended_id,
        "file_replaced": file_replaced,
        "newer_same_base": newer_same_base,
        "newer_other_base": newer_other_base,
        "versions": versions,
    }


# ---------- パラメータプリセット参照（チェックポイント用） ----------
def _load_param_presets() -> list[dict[str, Any]]:
    try:
        return json.loads(PARAM_PRESETS_PATH.read_text(encoding="utf-8")).get("presets", [])
    except Exception:
        return []


def _save_param_presets(items: list[dict[str, Any]]) -> None:
    items = sorted(items, key=lambda x: (x.get("profile", ""), str(x.get("name") or "").lower()))
    atomic_write_json(PARAM_PRESETS_PATH, {"presets": items})


def find_ckpt_param_preset_refs(rel: str, version_id: int | None = None) -> list[str]:
    """指定チェックポイントを参照しているパラメータプリセット名一覧を返す"""
    rel_norm = rel.replace("\\", "/").lower()
    stem_norm = modelmgr._model_stem_norm(rel)
    found: list[str] = []
    for p in _load_param_presets():
        name = str(p.get("name") or "").strip()
        if not name:
            continue
        matched = False
        ckpt_v = str((p.get("values") or {}).get("ckpt") or "").replace("\\", "/").lower()
        if ckpt_v and (ckpt_v == rel_norm or modelmgr._model_stem_norm(ckpt_v) == stem_norm):
            matched = True
        if not matched:
            for m in p.get("models") or []:
                mname = str((m or {}).get("name") or "").replace("\\", "/").lower()
                mvid = (m or {}).get("version_id")
                if (mname and (mname == rel_norm or modelmgr._model_stem_norm(mname) == stem_norm)) or (
                    version_id is not None and mvid is not None and int(mvid) == int(version_id)
                ):
                    matched = True
                    break
        if matched and name not in found:
            found.append(name)
    return found


def rewrite_ckpt_param_presets(
    old_rel: str,
    new_rel: str,
    *,
    old_version_id: int | None = None,
    new_version_id: int | None = None,
) -> list[str]:
    """パラメータプリセット内のチェックポイント参照を新ファイル・新 version_id に更新する"""
    old_norm = old_rel.replace("\\", "/").lower()
    old_stem = modelmgr._model_stem_norm(old_rel)
    new_rel_posix = new_rel.replace("\\", "/")
    items = _load_param_presets()
    touched: list[str] = []

    for p in items:
        changed = False
        vals = p.get("values")
        if isinstance(vals, dict):
            ckpt_v = str(vals.get("ckpt") or "")
            if ckpt_v:
                ckpt_low = ckpt_v.replace("\\", "/").lower()
                if ckpt_low == old_norm or modelmgr._model_stem_norm(ckpt_low) == old_stem:
                    if vals["ckpt"] != new_rel_posix:
                        vals["ckpt"] = new_rel_posix
                        changed = True
        models = p.get("models")
        if isinstance(models, list):
            for m in models:
                if not isinstance(m, dict):
                    continue
                mname = str(m.get("name") or "")
                mlow = mname.replace("\\", "/").lower()
                mvid = m.get("version_id")
                hit = (mlow and (mlow == old_norm or modelmgr._model_stem_norm(mlow) == old_stem)) or (
                    old_version_id is not None and mvid is not None and int(mvid) == int(old_version_id)
                )
                if hit:
                    if m.get("name") != new_rel_posix:
                        m["name"] = new_rel_posix
                        changed = True
                    if new_version_id is not None and m.get("version_id") != new_version_id:
                        m["version_id"] = int(new_version_id)
                        changed = True
        if changed:
            nm = str(p.get("name") or "").strip()
            if nm and nm not in touched:
                touched.append(nm)

    if touched:
        _save_param_presets(items)
    return touched


# ---------- LoRA 参照（辞書・プロンプトプリセット）の書き換え ----------
def _replace_lora_in_text(text: str, old_stem_low: str, new_stem: str) -> tuple[str, bool]:
    """文字列内の <lora:旧名:...> を <lora:新名:...> に置換する（重み・ディレクトリ接頭辞を維持）"""
    changed = False

    def _sub(m: re.Match[str]) -> str:
        nonlocal changed
        raw_name = m.group(2)
        if modelmgr._model_stem_norm(raw_name) != old_stem_low:
            return m.group(0)
        # フォルダ接頭辞付きで書かれていた場合は接頭辞を維持する
        sep = "\\" if "\\" in raw_name and "/" not in raw_name else "/"
        norm = raw_name.replace("\\", "/")
        if "/" in norm:
            prefix = norm.rsplit("/", 1)[0]
            replaced_name = f"{prefix.replace('/', sep)}{sep}{new_stem}"
        else:
            replaced_name = new_stem
        if replaced_name != raw_name:
            changed = True
        return f"{m.group(1)}{replaced_name}{m.group(3)}"

    out = _LORA_REPLACE_RE.sub(_sub, text or "")
    return out, changed


def rewrite_lora_refs(old_rel: str, new_rel: str) -> dict[str, list[str]]:
    """辞書（prompt_dict.json）とプリセット（presets.json）の <lora:旧stem:...> を新 stem に一括更新する"""
    old_stem_low = modelmgr._model_stem_norm(old_rel)
    new_stem = Path(new_rel.replace("\\", "/")).stem
    result: dict[str, list[str]] = {"dict": [], "presets": []}
    if not old_stem_low or not new_stem or old_stem_low == new_stem.lower():
        return result

    # 1. 辞書
    st = pstore()
    dict_entries = st.load_dict()
    dict_dirty = False
    for e in dict_entries:
        new_content, hit = _replace_lora_in_text(str(e.get("content") or ""), old_stem_low, new_stem)
        if hit:
            e["content"] = new_content
            dict_dirty = True
            dname = str(e.get("name") or "").strip()
            if dname:
                result["dict"].append(f"${dname}")
    if dict_dirty:
        st.save_dict(dict_entries)

    # 2. プロンプトプリセット
    presets = load_presets()
    preset_dirty = False
    for pr in presets:
        pos_new, hit_p = _replace_lora_in_text(str(pr.get("positive") or ""), old_stem_low, new_stem)
        neg_new, hit_n = _replace_lora_in_text(str(pr.get("negative") or ""), old_stem_low, new_stem)
        if hit_p or hit_n:
            pr["positive"] = pos_new
            pr["negative"] = neg_new
            preset_dirty = True
            pname = str(pr.get("name") or "").strip()
            if pname:
                result["presets"].append(pname)
    if preset_dirty:
        save_presets(presets)

    return result


# ---------- ダウンロード完了時の置き換え後処理 ----------
def finalize_replacement(
    *,
    registry: modelmgr.ModelRegistry,
    replace_meta: dict[str, Any],
    new_root: Path,
    new_rel: str,
    new_entry_id: str | None,
    new_version_id: int | None,
) -> dict[str, Any]:
    """ダウンロード完了後に安全に実行する置き換え処理:
    1. 台帳のメモ・手動ベースモデルの引き継ぎ
    2. 辞書・プリセット / パラメータプリセットの参照書き換え（任意）
    3. 旧ファイル一式の削除（任意・新旧が別パスの場合のみ）
    """
    kind = str(replace_meta.get("kind") or "")
    old_root = Path(replace_meta.get("old_root") or "")
    old_rel = str(replace_meta.get("old_rel") or "")
    old_entry_id = str(replace_meta.get("entry_id") or "") or None
    delete_old = bool(replace_meta.get("delete_old", True))
    update_refs = bool(replace_meta.get("update_refs", True))
    carry_meta = bool(replace_meta.get("carry_meta", True))
    old_version_id = replace_meta.get("old_version_id")

    warnings: list[str] = []
    meta_carried = False
    old_deleted = False
    freed_bytes = 0
    refs_updated: dict[str, list[str]] = {"dict": [], "presets": [], "param_presets": []}

    old_path = (old_root / old_rel).resolve() if old_root and old_rel else None
    new_path = (new_root / new_rel).resolve()
    same_path = bool(old_path and old_path == new_path)

    # 1. 台帳のユーザー情報（メモ・手動ベースモデル）引き継ぎ
    if carry_meta and new_entry_id:
        old_memo = str(replace_meta.get("old_memo") or "").strip()
        old_base_src = str(replace_meta.get("old_base_source") or "")
        old_base = str(replace_meta.get("old_base_model") or "").strip()
        patch_base = old_base if (old_base_src == "manual" and old_base) else None
        patch_memo = old_memo if old_memo else None
        if patch_base is not None or patch_memo is not None:
            try:
                registry.update_entry(new_entry_id, base_model=patch_base, memo=patch_memo)
                meta_carried = True
            except modelmgr.ModelManagerError:
                pass

    # 2. 参照書き換え
    if update_refs and old_rel:
        if kind == "lora" and not same_path:
            try:
                r = rewrite_lora_refs(old_rel, new_rel)
                refs_updated["dict"] = r["dict"]
                refs_updated["presets"] = r["presets"]
            except Exception as e:
                warnings.append(tr("server.modelUpdate.refUpdateFailed", e=e))
        elif kind == "ckpt":
            try:
                refs_updated["param_presets"] = rewrite_ckpt_param_presets(
                    old_rel,
                    new_rel,
                    old_version_id=old_version_id,
                    new_version_id=new_version_id,
                )
            except Exception as e:
                warnings.append(tr("server.modelUpdate.refUpdateFailed", e=e))

    # 3. 旧ファイル削除（新旧が別パスのときのみ。失敗しても新版はそのまま生かす）
    if delete_old and not same_path and old_root and old_rel:
        try:
            del_res = modelmgr.delete_fileset(old_root, old_rel, kind, include_sidecars=True)
            old_deleted = True
            freed_bytes = int(del_res.get("freed_bytes") or 0)
            if del_res.get("warnings"):
                warnings.extend(del_res["warnings"])
            # 旧エントリを台帳から除去
            rm_id = old_entry_id or modelmgr.entry_id_of(kind, old_root, old_rel)
            if rm_id and rm_id != new_entry_id:
                registry.remove([rm_id])
        except modelmgr.ModelManagerError as e:
            warnings.append(tr("server.modelUpdate.oldDeleteFailed", e=e))
        except Exception as e:
            warnings.append(tr("server.modelUpdate.oldDeleteFailed", e=e))

    return {
        "old_rel": old_rel,
        "new_rel": new_rel,
        "old_entry_id": old_entry_id,
        "new_entry_id": new_entry_id,
        "same_path": same_path,
        "old_deleted": old_deleted,
        "freed_bytes": freed_bytes,
        "meta_carried": meta_carried,
        "refs_updated": refs_updated,
        "warnings": warnings,
    }
