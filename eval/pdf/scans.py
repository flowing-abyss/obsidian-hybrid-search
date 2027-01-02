"""Generate our own reproducible text scans and compare two local recognizers.

python3 eval/pdf/scans.py EMPTY_DIRECTORY /path/to/Arial.ttf [compiled-vision-binary]
Dependencies: Pillow, NumPy, Tesseract 5 with eng and rus. No downloads.
"""
import csv
import hashlib
from pathlib import Path
import subprocess
import sys
import time
import numpy as np
from PIL import Image, ImageDraw, ImageFont

DATA = {
    "ru": ["Дневник полевых измерений", "Наблюдения за течением реки", "Глубина русла 25 метров", "Новый мост строили три года"],
    "en": ["Precise navigation on paper", "Look for a narrow canal", "The cable is 12 meters long", "Silver bridges span the valley"],
    "mixed": ["Первый маршрут Raven Peak", "Flight 729 crosses the river", "Высота 520 метров", "Версия отчёта 2026"],
}


def edits(a, b):
    row = list(range(len(b)+1))
    for i, x in enumerate(a, 1):
        prev, row = row, [i]
        for j, y in enumerate(b, 1):
            row.append(min(row[-1]+1, prev[j]+1, prev[j-1]+int(x != y)))
    return row[-1]


def main():
    root = Path(sys.argv[1])
    root.mkdir(exist_ok=True)
    font = ImageFont.truetype(sys.argv[2], 52)
    print("font sha256", hashlib.sha256(Path(sys.argv[2]).read_bytes()).hexdigest(), file=sys.stderr)
    writer = csv.writer(sys.stdout)
    writer.writerow(["language","variation","ocr","errors","chars","word_errors","words","ms"])
    for lang, lines in DATA.items():
        clean = Image.new("L", (1350, 960), 255)
        draw = ImageDraw.Draw(clean)
        for i, line in enumerate(lines):
            draw.text((100, 160 + i * 120), line, font=font, fill=0)
        ref = " ".join(lines)
        rng = np.random.default_rng(20)
        noisy = Image.fromarray(np.uint8(np.clip(np.array(clean) + rng.normal(0, 21, (960,1350)), 0, 255)))
        for kind, img in [("plain",clean),("rotated",clean.transpose(Image.Transpose.ROTATE_90)),("noise",noisy)]:
            file = root / (lang + "-" + kind + ".png")
            img.save(file)
            img.save(file.with_suffix(".pdf"),resolution=216,quality=95,creationDate=0,modDate=0)
            for engine in ("tesseract", "tesseract-osd", "vision"):
                start = time.perf_counter()
                if engine.startswith("tesseract"):
                    extra = ["--psm","1"] if engine.endswith("osd") else []
                    result = subprocess.check_output(["tesseract",str(file),"stdout","-l","eng+rus","--dpi","216",*extra], text=True)
                    ms = round((time.perf_counter()-start)*1000)
                elif len(sys.argv)>3:
                    stamp, result = subprocess.check_output([sys.argv[3],str(file)], text=True,timeout=180).split(" ",1)
                    ms = int(stamp)
                else:
                    continue
                actual = " ".join(result.split())
                writer.writerow([lang, kind, engine, edits(ref,actual),len(ref),
                                 edits(ref.split(),actual.split()),len(ref.split()),ms])


if __name__=="__main__":
    main()
