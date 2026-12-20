import pytest

from modellib import lorasheet as ls


@pytest.mark.parametrize("piece, want", [
    ("(red eyes:1.2)", "red eyes"),
    ("((smile))", "smile"),
    ("[blush]", "blush"),
    ("(hatsune miku \\(vocaloid\\):1.1)", "hatsune miku \\(vocaloid\\)"),
    ("hatsune miku \\(vocaloid\\)", "hatsune miku \\(vocaloid\\)"),
])
def test_unweight(piece, want):
    assert ls._unweight(piece) == want


def test_split_tags_drops_lora_quality_and_break():
    p = "masterpiece, best quality, score_9_up, <lora:miku:0.8>, 1girl, (long hair:1.2) BREAK blue_eyes\n// memo"
    assert ls.split_tags(p) == ["1girl", "long hair", "blue_eyes"]


def test_tag_key_unifies_spelling():
    assert ls.tag_key("Blue_Eyes") == ls.tag_key("blue eyes")
    assert ls.tag_key("miku \\(vocaloid\\)") == ls.tag_key("miku (vocaloid)")


def test_trigger_words_splits_chunks():
    assert ls.trigger_words(["chara_a, long hair", "Chara_A", "(b_casual:1.1)"]) == ["chara_a", "long hair", "b_casual"]


def test_safe_name():
    assert ls.safe_name("School Uniform (Summer)") == "School_Uniform__Summer"
    assert ls.safe_name("初音ミク") == "初音ミク"


def _p(*tags):
    return ", ".join(tags)


def test_one_trigger_two_outfits_goes_to_pending():
    # トリガーが 1 つだけで衣装が 2 つ: 束は 1 つ、衣装のタグは両方保留
    prompts = [_p("miku", "1girl", "aqua hair", "twintails", "school uniform", x) for x in ("grin", "sitting")] + \
              [_p("miku", "1girl", "aqua hair", "twintails", "white dress", x) for x in ("standing", "night")]
    d = ls.make_draft(prompts, ["miku"], lora_stem="miku_v1", strength=0.8)
    assert d["lora"]["content"] == "<lora:miku_v1:0.8>"
    ch = d["chars"][0]
    assert ch["content"] == "miku, aqua hair, twintails"
    assert len(ch["outfits"]) == 1 and ch["outfits"][0]["content"] == ""
    assert set(d["pending"]) == {"school uniform", "white dress"}
    assert "1girl" in d["dropped"] and "grin" in d["dropped"]


def test_outfit_triggers_make_bundles():
    prompts = [_p("miku", "a_uniform", "aqua hair", "school uniform", "red ribbon", x) for x in ("grin", "sitting", "night")] + \
              [_p("miku", "b_dress", "aqua hair", "white dress", x) for x in ("grin", "beach", "standing")]
    d = ls.make_draft(prompts, ["miku", "a_uniform", "b_dress"], lora_stem="m")
    ch = d["chars"][0]
    assert ch["content"] == "miku, aqua hair"
    got = {o["name"]: o["content"] for o in ch["outfits"]}
    assert got == {"a_uniform": "a_uniform, school uniform, red ribbon", "b_dress": "b_dress, white dress"}
    assert "grin" in d["pending"]  # 両方の束に半分ずつ出る → 決めきれない
    assert d["stats"] == {"samples": 6, "bundles": 2}


def test_spelling_is_unified_and_most_common_form_kept():
    prompts = ["miku, blue_eyes, x1", "miku, blue eyes, x2", "miku, (blue eyes:1.2), x3"]
    d = ls.make_draft(prompts, ["miku"], lora_stem="m")
    assert d["chars"][0]["content"] == "miku, blue eyes"


def test_few_samples_all_pending():
    d = ls.make_draft(["miku, aqua hair", "miku, aqua hair, grin"], ["miku"], lora_stem="m")
    assert d["chars"][0]["content"] == "miku"
    assert set(d["pending"]) == {"aqua hair", "grin"}


def test_duplicate_prompts_count_once():
    d = ls.make_draft(["miku, a"] * 5 + ["miku, b", "miku, c"], ["miku"], lora_stem="m")
    assert d["stats"]["samples"] == 3


