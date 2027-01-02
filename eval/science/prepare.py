"""Build disposable science vaults. External data remain outside the checkout."""
import argparse
import collections
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile
from alignment import pdf_sample

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bench"))
from corpora import digest, require, scifact

FIXTURES = Path(__file__).resolve().parents[2] / "fixtures"
QASPER = 'https://qasper-dataset.s3.us-west-2.amazonaws.com/'
FILES = {
    'scifact_open.tar.gz': ('https://scifact.s3.us-west-2.amazonaws.com/scifact-open/latest/',
                             '8f4dc238b2eff422bab5c7918fcbddb6996b29d37cb887942ef6ee1a16fb3415'),
    'qasper-train-dev-v0.3.tgz': (QASPER, 'a28fdf966db827bcee3d873107d6b6669864fb7ca8fbf73a192f5e39191bdb5a'),
    'qasper-test-and-evaluator-v0.3.tgz': (QASPER, '72a52a41193e2838b8074f80ac074b94f956b84886c36a61c58a7df4171bdd72'),
    'data.tar.gz': ('https://scifact.s3-us-west-2.amazonaws.com/release/latest/',
                    '11c621288d41ac144d29b13b0f8503b3820b7d6e8b1f6ff24dff335c196d76be'),
}

# Independently readable development questions chosen by inspection before retrieval.
GLOBAL = set("""
a7d020120a a0543b4afd 2ea4347f19 ceb4bac1f6 d67c01d9b6 45be665a45
559c68802e 8dc707a0da ffde866b12 00050f7365 b2ecfd5480 45f7c03a68
b637d6393e ad08b215dc 31101dc993 e4a315e9c1 6263b2cba1 518dae6f93
596aede2b3 79f9468e01 28067da818 ffa7f91d64
""".split())


