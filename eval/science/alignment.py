"""Poppler reference. This module has no dependency on OHS or its PDF parser."""
import json
import re
import shutil
import subprocess
import time
import unicodedata


def normalize_page(text):
    text = re.sub(r'\b(?:BIBREF|TABREF|FIGREF|INLINEFORM|DISPLAYFORM)\d+\b', '', text)
    return ''.join(c for c in unicodedata.normalize("NFKD", text).casefold() if c.isalnum())


def shingles(text):
    return {text[i:i + 18] for i in range(0, len(text) - 17, 7)}


def match(paragraph, pages):
    """Only accept substantial unique matches away from page breaks."""
    tokens = shingles(normalize_page(paragraph))
    if len(tokens) < 4:
        return dict(reason="short")
    scores = [sum(t in page for t in tokens) / len(tokens) for page in pages]
    best, second = sorted(scores + [0], reverse=True)[:2]
    page = scores.index(best) + 1
    entry = dict(score=round(best, 4), runnerUp=round(second, 4), candidate=page)
    if second > .10:
        return dict(entry, reason="ambiguous")
    if best < .70:
        return dict(entry, reason="weak")
    return dict(entry, page=page)


def align(article, key, md, blocks, pdf):
    raw = subprocess.check_output(['pdftotext', '-enc', 'UTF-8', str(pdf), '-']).decode()
    pages = [normalize_page(s) for s in raw.removesuffix('\f').split('\f')]
    if not re.search(r'arXiv:\s*' + re.escape(key) + r'v1\b', raw, re.I):
        return dict(excluded="identifier")
    if normalize_page(article['title']) not in pages[0]:
        return dict(excluded="title")
    body = md.split('\n---\n', 1)[1].encode('utf-16-le')
    alignments = {}
    all_tokens = set()
    for block, item in blocks.items():
        text = body[item['start'] * 2:item['end'] * 2].decode('utf-16-le')
        result = match(text, pages)
        alignments[block] = result
        if 'page' in result:
            item['page'] = result['page']
        if item['kind'] == 'paragraph':
            all_tokens.update(shingles(normalize_page(text)))
    coverage = sum(any(t in p for p in pages) for t in all_tokens) / max(1, len(all_tokens))
    if coverage < .75:
        return dict(excluded="body", coverage=coverage)
    return dict(pages=len(pages), coverage=coverage, blocks=alignments)


def pdf_sample(root, dest, split, articles, fixture, offline, rank, fetch, paper):
    raw = root / 'rawpdf'
    raw.mkdir(exist_ok=True)
    records = json.loads(fixture.read_bytes())
    audit, queries = {}, []
    for key in sorted(articles, key=rank)[:40 if split == 'dev' else 16]:
        assert re.fullmatch(r'\d{4}\.\d{4,5}', key)
        record = records[key]
        if record['version'] != 1:
            audit[key] = dict(excluded="multiple versions")
            continue
        path = raw / f'{key}.pdf'
        if not path.exists() and not offline:
            time.sleep(3)
        fetch(path, f'https://arxiv.org/pdf/{key}v1', record['sha256'], offline)
        article = articles[key]
        md, blocks, rows = paper(key, article)
        audit[key] = align(article, key, md, blocks, path)
        if 'excluded' not in audit[key]:
            shutil.copyfile(path, dest / path.name)
            queries.extend(dict(q, path=path.name) for q in rows)
    return queries, audit
