"""Selection from verified snapshots. All ordering is explicit, never locale-based."""

import csv
import gzip
import hashlib
import io
import json
import unicodedata
import zipfile
from dataclasses import dataclass, field

RECIPE = "ohs-1.3-v1"


@dataclass
class Vault:
    # Insertion order is the deterministic selection order.
    docs: dict[tuple[str, str], tuple[str, str]]
    work: list[dict]
    control: list[dict]
    stats: dict = field(default_factory=dict)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def identifier(value):
    require(type(value) in (str, int) and value != "", f"invalid ID: {value!r}")
    return str(value)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def h(purpose, key):
    return digest(f"{RECIPE}\0{purpose}\0{key}".encode())


def ranked(ids, purpose, lang=None):
    prefix = "" if lang is None else lang + "\0"
    return sorted(ids, key=lambda key: (h(purpose, prefix + key), key.encode()))


def ordered(items, reverse):
    return reversed(list(items)) if reverse else items


def unique(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, f"duplicate ID: {key}")
        result[key] = value
    return result


def qrels(rows):
    result = {}
    for row in rows:
        qid = identifier(row["query-id"])
        doc = identifier(row["corpus-id"])
        score = row["score"]
        if isinstance(score, str):  # BEIR TSV
            score = int(score)
        require(type(score) is int and score >= 0, f"invalid score: {qid}/{doc}")
        labels = result.setdefault(qid, {})
        require(labels.setdefault(doc, score) == score, f"conflicting scores: {qid}/{doc}")
    return result


def query(lang, qid, text, labels):
    require(text.strip() and any(labels.values()), f"empty or unjudged query: {qid}")
    return dict(
        id=identifier(qid),
        lang=lang,
        text=text,
        judgments=[dict(id=doc, grade=score) for doc, score in sorted(labels.items())],
    )


def scifact(raw, reverse):
    with zipfile.ZipFile(raw / "scifact.zip") as archive:

        def rows(table):
            with archive.open(f"scifact/{table}.jsonl") as stream:
                yield from ordered(map(json.loads, stream), reverse)

        corpus = unique((identifier(r["_id"]), (r["title"], r["text"])) for r in rows("corpus"))
        require(len(corpus) == 5183, "expected 5183 SciFact documents")
        texts = unique((identifier(r["_id"]), r["text"]) for r in rows("queries"))

        def split(name, count):
            with archive.open(f"scifact/qrels/{name}.tsv") as stream:
                reader = csv.DictReader(io.TextIOWrapper(stream, encoding="utf8"), delimiter="\t")
                labels = qrels(ordered(reader, reverse))
            ids = ranked(labels, "scifact-query")
            if name == "train":
                ids = ids[:count]
            require(len(ids) == count, f"unexpected SciFact {name} query count: {len(ids)}")
            return [query("en", key, texts[key], labels[key]) for key in ids]

        docs = {("en", key): corpus[key] for key in sorted(corpus)}
        return Vault(docs, split("train", 100), split("test", 300))


def sample_ids(ids, mandatory, count, purpose, lang=None):
    missing = mandatory - ids
    require(not missing, f"{purpose}/{lang}: missing positives: {sorted(missing)[:10]}")
    require(
        len(mandatory) <= count <= len(ids),
        f"{purpose}/{lang}: {len(mandatory)} mandatory, {len(ids)} available, quota {count}",
    )
    return sorted(mandatory) + ranked(ids - mandatory, purpose, lang)[: count - len(mandatory)]


def miracl_split(lang, texts, labels, work_count, control_count):
    def articles(key):
        return {doc.partition("#")[0] for doc, score in labels[key].items() if score > 0}

    ids = []
    seen = set()
    duplicates = 0
    eligible = (qid for qid, scores in labels.items() if any(scores.values()))
    for key in ranked(eligible, "miracl-query", lang):
        normalized = " ".join(unicodedata.normalize("NFC", texts[key]).split())
        if normalized in seen:
            duplicates += 1
        else:
            ids.append(key)
            seen.add(normalized)

    work = ids[:work_count]
    protected = set().union(*(articles(key) for key in work))
    control = []
    excluded = 0
    for key in ids[work_count:]:
        if protected.intersection(articles(key)):
            excluded += 1
        else:
            control.append(key)
        if len(control) == control_count:
            break
    require(
        len(work) == work_count and len(control) == control_count,
        f"miracl/{lang}: only {len(work)} work, {len(control)} control after exclusions",
    )

    def queries(keys):
        return [query(lang, key, texts[key], labels[key]) for key in keys]

    stats = dict(duplicateQuestions=duplicates, excludedControl=excluded)
    return queries(work), queries(control), stats