def hash_file(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def fetch(path, url, expected, offline):
    if not path.exists():
        require(not offline, f"Missing offline input {path}")
        tmp = path.with_suffix('.part')
        subprocess.run(["curl", "-fsSL", "--retry", "3", "-o", str(tmp), url], check=True)
        require(hash_file(tmp) == expected, f"Unexpected download for {path}")
        tmp.replace(path)
    require(hash_file(path) == expected, f"Changed input {path}")
    return path


def archive(root, name, offline):
    prefix, expected = FILES[name]
    return tarfile.open(fetch(root / name, prefix + name, expected, offline), 'r:gz')


def rank(key):
    return digest(f"20\0{key}".encode()), str(key)


def write_json(path, value):
    path.write_bytes((json.dumps(value, ensure_ascii=False, sort_keys=True) + '\n').encode())
    return hash_file(path)


def markdown(title, body):
    return f'---\ntitle: {json.dumps(title, ensure_ascii=False)}\n---\n{body}\n'


def units(s):
    return len(s.encode('utf-16-le')) // 2


def paper(key, article):
    body = article["abstract"]
    by_text = collections.defaultdict(list)
    blocks = {}

    def add(block, raw, prefix='', kind='paragraph'):
        nonlocal body
        if not raw:
            return
        body += '\n\n' + prefix
        start = units(body)
        body += raw
        blocks[block] = dict(id=block, kind=kind, start=start, end=start + units(raw))
        label = "FLOAT SELECTED: " + raw if kind in ('table', 'figure') else raw
        by_text[label.strip()].append(blocks[block])

    for s, section in enumerate(article["full_text"]):
        add(f"{s}.heading", section["section_name"], '## ', 'heading')
        for p, paragraph in enumerate(section["paragraphs"]):
            add(f"{s}.{p}", paragraph)
    for i, caption in enumerate(article['figures_and_tables']):
        text = caption['caption']
        add(f"caption.{i}", text, kind='table' if text.lower().startswith('table') else 'figure')

    rows = []
    for qa in article['qas']:
        answers = []
        for record in qa['answers']:
            answer = record['answer']
            evidence = [by_text[e.strip()] for e in answer['evidence']]
            answers.append(dict(id=record['annotation_id'], unanswerable=answer['unanswerable'],
                                blocks=[b[0] for b in evidence if len(b) == 1],
                                unresolved=sum(len(b) != 1 for b in evidence)))
        qid = qa['question_id']
        query = dict(id=qid, text=qa['question'], group=key, lang='en', answers=answers,
                     path=key + '.md', task='paper')
        rows.append(query)
        if qid[:10] in GLOBAL:
            rows.append(dict(query, task='global'))
    return markdown(article["title"], body), blocks, rows


def group_claims(claims, meta):
    """Connected components link rewrites, negations, source, citation and evidence."""
    groups = {c['id']: c['id'] for c in claims}
    seen = {}

    def root(i):
        while groups[i] != i:
            i = groups[i]
        return i

    for c in claims:
        i = c['id']
        m = meta[i]
        ids = [m['source_doc_id'], *m['cited_doc_ids'], *c['evidence']]
        for key in [*map(str, ids), normalize(c['claim'])]:
            a, b = root(i), root(seen.setdefault(key, i))
            groups[max(a, b)] = min(a, b)
    return {i: root(i) for i in groups}


def normalize(text):
    return ' '.join(re.findall(r'\w+', text.casefold()))


def paired_rows(rows):
    for q in rows:
        q['path'] = q['group'] + '.md'
        for a in q['answers']:
            a['unresolved'] += sum('page' not in b for b in a['blocks'])
    return rows


def sample(articles, limit=40):
    ids = set(sorted(articles, key=rank)[:limit])
    ids.update(k for k, article in articles.items()
               if any(q['question_id'][:10] in GLOBAL for q in article['qas']))
    return {k: articles[k] for k in sorted(ids, key=rank)}


def qasper(root, dest, split, offline, version):
    source = 'qasper-test-and-evaluator-v0.3.tgz' if split == 'test' else 'qasper-train-dev-v0.3.tgz'
    with archive(root, source, offline) as tar:
        articles = json.load(tar.extractfile(f'qasper-{split}-v0.3.json'))
    if version == "pdf":
        rows, audit = pdf_sample(root, dest, split, articles, FIXTURES / "science/arxiv.json",
                                 offline, rank, fetch, paper)
        return rows, dict(split=split, source=source,
                          alignment=write_json(dest.parent / "alignment.json", audit))
    if version == 'paired':
        twin = root / ('pdf-' + split)
        manifest = json.loads((twin / 'manifest.json').read_bytes())
        require(hash_file(twin / 'queries.json') == manifest["queries"] and
                hash_file(twin / 'alignment.json') == manifest["alignment"], "Changed PDF reference")
        audit = json.loads((twin / 'alignment.json').read_bytes())
        for key in articles:
            if key in audit and 'excluded' not in audit[key]:
                md, _, _ = paper(key, articles[key])
                (dest / (key + '.md')).write_bytes(md.encode())
        rows = paired_rows(json.loads((twin / 'queries.json').read_bytes()))
        return rows, dict(split=split, source=source, twin=hash_file(twin / 'manifest.json'))
    if version == 'sample':
        articles = sample(articles)
    rows, positions = [], {}
    for key in sorted(articles, key=rank):
        require(re.fullmatch(r'\d{4}\.\d{4,5}', key), "Unexpected arXiv identifier")
        md, blocks, queries = paper(key, articles[key])
        (dest / (key + '.md')).write_bytes(md.encode())
        rows.extend(queries)
        positions[key] = blocks
    return rows, dict(split=split, source=source,
                      positions=write_json(dest.parent / "positions.json", positions))


def claim_evidence(item, sentences):
    require(item['provenance'] in ('citation', 'pooling'), "Unknown provenance")
    require(item['label'] in ('SUPPORT', 'CONTRADICT'), "Unknown label")
    ranges = []
    for i in item['sentences']:
        require(isinstance(i, int) and 0 <= i < len(sentences), "Invalid highlight")
        if item['provenance'] == 'citation':
            start = units(' '.join(sentences[:i])) + int(i > 0)
            ranges.append((start, start + units(sentences[i])))
    return dict(provenance=item['provenance'], label=item['label'], ranges=ranges)


def overlaps(q, meta, old):
    """High-recall flags, not a claim of exhaustive semantic equivalence."""
    ids = {str(meta['source_doc_id']), *map(str, meta['cited_doc_ids']), *q['evidence']}
    exact, related, papers = [], [], []
    words = set(normalize(q['claim']).split())
    for record in old:
        if ids.intersection(x['id'] for x in record['judgments']):
            papers.append(record['id'])
        other = set(normalize(record['text']).split())
        if normalize(q['claim']) == normalize(record['text']):
            exact.append(record['id'])
        elif len(words & other) >= .65 * len(words | other):
            related.append(record['id'])
    return dict(exact=exact, related=related, papers=papers)


def legacy(root, offline):
    """Exact phase 1.4 selection and original SciFact claim IDs before BEIR packaging."""
    manifest = json.loads((FIXTURES / 'multilingual/checksums.json').read_bytes())
    spec = manifest['sources']['scifact']['files']['scifact.zip']
    fetch(root / 'scifact.zip', spec['url'], spec['sha256'], offline)
    old = scifact(root, False)
    queries = old.work + old.control
    # Compare against every cited paper from the previous 400 questions, including
    # citations without a positive relevance judgment in BEIR.
    selected = {q['id']: q for q in queries}
    with archive(root, 'data.tar.gz', offline) as tar:
        for split in ('train', 'dev'):
            for q in map(json.loads, tar.extractfile(f'data/claims_{split}.jsonl')):
                if str(q['id']) in selected:
                    selected[str(q['id'])]['judgments'].extend(
                        dict(id=str(i)) for i in q['cited_doc_ids'])
        original = {q['id']: q['claim'] for q in map(
            json.loads, tar.extractfile('data/claims_test.jsonl'))}
    return queries, original


def document_id(doc):
    key = doc['doc_id']
    require(isinstance(key, int) and key > 0 and doc['title'] and doc['abstract'],
            f"Bad document {key}")
    return str(key)


SIZES = dict(candidates=12236, extra=14236, expanded=25000, full=500000)


def distractors(ids, candidates, size):
    return set(sorted(set(ids) - set(candidates), key=rank)[:size - len(candidates)])


def write_claim_corpus(tar, dest, name, candidates):
    if name == 'candidates':
        docs = candidates.values()
    else:
        def corpus():
            yield from map(json.loads, tar.extractfile('data/corpus.jsonl'))
        docs = corpus()
        if name in ('extra', 'expanded'):
            # Select by ID alone. The hash order is independent of the pooling models.
            ids = {document_id(d) for d in docs}
            require(len(ids) == 500000 and ids.issuperset(candidates), "Invalid corpus")
            keep = distractors(ids, candidates, SIZES[name])
            docs = (d for d in corpus() if document_id(d) in candidates or document_id(d) in keep)
    count = 0
    for doc in docs:
        key = document_id(doc)
        if key in candidates:
            require(doc == candidates[key], f"Candidate mismatch {key}")
        with (dest / f'{key}.md').open('xb') as f:
            f.write(markdown(doc['title'], ' '.join(doc['abstract'])).encode())
        count += 1
    require(count == SIZES[name], "Missing documents")


def scifact_open(root, dest, name, offline):
    old, original = legacy(root, offline)
    with archive(root, 'scifact_open.tar.gz', offline) as tar:
        def rows(label):
            return map(json.loads, tar.extractfile(f'data/{label}.jsonl'))
        claims = sorted(rows('claims'), key=lambda c: rank(c['id']))
        meta = {r['id']: r for r in rows('claims_metadata')}
        require(len(meta) == len(claims) == 279 and meta.keys() == {c['id'] for c in claims},
                "Claims and metadata disagree")
        candidates = {document_id(d): d for d in rows('corpus_candidates')}
        require(len(candidates) == 12236, "Candidate count")
        write_claim_corpus(tar, dest, name, candidates)

    ru = json.loads((FIXTURES / 'science/ru.json').read_bytes())
    require(ru.keys() <= {str(c['id']) for c in claims if c['evidence']}, "Unpaired translation")
    groups = group_claims(claims, meta)
    audit = {c['id']: overlaps(c, meta[c['id']], old) for c in claims}
    seen = {groups[i] for i, overlap in audit.items() if any(overlap.values())}
    df = collections.Counter()
    for doc in candidates.values():
        df.update(set(normalize(doc['title'] + ' ' + ' '.join(doc['abstract'])).split()))

    queries = []
    for c in claims:
        i = c['id']
        group = groups[i]
        split = 'work' if group in seen or rank(group)[0][0] < 'c' else 'control'
        terms = [t for t in normalize(c['claim']).split() if len(t) >= 5 and 1 <= df[t] <= 5]
        evidence = {}
        for key, item in c['evidence'].items():
            require(key in candidates, f"Missing gold article {key}")
            evidence[key] = claim_evidence(item, candidates[key]['abstract'])
        row = dict(id=str(i), group=str(group), split=split, lang='en', task='claim',
                   text=c['claim'], rare=bool(terms), evidence=evidence)
        queries.append(row)
        if str(i) in ru:
            queries.append(dict(row, lang='ru', text=ru[str(i)]))
    return queries, dict(groups=len(set(groups.values())), exposedGroups=len(seen),
                         audit=write_json(dest.parent / "overlap.json", audit),
                         source="scifact_open.tar.gz", missingSources=0,
                         originalTestIds=sum(c['id'] in original for c in claims),
                         originalTestExact=sum(original.get(c['id']) == c['claim'] for c in claims))


def build(root, name, offline):
    target = root / name
    require(not target.exists(), f"Keep existing vault {target}. Choose a new root.")
    temp = root / (name + ".partial")
    dest = temp / "dataset"
    temp.mkdir()
    dest.mkdir()
    if name.startswith(('qasper-', 'pdf-', 'paired-', 'sample-')):
        queries, metadata = qasper(root, dest, name.split('-')[1], offline, name.split('-')[0])
    else:
        queries, metadata = scifact_open(root, dest, name, offline)
    require(len(queries) == len({(q['task'], q['lang'], q['id']) for q in queries}), "Duplicate query")
    paths = sorted(dest.iterdir())
    docs = ''.join(f"{p.name}\t{hash_file(p)}\n" for p in paths).encode()
    manifest = dict(name=name, seed=20, docs=len(paths), files=digest(docs),
                    queries=write_json(temp / 'queries.json', queries), **metadata)
    write_json(temp / 'manifest.json', manifest)
    temp.rename(target)
    print(json.dumps(manifest, ensure_ascii=False))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root', type=Path)
    parser.add_argument('name', choices=['sample-dev', 'paired-dev', 'paired-test', 'pdf-dev', 'pdf-test', 'qasper-dev', 'qasper-train', 'qasper-test',
                                         *SIZES])
    parser.add_argument('--offline', action='store_true')
    args = parser.parse_args()
    args.root.mkdir(parents=True, exist_ok=True)
    build(args.root, args.name, args.offline)