def test_no_samples_keeps_triggers():
    d = ls.make_draft([], ["miku", "a_uniform"], lora_stem="m")
    assert d["chars"][0]["content"] == "miku, a_uniform"
    assert d["stats"]["samples"] == 0


def test_lora_strength_order():
    ims = [{"meta": {"prompt": "<lora:Miku_v1:0.6>, a", "civitaiResources": [{"modelVersionId": 42, "weight": 0.7}]}},
           {"meta": {"prompt": "<lora:other:1.5>, <lora:miku_v1:0.6>"}}]
    assert ls.lora_strength(ims, 42, ["miku_v1"]) == 0.7          # 版の ID が付いた使用記録が先
    assert ls.lora_strength(ims, 99, ["miku_v1"]) == 0.6          # 名前が合う <lora:…>（ほかの LoRA は数えない）
    assert ls.lora_strength(ims, 99, ["nothing"]) == 1.0          # どれもなければ 1


def test_chunked_trained_words_become_outfits():
    # Civitai でよくある形: 衣装ごとに「トリガー, 特徴, 衣装のタグ」の塊
    tw = ["kqdf, purple eyes, twintails, purple dress, detached sleeves",
          "kqos, purple eyes, twintails, black dress, bowtie",
          "kqrd, purple eyes, twintails"]
    prompts = ["masterpiece, 1girl, kqdf, purple eyes, twintails, purple dress, detached sleeves, grin, garden",
               "1girl, kqdf, purple eyes, twintails, purple dress, detached sleeves, sitting",
               "1girl, kqos, purple eyes, twintails, black dress, bowtie, night",
               "1girl, kqrd, purple eyes, twintails, rabbit pose, cleavage"]
    d = ls.make_draft(prompts, tw, lora_stem="keqing")
    ch = d["chars"][0]
    assert ch["content"] == "purple eyes, twintails"
    got = {o["name"]: (o["content"], o["samples"]) for o in ch["outfits"]}
    assert got == {"kqdf": ("kqdf, purple dress, detached sleeves", 2), "kqos": ("kqos, black dress, bowtie", 1),
                   "kqrd": ("kqrd", 1)}
    assert "1girl" in d["dropped"] and "grin" in d["dropped"]   # 1 回しか出ないポーズなどは残さない


def test_single_chunk_goes_to_character():
    tw = ["iina-default, yellow eyes, black hair, school uniform"]
    d = ls.make_draft([], tw, lora_stem="iina")
    assert d["chars"][0]["content"] == "iina-default, yellow eyes, black hair, school uniform"
    assert len(d["chars"][0]["outfits"]) == 1


def test_single_word_chunks_mixed_with_chunks_are_triggers():
    tw = ["Mizuki", "long hair, blue hair, hair bun", "kimono, maid headdress, obi"]
    d = ls.make_draft([], tw, lora_stem="m")
    assert d["chars"][0]["content"].startswith("Mizuki")


_TW = ["kqdf, purple eyes, twintails, purple dress, detached sleeves", "kqos, purple eyes, twintails, black dress, bowtie"]
_PR = ["1girl, kqdf, purple eyes, twintails, purple dress, detached sleeves, grin, garden",
       "1girl, kqdf, purple eyes, twintails, purple dress, detached sleeves, night",
       "1girl, kqos, purple eyes, twintails, black dress, bowtie, beach"]


def test_materials_text():
    m = ls.build_materials(_PR + [_PR[0]], _TW, "Keqing LoRA. weight 0.8")
    assert "TRIGGER WORDS:\n- kqdf, purple eyes" in m and "DESCRIPTION:\nKeqing LoRA. weight 0.8" in m
    assert m.count("1girl, kqdf") == 2      # 同じプロンプトは 1 つに数える
    assert "SAMPLE PROMPTS:\n1: " in m


