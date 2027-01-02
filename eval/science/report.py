"""Summarize one product run and compare a second on the same questions."""
import argparse
import collections
import hashlib
import json
from pathlib import Path
import random


def slices(q):
    prefix = f"{q['task']}-{q['lang']}"
    if q['task'] == 'claim':
        if not q['evidence']:
            yield prefix + '-unjudged'
            return
        yield prefix
        if q['rare']:
            yield prefix + '-rare'
        if len(q['evidence']) > 1:
            yield prefix + '-multi'
        return
    pdf = q['path'].endswith('.pdf')
    answers = [a['blocks'] for a in q['answers'] if a['blocks'] and not a['unanswerable']
               and not a['unresolved'] and (not pdf or all('page' in b for b in a['blocks']))]
    if not answers:
        yield prefix + ('-unanswerable' if all(a['unanswerable'] for a in q['answers']) else '-unresolved')
        return
    yield prefix
    if all(len(a) > 1 for a in answers):
        yield prefix + '-multi'
    if pdf and all(len({b['page'] for b in a}) > 1 for a in answers):
        yield prefix + '-multipage'
    for kind in ('table', 'figure'):
        if any(b['kind'] == kind for a in answers for b in a):
            yield prefix + '-' + kind


def compare(before, after, key):
    """Paired bootstrap over intact groups, weighting individual questions equally."""
    groups = collections.defaultdict(list)
    gains, losses = [], []
    if len(before) != len(after):
        raise ValueError('Missing paired observation')
    for x, y in zip(before, after):
        if (x['id'], x['group']) != (y['id'], y['group']):
            raise ValueError('Unpaired observations')
        delta = y['metrics'][key] - x['metrics'][key]
        groups[x['group']].append(delta)
        if delta:
            (gains if delta > 0 else losses).append(x['id'])
    values = [(sum(v), len(v)) for _, v in sorted(groups.items())]
    rng = random.Random(20)
    draws = []
    for _ in range(2000):
        sample = rng.choices(values, k=len(values))
        draws.append(sum(x for x, _ in sample) / sum(n for _, n in sample))
    draws.sort()
    return dict(n=len(before), groups=len(values), delta=sum(x for x, _ in values) / len(before),
                interval=[draws[49], draws[1949]], gains=gains, losses=losses)


def summarize(rows):
    by_metric = collections.defaultdict(list)
    for row in rows:
        for key, n in row['metrics'].items():
            by_metric[key].append(n)
    return {k: dict(n=len(v), total=sum(v), mean=sum(v) / len(v)) for k, v in by_metric.items()}


def load(path, manifest, queries):
    data = json.loads(path.read_bytes())
    selection = [q for q in queries if q.get('split', data['split']) == data['split']]
    if data['manifest'] != manifest or len(selection) != len(data['rows']):
        raise ValueError("Wrong manifest or incomplete run")
    parts = collections.defaultdict(list)
    paired = {q['id'] for q in selection if q['lang'] == 'ru'}
    for q, row in zip(selection, data['rows']):
        if any(q[k] != row[k] for k in ('id', 'task', 'group', 'lang')):
            raise ValueError("Changed query order")
        for label in slices(q):
            parts[label].append(row)
        if q['id'] in paired and q['lang'] == 'en':
            parts['claim-en-paired'].append(row)
    return parts


def report(vault, path, baseline=None):
    raw = (vault / 'manifest.json').read_bytes()
    queries = (vault / 'queries.json').read_bytes()
    if hashlib.sha256(queries).hexdigest() != json.loads(raw)['queries']:
        raise ValueError("Changed queries")
    args = hashlib.sha256(raw).hexdigest(), json.loads(queries)
    parts = load(path, *args)
    result = dict(slices={k: summarize(v) for k, v in parts.items()})
    if 'claim-ru' in parts:
        result['translation'] = compare(parts['claim-en-paired'], parts['claim-ru'], 'ndcg10')
    if baseline:
        old = load(baseline, *args)
        if parts.keys() != old.keys():
            raise ValueError("Incompatible benchmark splits")
        result['paired'] = {}
        for label, rows in parts.items():
            if label.count('-') != 1:
                continue
            keys = ('ndcg10', 'hit1', 'recall10') if label.startswith('claim') else (
                'page1' if 'page1' in rows[0]['metrics'] else 'evidence1', 'completeAny')
            result['paired'][label] = {k: compare(old[label], rows, k) for k in keys}
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('vault', type=Path)
    parser.add_argument('run', type=Path)
    parser.add_argument('--baseline', type=Path)
    args = parser.parse_args()
    print(json.dumps(report(args.vault, args.run, args.baseline), indent=2))
