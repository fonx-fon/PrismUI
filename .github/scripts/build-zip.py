"""配布用の zip を作る（docs/self-update.md 5.1）。release.yml の smoke（Windows）と release（Ubuntu）で同じものを使う

使い方: python .github/scripts/build-zip.py <出力する zip> [<ref>（既定 HEAD）]
- リポジトリの直下で動かす。過去のタグを見るので、checkout は fetch-depth: 0 にしておく
- 中身は git archive --prefix=PrismUI/ <ref> と同じ（.gitattributes の export-ignore も効く）
- そこに app/obsolete-files.txt を足す: 過去の v* タグで配ったのに今の版にないファイルと、そのとき配った中身の SHA256
  - 今の版にあるかは大文字・小文字を区別しないで比べる（Windows は区別しないので、名前の大文字・小文字だけ変えたときに今のファイルを片付けないように）
  - 1 行に「SHA256 とパス」をタブで区切って書く。同じパスの中身が版ごとに違えば行が複数になる
  - 過去の版どうしで大文字・小文字だけ違うパスは 1 つにまとめる（Windows では同じファイルなので）。書くのは新しい版の書き方
- 出力は英語だけにする（GitHub Actions の Windows では標準出力が cp1252 になり、日本語を出すと落ちる）
"""
import hashlib
import io
import subprocess
import sys
import zipfile

PREFIX = "PrismUI/"
LIST_PATH = "app/obsolete-files.txt"


def git(*args: str) -> bytes:
    return subprocess.run(["git", *args], check=True, capture_output=True).stdout


def archive(ref: str) -> bytes:
    return git("archive", "--format=zip", f"--prefix={PREFIX}", ref)


def files_of(data: bytes) -> dict[str, str]:
    """zip の中のファイル（PrismUI/ からの相対パス）→ 中身の SHA256"""
    out = {}
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        for info in z.infolist():
            if info.is_dir() or not info.filename.startswith(PREFIX):
                continue
            out[info.filename[len(PREFIX):]] = hashlib.sha256(z.read(info)).hexdigest()
    return out


def version_tags(ref: str) -> list[str]:
    """ref から辿れる v* のタグ（ref 自身を指すタグは除く）。古い版から順に"""
    tags = git("tag", "--list", "v*", "--merged", ref, "--sort=v:refname").decode().split()
    head = git("rev-parse", f"{ref}^{{commit}}").decode().strip()
    return [t for t in tags if git("rev-parse", f"{t}^{{commit}}").decode().strip() != head]


def obsolete_lines(ref: str, current: dict[str, str]) -> list[str]:
    now = {p.casefold() for p in current}
    name: dict[str, str] = {}          # casefold したパス → 書くときのパス（新しい版の書き方で上書きする）
    seen: dict[str, set[str]] = {}     # casefold したパス → 中身の SHA256
    for tag in version_tags(ref):
        for path, digest in files_of(archive(tag)).items():
            key = path.casefold()
            if key in now or key == LIST_PATH.casefold():
                continue
            name[key] = path
            seen.setdefault(key, set()).add(digest)
    return [f"{d}\t{name[k]}" for k in sorted(seen, key=lambda k: name[k]) for d in sorted(seen[k])]


def main():
    if len(sys.argv) < 2:
        sys.exit("usage: build-zip.py <output zip> [<ref>]")
    out_path, ref = sys.argv[1], (sys.argv[2] if len(sys.argv) > 2 else "HEAD")
    data = archive(ref)
    lines = obsolete_lines(ref, files_of(data))
    buf = io.BytesIO(data)
    with zipfile.ZipFile(buf, "a", zipfile.ZIP_DEFLATED) as z:
        z.writestr(PREFIX + LIST_PATH, "".join(line + "\n" for line in lines))
    with open(out_path, "wb") as f:
        f.write(buf.getvalue())
    print(f"{out_path}: {len(lines)} obsolete entries")


if __name__ == "__main__":
    main()