def test_from_llm_keeps_only_material_tags():
    answer = {"characters": [{"name": "Keqing (Genshin)", "triggers": [], "features": ["Purple_Eyes", "twintails", "cute girl"],
                              "outfits": [{"name": "Default", "triggers": ["kqdf"], "tags": ["purple dress", "(detached sleeves:1.2)"]},
                                          {"name": "Opulent", "triggers": ["kqos"], "tags": ["black dress", "bowtie", "elegant gown"]}]}],
              "common_triggers": [], "strength": 0.8}
    d = ls.from_llm(answer, _PR, _TW, "Recommended weight 0.8. She wears an elegant gown.", lora_stem="kq", strength=1)
    assert d["lora"]["content"] == "<lora:kq:0.8>"
    ch = d["chars"][0]
    assert ch["name"] == "Keqing__Genshin" and ch["content"] == "purple eyes, twintails"
    # elegant gown は説明文にだけ書いてある（作者が書いた語なので入れる）
    assert [(o["name"], o["content"]) for o in ch["outfits"]] == [
        ("Default", "kqdf, purple dress, detached sleeves"), ("Opulent", "kqos, black dress, bowtie, elegant gown")]
    assert d["stats"]["llm_dropped"] == 1          # cute girl はどこにもない
    assert "garden" in d["pending"] + d["dropped"] and "1girl" in d["dropped"]


def test_from_llm_strength_only_when_stated():
    answer = {"characters": [{"name": "a", "features": ["purple eyes"], "outfits": []}], "strength": 0.7}
    d = ls.from_llm(answer, _PR, _TW, "no numbers here", lora_stem="kq", strength=0.9)
    assert d["lora"]["content"] == "<lora:kq:0.9>"


def test_from_llm_unplaced_trigger_words_go_pending():
    d = ls.from_llm({"characters": [{"name": "a", "features": ["purple eyes"]}]}, _PR, _TW, "", lora_stem="kq", strength=1)
    # 置かれなかったトリガーワードの行は衣装として補う
    assert [o["content"] for o in d["chars"][0]["outfits"]] == [
        "kqdf, twintails, purple dress, detached sleeves", "kqos, twintails, black dress, bowtie"]
    assert "kqdf" not in d["pending"]


def test_from_llm_common_triggers_for_several_characters():
    answer = {"characters": [{"name": "A", "triggers": ["kqdf"]}, {"name": "B", "triggers": ["kqos"]}],
              "common_triggers": ["twintails"]}
    d = ls.from_llm(answer, _PR, _TW, "", lora_stem="kq", strength=1)
    assert d["lora"]["content"] == "<lora:kq:1>, twintails"
    assert [c["content"] for c in d["chars"]] == ["kqdf", "kqos"]


def test_from_llm_single_character_no_duplicates():
    answer = {"characters": [{"name": "a", "triggers": ["kqdf"], "features": ["purple eyes", "kqdf"]}],
              "common_triggers": ["kqdf", "purple eyes"]}
    d = ls.from_llm(answer, _PR, _TW, "", lora_stem="kq", strength=1)
    assert d["chars"][0]["content"] == "kqdf, purple eyes"


def test_from_llm_moves_outfit_triggers_to_outfits():
    # LLM がトリガーを全部キャラに置いても、作者の塊から衣装へ移す。空の衣装は塊で埋める
    answer = {"characters": [{"name": "kq", "triggers": ["kqdf", "kqos"], "features": ["purple eyes", "twintails"],
                              "outfits": [{"name": "dress", "tags": ["purple dress", "detached sleeves"]},
                                          {"name": "kqos", "tags": []}]}]}
    d = ls.from_llm(answer, _PR, _TW, "", lora_stem="kq", strength=1)
    ch = d["chars"][0]
    assert ch["content"] == "purple eyes, twintails"
    assert [o["content"] for o in ch["outfits"]] == ["kqdf, purple dress, detached sleeves", "kqos, black dress, bowtie"]


def test_from_llm_duplicate_outfit_names():
    answer = {"characters": [{"name": "a", "features": ["purple eyes"],
                              "outfits": [{"name": "ドレス", "tags": ["purple dress"]}, {"name": "ドレス", "tags": ["black dress"]}]}]}
    d = ls.from_llm(answer, _PR, _TW, "", lora_stem="kq", strength=1)
    assert [o["name"] for o in d["chars"][0]["outfits"]] == ["ドレス", "ドレス_2"]