def miracl_language(raw, lang, count, reverse):
    import pyarrow.parquet as pq

    def rows(table, columns=None):
        path = raw / f"{lang}-{table}_dev-00000-of-00001.parquet"
        with pq.ParquetFile(path) as reader:
            for index in ordered(range(reader.num_row_groups), reverse):
                group = reader.read_row_group(index, columns=columns, use_threads=False)
                yield from ordered(group.to_pylist(), reverse)

    texts = unique((identifier(r["id"]), r["text"]) for r in rows("queries"))
    labels = qrels(rows("qrels"))
    work, control, stats = miracl_split(lang, texts, labels, 200 if lang == "ru" else 100, 100)
    ids = set(unique((identifier(row["id"]), None) for row in rows("corpus", ["id"])))
    positives = set()
    zeros = []
    for q in work + control:
        for judgment in q["judgments"]:
            if judgment["grade"] > 0:
                positives.add(judgment["id"])
            else:
                zeros.append(judgment["id"])
    mandatory = positives | (set(zeros) & ids)
    stats.update(
        unavailableZeros=sum(doc not in ids for doc in zeros),
        zeros=len(zeros),
        positiveDocuments=len(positives),
        mandatory=len(mandatory),
    )
    selected = sample_ids(ids, mandatory, count, "miracl-fill", lang)
    needed = set(selected)
    corpus = {}
    for row in rows("corpus"):
        doc = identifier(row["id"])
        if doc in needed:
            corpus[doc] = (row["title"], row["text"])
    docs = {(lang, doc): corpus[doc] for doc in selected}
    return Vault(docs, work, control, stats)


def miracl(raw, size, reverse):
    parts = {
        lang: miracl_language(raw, lang, size // 4, reverse) for lang in ("ru", "en", "fi", "ja")
    }
    # Round-robin preserves exact prefixes at 20k, 50k and 100k.
    blocks = zip(*(part.docs.items() for part in parts.values()))
    docs = dict(pair for block in blocks for pair in block)
    require(len(docs) == size, "MIRACL language sizes differ")
    return Vault(
        docs,
        [q for part in parts.values() for q in part.work],
        [q for part in parts.values() for q in part.control],
        {lang: part.stats for lang, part in parts.items()},
    )


def parallel(paragraphs):
    contexts = {}
    questions = {}
    for lang, rows in paragraphs.items():
        groups = {}
        texts = {}
        for row in rows:
            ids = []
            for item in row["qas"]:
                key = identifier(item["id"])
                require(key not in texts, f"duplicate XQuAD question: {key}")
                texts[key] = item["question"]
                ids.append(key)
            require(ids, f"empty XQuAD paragraph: {lang}")
            groups[tuple(sorted(ids))] = row["context"]
        contexts[lang], questions[lang] = groups, texts

    require(contexts["en"].keys() == contexts["ru"].keys(), "XQuAD question sets disagree")
    groups = sorted(contexts["en"])
    picks = [(group[0], ranked(group, "xquad-query")[0]) for group in groups]
    lines = "".join(key + "\n" for key in sorted(qid for _, qid in picks))
    stats = dict(commonQuestions=len(questions["en"]), selectedSHA256=digest(lines.encode()))
    work = [
        query(lang, key, questions[lang][key], {doc: 1})
        for lang in ("en", "ru")
        for doc, key in picks
    ]
    return {
        f"xquad-{lang}": Vault(
            {(lang, group[0]): ("", rows[group]) for group in groups}, work, [], stats
        )
        for lang, rows in contexts.items()
    }


def xquad(raw, reverse):
    def paragraphs(lang):
        data = json.loads((raw / f"xquad.{lang}.json").read_bytes())
        for article in ordered(data["data"], reverse):
            for row in ordered(article["paragraphs"], reverse):
                yield dict(context=row["context"], qas=ordered(row["qas"], reverse))

    vaults = parallel({lang: paragraphs(lang) for lang in ("en", "ru")})
    en = vaults["xquad-en"]
    require(
        len(en.docs) == 240 and en.stats["commonQuestions"] == 1190,
        "expected 240 XQuAD paragraphs and 1190 common questions",
    )
    require(
        en.stats["selectedSHA256"]
        == "027ebc3c8cff549725848e7a0f14366034571f95fe775704682f61cb6691d0ef",
        "XQuAD question SHA-256 mismatch",
    )
    return vaults


def mldr_query(row, reverse):
    key = identifier(row["query_id"])
    labels = qrels(
        {"query-id": key, "corpus-id": passage["docid"], "score": score}
        for field, score in (("positive_passages", 1), ("negative_passages", 0))
        for passage in ordered(row[field], reverse)
    )
    return query("ru", key, row["query"], labels[key])


def mldr(raw, reverse):
    def rows(split):
        with gzip.open(raw / f"mldr-v1.0-ru_{split}.jsonl.gz") as stream:
            for line in ordered(stream, reverse):
                yield json.loads(line)

    def split(name, count):
        queries = unique((identifier(r["query_id"]), mldr_query(r, reverse)) for r in rows(name))
        ids = ranked(queries, "mldr-query")
        if name == "dev":
            ids = ids[:count]
        require(len(ids) == count, f"unexpected MLDR {name} query count: {len(ids)}")
        return [queries[key] for key in ids]

    work, control = split("dev", 100), split("test", 200)
    positives = {j["id"] for q in work + control for j in q["judgments"] if j["grade"] > 0}
    # Scan twice so the usual build need not keep the entire uncompressed corpus in memory.
    ids = set(unique((identifier(r["docid"]), None) for r in rows("corpus")))
    selected = sample_ids(ids, positives, 1000, "mldr-fill")
    needed = set(selected)
    corpus = {
        identifier(r["docid"]): r["text"]
        for r in rows("corpus")
        if identifier(r["docid"]) in needed
    }
    docs = {("ru", doc): ("", corpus[doc]) for doc in selected}
    return Vault(docs, work, control, dict(positiveDocuments=len(positives)))
