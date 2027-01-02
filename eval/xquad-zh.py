"""Prepare the separate EN/RU/ZH diagnostic from pinned XQuAD inputs."""

import json
import sys
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent / "bench"))
from corpora import digest, h, query, require, unique, xquad
from prepare import dataset_digest, file_digest, json_bytes, verify_input

root = Path(sys.argv[1]).resolve()
raw = root / "raw"
pins = json.loads(Path("fixtures/multilingual/checksums.json").read_bytes())
files = pins["sources"]["xquad"]["files"]
files["xquad.zh.json"] = {
    "bytes": 808652,
    "sha256": "691d0b3359bc6b8faa8de931dfdfe21d50a65861ae348e32a0d1a0190b0c8835",
    "url": files["xquad.en.json"]["url"].replace(".en.", ".zh."),
}
for name, spec in files.items():
    verify_input(raw / name, spec)


def paragraphs(lang):
    data = json.loads((raw / f"xquad.{lang}.json").read_bytes())["data"]
    return unique(
        (tuple(sorted(q["id"] for q in p["qas"])), p)
        for a in data
        for p in a["paragraphs"]
    )


original = xquad(raw, False)["xquad-en"]
require(
    digest(json_bytes(original.work)) == pins["outputs"]["xquad-en"]["golden-set.json"],
    "Original query set changed",
)
langs = ("en", "ru", "zh")
groups = {lang: paragraphs(lang) for lang in langs}
require(
    all(g.keys() == groups["en"].keys() for g in groups.values()),
    "Paragraph IDs changed",
)
selected = {
    q["judgments"][0]["id"]: q["id"] for q in original.work if q["lang"] == "en"
}
require(
    len(selected) == 240 and len(set(selected.values())) == 240,
    "Expected 240 distinct qids",
)
texts = {
    lang: unique(
        (q["id"], q["question"]) for p in groups[lang].values() for q in p["qas"]
    )
    for lang in langs
}
require(all(len(t) == 1190 for t in texts.values()), "Expected 1190 distinct questions")
for target in (*langs, "mixed"):
    subset = langs if target == "mixed" else [target]
    folder = root / f"xquad-{target}"
    dataset = folder / "dataset"
    folder.mkdir()
    dataset.mkdir()
    docs = []
    queries = []

    def label(lang, doc):
        return f"{lang}/{doc}" if target == "mixed" else doc

    for lang in subset:
        for group, row in sorted(groups[lang].items()):
            doc = group[0]
            require(selected[doc] in group, "Question assigned to wrong group")
            name = "d-" + h("xquad-doc", lang + "\0" + doc) + ".md"
            body = (
                row["context"]
                .removeprefix("\ufeff")
                .replace("\r\n", "\n")
                .replace("\r", "\n")
                .rstrip("\n")
            )
            with (dataset / name).open("xb") as stream:
                stream.write(f'---\ntitle: ""\n---\n{body}\n'.encode())
            docs.append(dict(id=label(lang, doc), lang=lang, source="xquad", path=name))
    for lang in langs:
        for doc, key in selected.items():
            queries.append(
                query(lang, key, texts[lang][key], {label(l, doc): 1 for l in subset})
            )
    sums = {"dataset": dataset_digest(dataset)}
    for sidecar, rows in (("documents.json", docs), ("golden-set.json", queries)):
        (folder / sidecar).write_bytes(json_bytes(rows))
        sums[sidecar] = file_digest(folder / sidecar)
    if target in ("en", "ru"):
        for key in ["dataset", "documents.json"]:
            require(
                sums[key] == pins["outputs"][folder.name][key],
                f"Original {key} mismatch",
            )
    manifest = dict(
        inputs=files,
        stats=original.stats,
        sha256=sums,
        documents=len(docs),
        queries=len(queries),
    )
    (folder / "manifest.json").write_bytes(json_bytes(manifest, indent=2))
    print(folder.name, file_digest(folder / "manifest.json"), sums)
