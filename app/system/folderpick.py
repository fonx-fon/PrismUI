"""フォルダ選択画面（OS 標準）を開き、選んだフォルダを JSON で標準出力に書く。

サーバーから別のプロセスとして起動する（Tk はスレッドから使うと不安定なため）。
使い方: python system/folderpick.py <最初に開くフォルダ> <タイトル>（app/ で。標準ライブラリだけを使うので、パッケージの外から直接動かしてよい）
キャンセルしたときは空文字を書く。
"""
import json
import os
import sys
from pathlib import Path


def start_dir(raw: str) -> str:
    """最初に開くフォルダ。無ければ、あるところまで親をたどる"""
    s = (raw or "").strip().strip('"')
    if not s:
        return ""
    p = Path(os.path.expandvars(s))
    for c in (p, *p.parents):
        try:
            if c.is_dir():
                return str(c)
        except OSError:
            pass
    return ""


def main():
    import tkinter as tk
    from tkinter import filedialog

    initial = start_dir(sys.argv[1] if len(sys.argv) > 1 else "")
    title = sys.argv[2] if len(sys.argv) > 2 else ""
    root = tk.Tk()
    root.withdraw()
    # ブラウザの後ろに隠れないように、いちばん手前に出す
    root.attributes("-topmost", True)
    root.update()
    picked = filedialog.askdirectory(parent=root, initialdir=initial or None, title=title or None, mustexist=False)
    root.destroy()
    print(json.dumps(os.path.normpath(picked) if picked else ""))


if __name__ == "__main__":
    main()