def test_from_llm_merges_same_person():
    # 衣装のトリガーごとに別のキャラと答えても、特徴が同じなら 1 人にまとめ、トリガーは衣装へ
    answer = {"characters": [
        {"name": "A", "triggers": ["kqdf"], "features": ["purple eyes", "twintails"], "outfits": [{"name": "d", "tags": ["purple dress"]}]},
        {"name": "B", "triggers": ["kqos"], "features": ["purple eyes", "twintails"], "outfits": [{"name": "o", "tags": ["black dress"]}]}]}
    d = ls.from_llm(answer, _PR, _TW, "", lora_stem="kq", strength=1)
    assert len(d["chars"]) == 1
    ch = d["chars"][0]
    assert ch["name"] == "A" and ch["content"] == "purple eyes, twintails"
    assert [o["content"] for o in ch["outfits"]] == ["kqdf, purple dress", "kqos, black dress"]


def test_from_llm_fills_missing_trigger_chunks():
    # LLM が 2 つ目の衣装を書かなくても、作者のトリガーワードの行から補う
    answer = {"characters": [{"name": "a", "triggers": ["kqdf"], "features": ["purple eyes", "twintails"],
                              "outfits": [{"name": "dress", "tags": ["purple dress", "detached sleeves"]}]}]}
    d = ls.from_llm(answer, _PR, _TW, "", lora_stem="kq", strength=1)
    outs = d["chars"][0]["outfits"]
    assert [(o["name"], o["content"]) for o in outs][-1] == ("os", "kqos, black dress, bowtie")
    assert "kqos" not in d["pending"]


def test_from_llm_description_tags_need_whole_words():
    # 説明文の語の一部にしか当たらないものは入れない
    answer = {"characters": [{"name": "a", "features": ["purple eyes", "gown", "own"],
                              "outfits": [{"name": "x", "triggers": ["garden"], "tags": ["block heels"]}]}]}
    d = ls.from_llm(answer, _PR, _TW, "Wear block heels, elegant gown.", lora_stem="kq", strength=1)
    ch = d["chars"][0]
    assert ch["content"] == "purple eyes, gown"
    assert ch["outfits"][0]["content"].startswith("block heels")   # サンプルにだけ出る garden はトリガーにしない
    assert d["stats"]["llm_dropped"] == 1                           # own は語の一部


def test_materials_version_and_cut():
    m = ls.build_materials(_PR, _TW, "a\n" * 5, version_name="IL V1.0", versions=["IL V2.0", "IL V1.0"])
    assert m.startswith("VERSION:\nIL V1.0 (this file)\nother versions of this model: IL V2.0\n\nTRIGGER WORDS:")
    long = "\n".join(f"line {i} " + "x" * 50 for i in range(600))
    cut = ls._cut_desc(long)
    assert cut.endswith("\n…") and len(cut) <= ls.DESC_MAX + 2
    assert cut.split("\n")[-2].endswith("x" * 50)                  # 行の途中で切らない


def test_from_llm_trigger_from_description():
    # 作者がトリガーワードに全部を書いていなくても、説明文にあるトリガーは受け付ける
    answer = {"characters": [{"name": "a", "features": ["purple eyes"],
                              "outfits": [{"name": "m", "triggers": ["kqmil"], "tags": ["white coat"]}]}]}
    d = ls.from_llm(answer, _PR, _TW, "Military: kqmil, white coat, boots", lora_stem="kq", strength=1)
    assert d["chars"][0]["outfits"][0]["content"] == "kqmil, white coat"


def test_materials_omits_samples_when_empty():
    m = ls.build_materials([], _TW, "Keqing LoRA.")
    assert "SAMPLE PROMPTS:" not in m
    assert "TRIGGER WORDS:" in m and "DESCRIPTION:" in m


