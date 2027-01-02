"""Measure PDF extraction separately from retrieval. Never writes page text."""
import argparse
import collections
import json
from pathlib import Path
import subprocess
from alignment import normalize_page, shingles
from prepare import FIXTURES, hash_file, rank, require


def compare_extraction(body, blocks, pages):
    source = body.encode('utf-16-le')
    actual = [normalize_page(p['text']) for p in pages]
    survived = []
    for b in blocks:
        text = source[b['start'] * 2:b['end'] * 2].decode('utf-16-le')
        tokens = shingles(normalize_page(text))
        page = actual[b['page'] - 1]
        survived.append(bool(tokens) and sum(t in page for t in tokens) >= .7 * len(tokens))
    return survived


EXTRACT = """
import {readFileSync} from "node:fs";
import {extractPdf} from "./src/content/pdf.ts";
const {pages} = await extractPdf(readFileSync(process.argv[1]), new AbortController().signal);
console.log(JSON.stringify(pages));
"""


def diagnose(root, split):
    pdf = root / ('pdf-' + split)
    md = root / ('paired-' + split)
    records = json.loads((FIXTURES / 'science/arxiv.json').read_bytes())
    audit = json.loads((pdf / 'alignment.json').read_bytes())
    refs = collections.defaultdict(dict)
    for q in json.loads((pdf / 'queries.json').read_bytes()):
        for a in q['answers']:
            for b in a['blocks']:
                refs[q['group']][b['id']] = b
    outcomes = {}
    sample = collections.defaultdict(list)
    for key, info in audit.items():
        if 'excluded' in info:
            continue
        path = pdf / 'dataset' / (key + '.pdf')
        require(hash_file(path) == records[key]['sha256'], f'Changed PDF {key}')
        raw = subprocess.check_output(['node', '--import', 'tsx', '--input-type=module',
                                       '-e', EXTRACT, str(path)])
        pages = json.loads(raw)
        require(len(pages) == info['pages'], f"Page count mismatch {key}")
        body = (md / 'dataset' / (key + '.md')).read_bytes().decode().split('\n---\n', 1)[1]
        blocks = []
        for name, block in refs[key].items():
            ref = info['blocks'][name]
            if 'page' in block:
                blocks.append(block)
            if 'candidate' in ref:
                sample[ref.get('reason', 'accepted')].append((key, name, ref['candidate']))
        values = compare_extraction(body, blocks, pages)
        outcomes[key] = dict(pages=len(pages), ocr=sum(p['ocr'] for p in pages),
                             mapped=len(values), survived=sum(values),
                             missing=[b['id'] for b, ok in zip(blocks, values) if not ok])
    def order(row):
        return rank(row[0] + '\0' + row[1])
    return dict(papers=outcomes, accepted=sorted(sample['accepted'], key=order)[:12],
                ambiguous=sorted(sample['ambiguous'], key=order)[:3])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root', type=Path)
    parser.add_argument('split', choices=['dev', 'test'])
    args = parser.parse_args()
    print(json.dumps(diagnose(args.root, args.split), indent=2))
