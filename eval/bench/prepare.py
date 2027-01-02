"""Build or verify the pinned benchmark cache. Never replace an existing vault."""

import argparse
import hashlib
import json
import platform
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.request import urlopen

sys.dont_write_bytecode = True
from corpora import RECIPE, digest, h, miracl, mldr, require, scifact, xquad

PYARROW = "21.0.0"
LOCK = Path(__file__).resolve().parents[2] / "fixtures/multilingual/checksums.json"
SIDECARS = ("documents.json", "golden-set.json", "control.json")
DB = re.compile(r"\.obsidian-hybrid-search\.db(?:-(?:wal|shm|journal)|\..+)?")
NOTE = re.compile(r"d-[0-9a-f]{64}\.md")


def json_bytes(data, indent=None):
    return (json.dumps(data, ensure_ascii=False, sort_keys=True, indent=indent) + "\n").encode()


def file_digest(path):
    sha = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(chunk)
    return sha.hexdigest()


def verify_input(path, spec):
    require(
        path.is_file() and path.stat().st_size == spec["bytes"], f"missing or wrong size: {path}"
    )
    require(file_digest(path) == spec["sha256"], f"input SHA-256 mismatch: {path}")


def fetch_input(path, spec, offline):
    if path.exists() or offline:
        verify_input(path, spec)
        return 0
    print(f"Downloading {path.name} ({spec['bytes']} bytes)", file=sys.stderr)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as temp:
        staged = Path(temp) / path.name
        with urlopen(spec["url"], timeout=120) as stream, staged.open("wb") as target:
            shutil.copyfileobj(stream, target)
        verify_input(staged, spec)
        staged.rename(path)
    return spec["bytes"]


def dataset_digest(folder):
    lines = []
    for path in sorted(folder.iterdir(), key=lambda p: p.name):
        require(not path.is_symlink() and path.is_file(), f"unexpected entry: {path}")
        if DB.fullmatch(path.name) and not path.name.lower().endswith(".md"):
            continue
        require(NOTE.fullmatch(path.name), f"unexpected file: {path}")
        lines.append(f"{path.name}\t{file_digest(path)}\n")
    return digest("".join(lines).encode())


def check_vault(folder, expected):
    require(
        not folder.is_symlink() and not (folder / "dataset").is_symlink(), f"linked vault: {folder}"
    )
    manifest = (folder / "manifest.json").read_bytes()
    require(digest(manifest) == expected, f"manifest SHA-256 mismatch: {folder}")
    meta = json.loads(manifest)
    for name in SIDECARS:
        require(
            file_digest(folder / name) == meta["sha256"][name], f"SHA-256 mismatch: {folder / name}"
        )
    require(
        dataset_digest(folder / "dataset") == meta["sha256"]["dataset"],
        f"Markdown SHA-256 mismatch: {folder}",
    )
    return meta


def write_vault(folder, source, inputs, vault):
    seen = set()
    for q in vault.work + vault.control:
        key = (q["lang"], q["id"])
        require(key not in seen, f"duplicate query: {key}")
        seen.add(key)
        lang = folder.name[-2:] if source == "xquad" else q["lang"]
        for label in q["judgments"]:
            if label["grade"] > 0:
                require((lang, label["id"]) in vault.docs, f"missing positive: {key}/{label['id']}")

    dataset = folder / "dataset"
    dataset.mkdir()
    documents = []
    bodies = set()
    for (lang, doc), (title, body) in vault.docs.items():
        name = "d-" + h(source + "-doc", lang + "\0" + doc) + ".md"
        title = json.dumps(title or "", ensure_ascii=False)
        body = body.removeprefix("\ufeff").replace("\r\n", "\n").replace("\r", "\n").rstrip("\n")
        bodies.add(digest(body.encode()))
        with (dataset / name).open("xb") as stream:
            stream.write(f"---\ntitle: {title}\n---\n{body}\n".encode())
        documents.append(dict(id=doc, lang=lang, source=source, path=name))

    checks = {"dataset": dataset_digest(dataset)}
    if source == "xquad":
        anchors = {
            "xquad-en": "2e31f9901842538f91cb09f989b1c1bf931642994558a5ba26e58f0cea55c6f3",
            "xquad-ru": "65576b6d91dd3820a6306e5a92fea4e69a97698ab3ea699147a6e4e5ccccf0cd",
        }
        require(
            checks["dataset"] == anchors[folder.name], f"XQuAD Markdown mismatch: {folder.name}"
        )
    for name, rows in zip(SIDECARS, (documents, vault.work, vault.control)):
        data = json_bytes(rows)
        (folder / name).write_bytes(data)
        checks[name] = digest(data)
    meta = dict(
        recipe=RECIPE,
        source=source,
        inputs=inputs,
        documents=len(documents),
        work=len(vault.work),
        control=len(vault.control),
        sha256=checks,
        stats=dict(duplicateBodies=len(documents) - len(bodies), **vault.stats),
    )
    data = json_bytes(meta, indent=2)
    (folder / "manifest.json").write_bytes(data)
    return digest(data)


def check_prefixes(folder, outputs, size):
    # A standalone 100k build can prove nesting without building two more vaults.
    if size == 20000:
        return
    rows = json.loads((folder / "documents.json").read_bytes())
    for limit in (20000, 50000):
        if limit < size:
            expected = outputs[miracl_name(limit)]["documents.json"]
            require(
                digest(json_bytes(rows[:limit])) == expected,
                f"MIRACL {size} does not extend {limit}",
            )


