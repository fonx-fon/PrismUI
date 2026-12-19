# LoRA シートの記号を @ から % に変えたときの、保存済みデータの書き換え（起動時に 1 回だけ）
import json

from prompt import promptexpand as pe
from prompt import sheetmigrate


def _setup(tmp_path):
    ud = tmp_path / "userdata"
    ud.mkdir()
    sheets = ud / "lora_sheets.json"
    sheets.write_text(json.dumps({"sheets": [{"name": "エマ", "lora": "", "chars": []},
                                             {"name": "alisa", "profile": "anima", "lora": "", "chars": []}]},
                                 ensure_ascii=False), encoding="utf-8")
    pe.use_sheet_file(sheets)
    return ud, sheets


def test_rewrites_json_and_wildcards_once(tmp_path):
    ud, sheets = _setup(tmp_path)
    dic = ud / "prompt_dict.json"
    dic.write_text(json.dumps([{"name": "a", "content": "@エマ/制服, @artist, 1girl"}], ensure_ascii=False), encoding="utf-8")
    ui = ud / "ui_state.json"
    ui.write_text(json.dumps({"version": 1, "state": {"form": {"pos": "@alisa:0.8/*, smile", "neg": "bad"}, "theme": "dark"}}),
                  encoding="utf-8")
    plain = ud / "presets.json"
    plain.write_text(json.dumps({"p": {"name": "@エマ 制服", "thumb": "@エマ.png", "positive": "@artist, 1girl"}},
                                ensure_ascii=False), encoding="utf-8")
    wc = tmp_path / "wildcards"
    (wc / "sub").mkdir(parents=True)
    (wc / "chara.txt").write_bytes("@エマ\r\n@artist\r\n@alisa/水着\r\n".encode("utf-8"))
    (wc / "sub" / "x.yaml").write_text("k:\n  - '@エマ'\n", encoding="utf-8")
    (wc / "none.txt").write_text("1girl\n", encoding="utf-8")

    res = sheetmigrate.run(ud, [dic, plain, ui, sheets], wc)
    assert res["count"] == 5
    assert sorted(res["files"]) == ["prompt_dict.json", "ui_state.json", "wildcards/chara.txt", "wildcards/sub/x.yaml"]
    assert json.loads(dic.read_text(encoding="utf-8"))[0]["content"] == "%エマ/制服, @artist, 1girl"
    assert json.loads(ui.read_text(encoding="utf-8"))["state"]["form"]["pos"] == "%alisa:0.8/*, smile"
    # プロンプトの欄にシート名の @ がないファイルは書き換えない（名前・サムネイルの欄は対象外）
    assert json.loads(plain.read_text(encoding="utf-8"))["p"] == {"name": "@エマ 制服", "thumb": "@エマ.png", "positive": "@artist, 1girl"}
    # 改行（CRLF）はそのまま
    assert (wc / "chara.txt").read_bytes() == "%エマ\r\n@artist\r\n%alisa/水着\r\n".encode("utf-8")
    assert (wc / "sub" / "x.yaml").read_text(encoding="utf-8") == "k:\n  - '%エマ'\n"
    # 書き換える前のファイルを残す
    bk = next((ud / "backup").iterdir())
    assert "@エマ/制服" in (bk / "prompt_dict.json").read_text(encoding="utf-8")
    assert (bk / "wildcards" / "chara.txt").read_bytes().startswith("@エマ".encode("utf-8"))
    assert not (bk / "presets.json").exists()

    # 知らせは 1 回だけ
    n = sheetmigrate.take_notice(ud)
    assert n["count"] == 5 and n["files"] == 4
    assert sheetmigrate.take_notice(ud) is None

    # 2 回目は何もしない
    dic.write_text(json.dumps([{"name": "a", "content": "@エマ"}], ensure_ascii=False), encoding="utf-8")
    assert sheetmigrate.run(ud, [dic], wc) is None
    assert "@エマ" in dic.read_text(encoding="utf-8")


def test_nothing_to_rewrite_marks_done_without_notice(tmp_path):
    ud, sheets = _setup(tmp_path)
    dic = ud / "prompt_dict.json"
    dic.write_text("[]", encoding="utf-8")
    res = sheetmigrate.run(ud, [dic, ud / "missing.json"], None)
    assert res["count"] == 0 and res["files"] == []
    assert not (ud / "backup").exists()
    assert sheetmigrate.take_notice(ud) is None
    assert sheetmigrate.run(ud, [dic], None) is None


def test_counts_tokens_cp932_and_failures(tmp_path, monkeypatch):
    ud, sheets = _setup(tmp_path)
    dic = ud / "prompt_dict.json"
    dic.write_text(json.dumps([{"name": "a", "content": "@エマ, @alisa/x"}], ensure_ascii=False), encoding="utf-8")
    wc = tmp_path / "wildcards"
    wc.mkdir()
    (wc / "sjis.txt").write_bytes("@エマ, 黒髪\r\n".encode("cp932"))
    (wc / "locked.txt").write_text("@alisa\n", encoding="utf-8")
    real = sheetmigrate._atomic_write_bytes

    def fake(path, data):
        if path.name == "locked.txt":
            raise PermissionError("locked")
        real(path, data)
    monkeypatch.setattr(sheetmigrate, "_atomic_write_bytes", fake)
    res = sheetmigrate.run(ud, [dic], wc)
    # 数は書き換えた @シート名 の数（1 つの欄に 2 つあれば 2）
    assert res["count"] == 3
    assert res["files"] == ["prompt_dict.json", "wildcards/sjis.txt"]
    assert res["failed"] == ["wildcards/locked.txt"]
    # cp932 のファイルは cp932 のまま書き戻す
    assert (wc / "sjis.txt").read_bytes() == "%エマ, 黒髪\r\n".encode("cp932")
    assert (wc / "locked.txt").read_text(encoding="utf-8") == "@alisa\n"
    assert not list(wc.glob("*.tmp"))
    # 書き込めなかったファイルがあっても印は残る（起動のたびに繰り返さない）
    assert sheetmigrate.run(ud, [dic], wc) is None


def test_atomic_write_bytes_removes_tmp_on_failure(tmp_path, monkeypatch):
    p = tmp_path / "a.txt"
    p.write_text("x", encoding="utf-8")

    def boom(src, dst):
        raise PermissionError("locked")
    monkeypatch.setattr(sheetmigrate.os, "replace", boom)
    try:
        sheetmigrate._atomic_write_bytes(p, b"y")
    except PermissionError:
        pass
    assert not (tmp_path / "a.txt.tmp").exists() and p.read_text(encoding="utf-8") == "x"
