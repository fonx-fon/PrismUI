import llm


def test_render_strips_comments_from_system_prompt():
    tpl = "Rules:\n// memo for me\nUse {{profile}}. /* old rule */Be brief. // note"
    assert llm._render(tpl, profile="Anima") == "Rules:\nUse Anima. Be brief. "


def test_render_keeps_comment_like_text_in_values():
    # 差し込む値（タグ）の中の // には触れない
    assert llm._render("Tags: {{tags}}", tags="a // b") == "Tags: a // b"