def test_from_llm_choices_and_toggles_and_empty_parent():
    desc = """
    EmaNinja,
    Hairstyle: long hair, streaked hair, butterfly hair ornament, or bob cut, streaked hair, butterfly hair ornament,
    Clothing: sleeveless ninja kimono dress, detached collar, haori, detached sleeves, or sleeveless ninja kimono dress, detached collar, detached sleeves,
    Mouth Mask: floral print ninja mask,
    Pantyhose: pantyhose,
    Footwear: high heel boots,
    Katana: katana, katana behind back,
    """
    answer = {
        "characters": [{
            "name": "エマ", "triggers": [], "features": [],
            "outfits": [{
                "name": "忍者",
                "triggers": ["EmaNinja"],
                "tags": ["streaked hair", "butterfly hair ornament", "sleeveless ninja kimono dress", "detached collar", "detached sleeves"],
                "choices": [
                    {"name": "髪型", "options": [
                        {"name": "ロング", "tags": ["long hair"]},
                        {"name": "ボブ", "tags": ["bob cut"]},
                        {"name": "幻の髪", "tags": ["nonexistent hair"]},
                    ]},
                    # 有効選択肢が 1 つだけの択一は基本タグへ吸収される
                    {"name": "単一", "options": [{"name": "靴下", "tags": ["pantyhose"]}, {"name": "幻", "tags": ["fake"]}]},
                ],
                "toggles": [
                    {"name": "羽織", "tags": ["haori"], "default": True},
                    {"name": "マスク", "tags": ["floral print ninja mask"], "default": False},
                    {"name": "靴", "tags": ["high heel boots"], "default": True},
                    {"name": "刀", "tags": ["katana", "katana behind back"], "default": False},
                    {"name": "幻の小物", "tags": ["invented item"], "default": False},
                ],
            }],
        }],
        "common_triggers": [],
        "strength": None,
    }
    d = ls.from_llm(answer, [], ["EmaNinja"], desc, lora_stem="aizawa_ema_v2", strength=0.8)
    assert d["lora"]["content"] == "<lora:aizawa_ema_v2:0.8>"
    ch = d["chars"][0]
    assert ch["name"] == "エマ" and ch["content"] == ""
    out = ch["outfits"][0]
    assert out["name"] == "忍者"
    assert "EmaNinja" in out["content"] and "pantyhose" in out["content"]
    assert out["choices"] == [{"name": "髪型", "options": [{"name": "ロング", "content": "long hair"}, {"name": "ボブ", "content": "bob cut"}]}]
    assert out["toggles"] == [
        {"name": "羽織", "content": "haori", "default": True},
        {"name": "マスク", "content": "floral print ninja mask", "default": False},
        {"name": "靴", "content": "high heel boots", "default": True},
        {"name": "刀", "content": "katana, katana behind back", "default": False},
    ]
    assert d["stats"]["llm_dropped"] == 3