def build(source, raw, size, reverse):
    if source == "xquad":
        return xquad(raw, reverse)
    if source == "mldr":
        return {"mldr": mldr(raw, reverse)}
    if source == "miracl":
        name = miracl_name(size)
        return {name: miracl(raw, size, reverse)}
    if source == "scifact":
        return {"scifact": scifact(raw, reverse)}
    raise ValueError(f"unknown source: {source}")


def miracl_name(size):
    return "miracl" if size == 20000 else f"miracl-{size}"


def ensure_parquet_reader(args):
    # Reuse an explicitly selected virtual environment, or bootstrap an isolated uv run.
    # Cache verification never executes code from the cache or requires this dependency.
    if args.check or args.set not in ("all", "miracl"):
        return
    if not args.reverse and (args.root / miracl_name(args.size)).exists():
        return
    if sys.prefix != sys.base_prefix:
        from importlib.metadata import PackageNotFoundError, version

        try:
            if version("pyarrow") == PYARROW:
                return
        except PackageNotFoundError:
            pass

    require(shutil.which("uv"), f"MIRACL needs uv or a virtual environment with pyarrow=={PYARROW}")
    cmd = [
        "uv",
        "run",
        "--no-project",
        "--no-config",
        "--python",
        "3.13",
        "--with",
        f"pyarrow=={PYARROW}",
    ]
    if args.offline:
        cmd.append("--offline")
    raise SystemExit(subprocess.call([*cmd, "python", "-B", __file__, *sys.argv[1:]]))


def peak_rss():
    if sys.platform not in ("darwin", "linux"):
        return None  # resource.ru_maxrss is unavailable or has platform-specific units.
    import resource

    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return rss // 1024 if sys.platform == "darwin" else rss


def run(args):
    ensure_parquet_reader(args)
    lock = json.loads(LOCK.read_bytes())
    pins = lock["manifests"]
    outputs = lock.setdefault("outputs", {})
    raw = args.root / "raw"
    report = dict(inputBytes=0, downloadedBytes=0, vaults={})
    sources = list(lock["sources"]) if args.set == "all" else [args.set]
    for source in sources:
        inputs = lock["sources"][source]
        for name, spec in inputs["files"].items():
            report["inputBytes"] += spec["bytes"]
            report["downloadedBytes"] += fetch_input(raw / name, spec, args.offline or args.check)
        if source == "scifact":
            archive = (raw / "scifact.zip").read_bytes()
            # BEIR additionally publishes an MD5 checksum for this archive.
            require(
                hashlib.md5(archive, usedforsecurity=False).hexdigest() == inputs["md5"],
                "SciFact BEIR checksum mismatch",
            )
        names = [source]
        if source == "xquad":
            names = ["xquad-en", "xquad-ru"]
        if source == "miracl":
            names = [miracl_name(args.size)]
        missing = [name for name in names if not (args.root / name).exists()]
        if args.record:
            require(
                all(name not in pins for name in names) and names == missing,
                "recording needs new vaults and unpinned manifests",
            )
        else:
            require(all(name in pins for name in names), f"missing manifest pins: {source}")
        if args.reverse or (missing and not args.check):
            with tempfile.TemporaryDirectory(dir=args.root) as temp:
                vaults = build(source, raw, args.size, args.reverse)
                for name in names:
                    staged = Path(temp) / name
                    staged.mkdir()
                    sha = write_vault(staged, source, inputs, vaults[name])
                    if args.record:
                        pins[name] = sha
                    require(sha == pins[name], f"built manifest SHA-256 mismatch: {name}")
                    if name in missing:
                        staged.rename(args.root / name)
        for name in names:
            meta = check_vault(args.root / name, pins[name])
            require(meta["inputs"] == inputs, f"source spec mismatch: {source}")
            if args.record:
                outputs[name] = meta["sha256"]
            require(meta["sha256"] == outputs[name], f"output pins mismatch: {name}")
            if source == "miracl":
                check_prefixes(args.root / name, outputs, args.size)
            report["vaults"][name] = {
                key: meta[key] for key in ("documents", "work", "control", "stats")
            }
    if args.record:
        LOCK.write_bytes(json_bytes(lock, indent=2))
    report.update(
        python=platform.python_version(),
        peakRssKiB=peak_rss(),
        pyarrow=getattr(sys.modules.get("pyarrow"), "__version__", None),
    )
    print(json.dumps(report))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument(
        "--set", choices=["all", "miracl", "scifact", "xquad", "mldr"], default="all"
    )
    parser.add_argument("--size", type=int, choices=[20000, 50000, 100000], default=20000)
    parser.add_argument("--offline", action="store_true")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--reverse", action="store_true")
    mode.add_argument("--record", action="store_true", help="maintainers only: pin new manifests")
    args = parser.parse_args()
    if args.size != 20000 and args.set != "miracl":
        parser.error("--size 50000/100000 requires --set miracl")
    try:
        run(args)
    except (OSError, ValueError) as error:
        parser.exit(1, f"Preparation failed: {error}\n")


if __name__ == "__main__":
    main()
