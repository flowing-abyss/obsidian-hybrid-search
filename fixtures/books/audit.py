"""Independently check the frozen files and page markers with Poppler, offline."""
import csv
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import unicodedata


def fold(text):
    text = unicodedata.normalize("NFKC", text).lower()
    return "".join(c for c in text if c.isalnum())


def check(cache):
    root = Path(__file__).parent
    books = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    labels = []
    for split in ("work", "control"):
        with (root / (split + ".tsv")).open(encoding="utf-8") as file:
            labels.extend(csv.DictReader(file, delimiter="\t"))
    for name, book in books.items():
        path = cache / (name + ".pdf")
        digest = hashlib.sha256()
        with path.open("rb") as file:
            for chunk in iter(lambda: file.read(65536), b""):
                digest.update(chunk)
        if path.stat().st_size != book["bytes"] or digest.hexdigest() != book["sha256"]:
            raise ValueError(f"{name}: edition mismatch")
        text = subprocess.check_output(
            ["pdftotext", "-layout", "-enc", "UTF-8", str(path.resolve()), "-"]
        ).decode("utf-8")
        pages = text.split("\f")
        if pages.pop() or len(pages) != book["pages"]:
            raise ValueError(f"{name}: wrong page count")
        checked = 0
        for row in labels:
            if row["book"] != name or row["kind"] == "visual":
                continue
            for target in row["pages"].split(","):
                page, markers = target.split(":")
                body = fold(pages[int(page) - 1])
                if not all(fold(term) in body for term in markers.split()):
                    raise ValueError(f"{name}: {row['id']} marker mismatch on page {page}")
                checked += 1
        print(name, len(pages), "pages,", checked, "marker sets")


if __name__ == "__main__":
    check(Path(sys.argv[1]))
