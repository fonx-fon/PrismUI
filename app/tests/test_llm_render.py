import pytest

from prompt import llm


def test_render_strips_comments_from_system_prompt():
    tpl = "Rules:\n// memo for me\nUse {{profile}}. /* old rule */Be brief. // note"
    assert llm._render(tpl, profile="Anima") == "Rules:\nUse Anima. Be brief. "


def test_render_strips_multiline_block_comment():
    tpl = "A\n/* off\nrule 1\nrule 2 */\nB"
    # 行頭から始まり行末で終わるコメントは行ごと消える
    assert llm._render(tpl) == "A\nB"


def test_render_commented_placeholder_is_not_filled():
    # コメントアウトした {{...}} は値を差し込まず消える
    assert llm._render("Use {{profile}}.\n// {{tags}}\nEnd", profile="Anima", tags="x") == "Use Anima.\nEnd"


def test_render_keeps_comment_like_text_in_values():
    # 差し込む値（タグ）の中の // や /* */ には触れない
    assert llm._render("Tags: {{tags}}", tags="a // b") == "Tags: a // b"
    assert llm._render("Tags: {{tags}} end", tags="a /* b */ c") == "Tags: a /* b */ c end"


@pytest.mark.parametrize("func", sorted(llm.DEFAULT_SYSTEM))
def test_render_keeps_default_system_prompts_intact(func):
    # 既定のシステムプロンプトはコメントを含まないので、取り除いても欠けない
    tpl = llm.DEFAULT_SYSTEM[func]
    assert llm._render(tpl) == tpl


def test_sheet_choices(monkeypatch, tmp_path):
    # ファイルも環境変数もなければ出さない
    f = tmp_path / "sheet_llm.txt"
    monkeypatch.setitem(llm._ctx, "sheet_path", f)
    monkeypatch.delenv("PRISMUI_SHEET_LLM", raising=False)
    monkeypatch.setattr(llm.shutil, "which", lambda name: f"C:/x/{name}.exe")
    assert llm.sheet_choices() == [] and not llm.sheet_enabled()
    # 行でもカンマでも書ける。BOM・空白・重なり・知らない名前は除く
    f.write_text("\ufeff claude:sonnet \nagy, claude:sonnet\nfoo\nollama:qwen3:30b-a3b\n", encoding="utf-8")
    assert llm.sheet_choices() == ["claude:sonnet", "agy", "ollama:qwen3:30b-a3b"]
    # CLI が見つからないものは除く
    monkeypatch.setattr(llm.shutil, "which", lambda name: None if name == "agy" else f"C:/x/{name}.exe")
    assert llm.sheet_choices() == ["claude:sonnet", "ollama:qwen3:30b-a3b"]
    # 環境変数が先
    monkeypatch.setenv("PRISMUI_SHEET_LLM", "claude")
    assert llm.sheet_choices() == ["claude"]
    monkeypatch.delenv("PRISMUI_SHEET_LLM")
    f.unlink()
    assert not llm.sheet_enabled()


def test_sheet_tries_next(monkeypatch, tmp_path):
    import asyncio
    from fastapi import HTTPException
    f = tmp_path / "sheet_llm.txt"
    f.write_text("claude\nagy", encoding="utf-8")
    monkeypatch.setitem(llm._ctx, "sheet_path", f)
    monkeypatch.delenv("PRISMUI_SHEET_LLM", raising=False)
    monkeypatch.setattr(llm.shutil, "which", lambda name: f"C:/x/{name}.exe")
    calls = []
    ok = {"characters": [{"name": "a"}]}

    async def one(kind, model, materials, plan):
        calls.append(kind)
        r = plan[kind]
        if isinstance(r, Exception):
            raise r
        return {"answer": r, "model": kind, "ms": 1, "tokens": 1, "warnings": []}

    def run(plan, use=None):
        calls.clear()
        monkeypatch.setattr(llm, "_sheet_one", lambda k, m, mat: one(k, m, mat, plan))
        return asyncio.run(llm.sheet("x", use=use))

    # 先頭で答えが出れば次は呼ばない
    r = run({"claude": ok, "agy": ok})
    assert calls == ["claude"] and r["model"] == "claude" and r["warnings"] == []
    # 選んだものを先に
    r = run({"claude": ok, "agy": ok}, use="agy")
    assert calls == ["agy"]
    # 失敗・キャラのない答えは次へ回し、そのことを知らせる
    r = run({"claude": HTTPException(502, "boom"), "agy": ok})
    assert calls == ["claude", "agy"] and r["model"] == "agy" and len(r["warnings"]) == 1
    r = run({"claude": {}, "agy": ok})
    assert calls == ["claude", "agy"] and r["model"] == "agy"
    # 全部失敗したら、それまでの理由もまとめて伝える
    try:
        run({"claude": HTTPException(502, "boom"), "agy": HTTPException(502, "bang")})
        raise AssertionError
    except HTTPException as e:
        assert "boom" in e.detail and "bang" in e.detail

    monkeypatch.setenv("PRISMUI_SHEET_LLM", "ollama")
    assert llm.sheet_enabled()
    monkeypatch.setenv("PRISMUI_SHEET_LLM", "agy")
    monkeypatch.setattr(llm.shutil, "which", lambda name: None)
    assert not llm.sheet_enabled()


@pytest.mark.parametrize("text, want", [
    ("$ミク/*, 1girl, smile", ["$ミク/*", "1girl", "smile"]),
    ("$ミク/*, 1girl, /* メモ */ smile", ["$ミク/*", "1girl", "/* メモ */ smile"]),
    ("{$a/* | $b/*}, x", ["{$a/* | $b/*}", "x"]),
])
def test_split_items_keeps_dict_pick(text, want):
    assert [it["text"] for it in llm.split_items(text)] == want


def test_norm_and_ask_text_keep_dict_pick():
    assert llm._norm("$ミク/* /* メモ */ 1girl") == "$ミク/* 1girl"
    assert llm._drop_comments("/* メモ */ smile").strip() == "smile"


@pytest.mark.parametrize("text, want", [
    ("⟦0⟧ standing", "$ミク/*,  standing"),
    ("⟦0⟧, standing", "$ミク/*, standing"),
    ("a ⟦0⟧", "a $ミク/*"),
])
def test_unmask_separates_dict_pick(text, want):
    assert llm.unmask(text, ["$ミク/*"])[0] == want


def test_mask_keeps_dict_pick_whole():
    masked, toks = llm.mask("$ミク/*, 1girl")
    assert masked == "⟦0⟧, 1girl" and toks == ["$ミク/*"]
