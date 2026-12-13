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


def test_sheet_cli_only_when_chosen(monkeypatch, tmp_path):
    # ファイルも環境変数もなければ Ollama のまま
    f = tmp_path / "sheet_llm.txt"
    monkeypatch.setitem(llm._ctx, "sheet_path", f)
    monkeypatch.delenv("PRISMUI_SHEET_LLM", raising=False)
    assert llm._sheet_cli() is None
    f.write_text("claude:sonnet\n", encoding="utf-8")
    monkeypatch.setattr(llm.shutil, "which", lambda name: None)
    assert llm._sheet_cli() is None
    monkeypatch.setattr(llm.shutil, "which", lambda name: f"C:/x/{name}.exe")
    assert llm._sheet_cli() == ("claude", "C:/x/claude.exe", "sonnet")
    f.write_text("\ufeff agy \n", encoding="utf-8")   # BOM・空白があっても読める
    assert llm._sheet_cli() == ("agy", "C:/x/agy.exe", "")
    monkeypatch.setenv("PRISMUI_SHEET_LLM", "claude")    # 環境変数が先
    assert llm._sheet_cli() == ("claude", "C:/x/claude.exe", "")
    monkeypatch.setenv("PRISMUI_SHEET_LLM", "ollama")
    assert llm._sheet_cli() is None


def test_sheet_enabled_only_when_chosen(monkeypatch, tmp_path):
    f = tmp_path / "sheet_llm.txt"
    monkeypatch.setitem(llm._ctx, "sheet_path", f)
    monkeypatch.delenv("PRISMUI_SHEET_LLM", raising=False)
    assert not llm.sheet_enabled()
    f.write_text("ollama", encoding="utf-8")
    assert llm.sheet_enabled()
    f.write_text("agy", encoding="utf-8")
    monkeypatch.setattr(llm.shutil, "which", lambda name: None)
    assert not llm.sheet_enabled()
    f.unlink()
    assert not llm.sheet_enabled()
    monkeypatch.setenv("PRISMUI_SHEET_LLM", "ollama")
    assert llm.sheet_enabled()
    monkeypatch.setenv("PRISMUI_SHEET_LLM", "agy")
    monkeypatch.setattr(llm.shutil, "which", lambda name: None)
    assert not llm.sheet_enabled()
