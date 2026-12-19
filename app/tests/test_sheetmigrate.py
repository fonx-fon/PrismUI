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
    plain.write_text(json.dumps({"p": {"pos": "@artist, 1girl"}}), encoding="utf-8")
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
    # @ が絵師名だけのファイルは書き換えない
    assert json.loads(plain.read_text(encoding="utf-8")) == {"p": {"pos": "@artist, 1girl"}}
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
