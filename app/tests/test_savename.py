import datetime

from gen import savename

NOW = datetime.datetime(2026, 12, 7, 9, 5, 3)
PARAMS = {
    "seed": 1234567890,
    "checkpoint": "Illustrious\\waiIllustriousSDXL_v160.safetensors",
    "positive": "<lora:foo:0.8>, (masterpiece:1.2), 1girl, $quality, __hair__, solo // memo",
    "width": 1024, "height": 1536, "steps": 28, "cfg": 5.0, "sampler_name": "euler",
}


def vals():
    return savename.values(PARAMS, profile="sdxl", backend="comfy", now=NOW)


def test_values():
    v = vals()
    assert v["seed"] == "1234567890"
    assert v["date"] == "2026-12-07"
    assert v["datetime"] == "20261207090503"
    assert v["model_name"] == "waiIllustriousSDXL_v160"
    assert v["cfg"] == "5"
    assert v["prompt_words"] == "masterpiece 1girl solo"  # 重みの数字・LoRA・辞書・ワイルドカード・コメントは除く


def test_cfg_keeps_fraction():
    assert savename.values({"cfg": 4.5}, now=NOW)["cfg"] == "4.5"


def test_default_preview():
    assert savename.preview(savename.DEFAULT_DIR, savename.DEFAULT_NAME, vals(), 12) == "2026-12-07/00012-1234567890.png"


def test_dir_parts_nested_and_cleaned():
    assert savename.dir_parts("[profile]/[model_name]", vals()) == ["sdxl", "waiIllustriousSDXL_v160"]
    assert savename.dir_parts("a/../b:c", vals()) == ["a", "b_c"]
    assert savename.dir_parts("", vals()) == []


def test_dir_parts_avoids_reserved_top():
    # ボツ箱・一時保存のフォルダ（_trash / _temp）と重ならない
    assert savename.dir_parts("_trash/x", vals())[0] != "_trash"
    assert savename.dir_parts("_temp", vals())[0] != "_temp"


def test_file_stem_replaces_slash_and_bad_chars():
    stem = savename.file_stem("[seed]/a?b", vals(), 3)
    assert "/" not in stem and "?" not in stem
    assert stem == "1234567890_a_b"


def test_file_stem_empty_falls_back_to_number():
    assert savename.file_stem("[width]", {}, 7) == "00007"


def test_reserved_names_are_suffixed():
    assert savename.file_stem("con", vals(), 0) == "con_"


def test_long_parts_are_cut():
    stem = savename.file_stem("x" * 200, vals(), 0)
    assert len(stem) == savename.PART_MAX


def test_next_number_reads_existing_files(tmp_path):
    for name in ("00000-111.png", "00004-222.png", "00002-333_1.png", "notes.txt", "12345678901.png"):
        (tmp_path / name).write_bytes(b"")
    assert savename.next_number(tmp_path, "[number]-[seed]", vals()) == 5


def test_next_number_does_not_mistake_seed_digits(tmp_path):
    # 番号が後ろにある書き方で、シードの中の5桁を番号と取り違えない
    for name in ("12345678-00003.png", "99999-123456.png", "1234599999.png"):
        (tmp_path / name).write_bytes(b"")
    assert savename.next_number(tmp_path, "[seed]-[number]", vals()) == 4


def test_next_number_without_number_token(tmp_path):
    (tmp_path / "00005.png").write_bytes(b"")
    assert savename.next_number(tmp_path, "[seed]", vals()) == 0


def test_target_creates_folder_and_avoids_overwrite(tmp_path):
    v = vals()
    first = savename.target(tmp_path, "[date]", "[seed]", v)
    assert first.parent.is_dir() and first.name == "1234567890.png"
    first.write_bytes(b"")
    second = savename.target(tmp_path, "[date]", "[seed]", v)
    assert second.name == "1234567890_1.png"


def test_target_default_pattern_counts_up(tmp_path):
    v = vals()
    first = savename.target(tmp_path, "", "", v)
    assert first.name == "00000-1234567890.png"
    first.write_bytes(b"")
    assert savename.target(tmp_path, "", "", v).name == "00001-1234567890.png"


def test_prompt_words_keeps_words_after_folder_wildcard():
    v = savename.values({"positive": "__chara/*__, 1girl, /* memo */ solo"}, now=NOW)
    assert v["prompt_words"] == "1girl solo"


def test_prompt_words_drops_dict_pick():
    assert savename._prompt_words("1girl, $ミク/*, smile") == "1girl smile"
    assert savename._prompt_words("1girl, $ミク/* /* メモ */ smile") == "1girl smile"