def test_lora_sheet_api_crud(tmp_path, monkeypatch):
    import asyncio
    from routes import prompts as rs
    from prompt import promptexpand as pe

    st = pe.Store(tmp_path / "dict.json", tmp_path / "wc", tmp_path / "sheets.json")
    monkeypatch.setattr(rs, "pstore", lambda: st)
    entry = rs.LoraSheetEntry(
        name="エマ",
        lora_stem="aizawa_ema_v2",
        lora="<lora:aizawa_ema_v2:0.8>",
        chars=[rs.SheetCharIn(
            name="エマ",
            content="",
            outfits=[rs.SheetOutfitIn(
                name="忍者",
                content="EmaNinja",
                choices=[rs.SheetChoiceIn(name="髪型", options=[
                    rs.SheetOptionIn(name="ロング", content="long hair"),
                    rs.SheetOptionIn(name="ボブ", content="bob cut"),
                ])],
                toggles=[rs.SheetToggleIn(name="マスク", content="ninja mask", default=False)],
            )],
        )],
    )
    res = asyncio.run(rs.put_lora_sheet(entry))
    assert res == {"ok": True, "name": "エマ", "profile": "sdxl"}
    # 別プロファイル（anima）には同じ名前 %エマ で別シートを作れる
    anima_entry = rs.LoraSheetEntry(
        name="エマ", profile="anima", lora_stem="ema_anima", weight=0.7,
        chars=[rs.SheetCharIn(name="エマ", content="", outfits=[rs.SheetOutfitIn(name="制服", content="anima_uniform")])],
    )
    assert asyncio.run(rs.put_lora_sheet(anima_entry)) == {"ok": True, "name": "エマ", "profile": "anima"}
    st_sdxl = pe.Store(tmp_path / "dict.json", tmp_path / "wc", tmp_path / "sheets.json", profile="sdxl")
    st_anima = pe.Store(tmp_path / "dict.json", tmp_path / "wc", tmp_path / "sheets.json", profile="anima")
    assert pe.expand("%エマ/忍者(ボブ, +マスク)", st_sdxl) == ("<lora:aizawa_ema_v2:0.8>, EmaNinja, bob cut, ninja mask", [])
    assert pe.expand("%エマ/制服", st_anima) == ("<lora:ema_anima:0.7>, anima_uniform", [])
    # sdxl 側を消しても anima 側は残る
    asyncio.run(rs.delete_lora_sheet("エマ", profile="sdxl"))
    assert [x["profile"] for x in asyncio.run(rs.list_lora_sheets())["sheets"]] == ["anima"]
    asyncio.run(rs.delete_lora_sheet("エマ", profile="anima"))
    assert asyncio.run(rs.list_lora_sheets())["sheets"] == []
    # LoRA 欄が空のまま保存しても <lora:...> は足されない
    no_lora_entry = rs.LoraSheetEntry(
        name="タグ専用", profile="sdxl", lora_stem="", weight=1.0, common="only_trigger",
        chars=[rs.SheetCharIn(name="タグ専用", content="", outfits=[rs.SheetOutfitIn(name="既定", content="coat")])],
    )
    assert asyncio.run(rs.put_lora_sheet(no_lora_entry)) == {"ok": True, "name": "タグ専用", "profile": "sdxl"}
    assert pe.expand("%タグ専用/既定", st_sdxl) == ("only_trigger, coat", [])
    asyncio.run(rs.delete_lora_sheet("タグ専用", profile="sdxl"))
    # 未知のプロファイル ID は 400 で弾く
    from fastapi import HTTPException
    bad_entry = rs.LoraSheetEntry(name="エマ", profile="no_such_profile", lora_stem="x", weight=1.0, chars=[])
    with pytest.raises(HTTPException) as exc:
        asyncio.run(rs.put_lora_sheet(bad_entry))
    assert exc.value.status_code == 400
    with pytest.raises(HTTPException) as exc2:
        asyncio.run(rs.delete_lora_sheet("エマ", profile="no_such_profile"))
    assert exc2.value.status_code == 400
    # 親・グループに ON/OFF・切替を付けて保存・展開できる（重複名は 409）
    parent_parts_entry = rs.LoraSheetEntry(
        name="共通テスト",
        profile="sdxl",
        lora_stem="test_lora",
        weight=0.8,
        toggles=[rs.SheetToggleIn(name="共通アクセ", content="necklace", off_content="no necklace", default=True)],
        chars=[
            rs.SheetCharIn(
                name="A", content="char_a",
                toggles=[rs.SheetToggleIn(name="髪飾り", content="hairpin", default=True)],
                outfits=[rs.SheetOutfitIn(name="制服", content="blazer")],
            ),
            rs.SheetCharIn(name="B", content="char_b", outfits=[]),
        ],
    )
    assert asyncio.run(rs.put_lora_sheet(parent_parts_entry)) == {"ok": True, "name": "共通テスト", "profile": "sdxl"}
    assert pe.expand("%共通テスト/A/制服", st_sdxl) == ("<lora:test_lora:0.8>, necklace, char_a, hairpin, blazer", [])
    assert pe.expand("%共通テスト/A/制服(-髪飾り, -共通アクセ)", st_sdxl) == (
        "<lora:test_lora:0.8>, no necklace, char_a, blazer",
        [],
    )
    dup_parent = rs.LoraSheetEntry(
        name="重複テスト", profile="sdxl", lora_stem="x", weight=1.0,
        toggles=[rs.SheetToggleIn(name="眼鏡", content="glasses"), rs.SheetToggleIn(name="眼鏡", content="sunglasses")],
        chars=[],
    )
    with pytest.raises(HTTPException) as exc3:
        asyncio.run(rs.put_lora_sheet(dup_parent))
    assert exc3.value.status_code == 409


def test_extract_civitai_links_supports_red_and_excludes_self():
    from modellib import modelinfo
    raw = """
    <p>See individual pages:</p>
    <a href="https://civitai.com/models/1001/self">Self</a>
    <a href="https://civitai.red/models/2002/chara-a?modelVersionId=3003">Chara A</a>
    <a href="https://civitai.green/models/4004/ichinose-uruha-lora">https://civitai.green/models/4004/ichinose-uruha-lora</a>
    <p>藍沢エマ: <a href="https://civitai.com/models/926443?modelVersionId=10">https://civitai.com/models/926443?modelVersionId=10</a></p>
    <p><a target="_blank" rel="ugc" href="https://civitai.com/models/777777?modelVersionId=11">https://civitai.com/models/777777?modelVersionId=11</a></p>
    Plain: https://civitai.red/models/2002/chara-a?modelVersionId=3003 and https://civitai.com/models/5005
    """
    links = modelinfo.extract_civitai_links(raw, exclude_model_id=1001)
    assert [(x["model_id"], x["version_id"], x["label"]) for x in links] == [
        (2002, 3003, "Chara A"),
        (4004, None, "ichinose uruha lora (#4004)"),
        (926443, 10, "藍沢エマ (#926443)"),
        (777777, 11, "#777777 (v11)"),
        (5005, None, "#5005"),
    ]


def test_linked_materials_unlimited_desc_and_from_llm():
    long_desc = "a" * 20000
    assert ls._cut_desc(long_desc, None) == long_desc
    linked = [{
        "model_id": 2002, "name": "Chara A", "version_name": "v1",
        "trained_words": ["charA_ninja, purple kimono"],
        "description": "Weapon: kunai. Also has unused_extra_tag.",
    }]
    m = ls.build_materials([], ["pack_trigger"], "See links.", linked=linked, desc_max=None)
    assert "LINKED MODELS" in m and "charA_ninja, purple kimono" in m and "Weapon: kunai." in m
    answer = {
        "characters": [{
            "name": "CharaA", "triggers": [], "features": [],
            "outfits": [{
                "name": "忍者", "triggers": ["charA_ninja"], "tags": ["purple kimono"],
                "choices": [], "toggles": [{"name": "クナイ", "tags": ["kunai"], "default": False}],
            }],
        }],
        "common_triggers": [], "strength": None,
    }
    d = ls.from_llm(answer, [], ["pack_trigger"], "See links.", lora_stem="pack", strength=0.8, linked=linked)
    out = d["chars"][0]["outfits"][0]
    assert out["content"] == "charA_ninja, purple kimono"
    assert out["toggles"] == [{"name": "クナイ", "content": "kunai", "default": False}]
    assert d["stats"]["llm_dropped"] == 0
    # リンク先だけの未使用タグは pending に混ざらない
    assert "unused_extra_tag" not in d["pending"]


def test_agy_uses_materials_file_when_prompt_is_long(monkeypatch):
    import asyncio
    import json
    from pathlib import Path
    from prompt import llm

    captured = {}

    def fake_run_cli(args, *, input, cwd, label):
        captured["args"] = args
        mat_file = Path(cwd) / "materials.txt"
        captured["file_exists"] = mat_file.exists()
        captured["file_len"] = len(mat_file.read_text(encoding="utf-8")) if mat_file.exists() else 0

        class R:
            returncode = 0
            stdout = json.dumps({"status": "SUCCESS", "structured_output": {"characters": [], "common_triggers": [], "strength": None}})
            stderr = ""
        return R()

    monkeypatch.setattr(llm.shutil, "which", lambda k: "agy.exe")
    monkeypatch.setattr(llm, "_run_cli", fake_run_cli)
    big = "x" * 25000
    asyncio.run(llm._sheet_by_cli("agy", "", "SYS", big))
    assert captured["file_exists"] is True
    assert captured["file_len"] == 25000
    assert len(captured["args"][-1]) < 1000 and "materials.txt" in captured["args"][-1]
