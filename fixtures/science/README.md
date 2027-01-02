# Scientific retrieval

Use disposable space outside a personal vault. The checkout needs npm dependencies, local E5 q8 (e.g. from `npm run eval:quality`), Python 3.10+, curl and, for PDF alignment, Poppler's `pdftotext`. All downloads are public. The runner disables model fetches and removes vault and model overrides. Keep the notes, PDF files, judgments and detailed results local.

```bash
root="$(mktemp -d)"
for set in candidates expanded qasper-dev pdf-dev; do
  python3 -B eval/science/prepare.py "$root" "$set"
  node --import tsx eval/science.ts "$root/$set" "$root/$set-work" work
  python3 -B eval/science/report.py "$root/$set" "$root/$set-work/hybrid.json" \
    --baseline "$root/$set-work/semantic.json"
done
npm test -- test/science.test.ts
```

Preparation accepts `--offline` with the verified archives and raw PDFs already present in `$root`. Use a fresh target and result directory every time. A failed preparation leaves a `.partial` directory. Preserve it for diagnosis or move it aside before retrying. Markdown indexes use the same validated cache as [the multilingual suite](../multilingual/README.md). PDF runs force a rebuild. A run writes a separate file for each completed mode. Add mode names after `work` to restrict the run. The default order is fulltext, semantic, hybrid. The runner uses production `search` with anchors, a 300-character snippet and a ten-document limit. It invalidates the answer cache between requests. Results include source and weight fingerprints, per-query ranks, locations, scores and elapsed time.

When testing changes to query processing alone on Markdown or PDF, keep a copy of the closed index. The explicit `--replay` path verifies the weights, manifest, SQLite file digest and generation. It records both the previous implementation and the new one. The index timing belongs to the original build. For Markdown, the run record contains both the logical row digest and the physical database digest. Rebuild whenever the experiment changes extraction or indexing.

```bash
cp -R "$root/pdf-dev" "$root/pdf-dev-replay"
node --import tsx eval/science.ts "$root/pdf-dev-replay" "$root/replay-work" work \
  --replay="$root/pdf-dev-work/run.json"
python3 -B eval/science/report.py "$root/pdf-dev" "$root/replay-work/hybrid.json" \
  --baseline "$root/pdf-dev-work/hybrid.json"
```

After freezing the finalist, use `control` with the two existing SciFact-Open vaults or prepare `qasper-test` and `pdf-test` and pass their directories. `qasper-train` is available for additional work. To attempt the complete 500,000-abstract run, replace both occurrences of the vault name with `full` as follows.

```bash
python3 -B eval/science/prepare.py "$root" full
node --import tsx eval/science.ts "$root/full" "$root/full-work" work hybrid
```

For a nested extension, close all benchmark clients and use a validated candidate index and a fresh larger vault. The explicit `--extend` path copies the checkpointed database, calls product incremental indexing, rechecks all note and vector counts and records the result. It keeps existing candidate row IDs ahead of the added rows. Compare runs using the same build order for deterministic tie resolution. Omit the flag for subsequent runs against the now-built index.

```bash
python3 -B eval/science/prepare.py "$root" extra --offline
node --import tsx eval/science.ts "$root/extra" "$root/extra-work" work --extend
```

## QASPER

[Dasigi et al.](https://aclanthology.org/2021.naacl-main.365/) released [QASPER](https://huggingface.co/datasets/allenai/qasper) under CC BY 4.0. Use the original v0.3 archives pinned in [prepare.py](../../eval/science/prepare.py). The official train, dev and test files contain 888/281/416 distinct papers and 2,593/1,005/1,451 questions respectively. The same generic question can refer to unrelated facts in different papers. Group by arXiv ID. The indexed Markdown consists of the original title, abstract, section names, paragraphs and figure/table captions. Stable zero-based section.paragraph IDs and UTF-16 body offsets live in `positions.json`. Questions and alternatives, including annotation IDs and unresolved counts, stay in `queries.json`. An ambiguous block or missing block disqualifies that annotation. Never shorten a required set or union alternatives.

The principal task uses exact-file scope. For a smaller diagnostic, `sample-dev` takes the first 40 development papers by hash and every paper associated with the selected standalone questions. Report it separately from the entire development split. Once `pdf-dev` or `pdf-test` exists, `paired-dev` or `paired-test` builds exactly those papers as Markdown. Its scoring retains only the fully page-mapped alternatives used by the PDF measurement. This gives comparable denominators for fragment and page diagnostics. We also selected 22 standalone dev questions by reading the wording before search. These are stored as unique question ID prefixes in `GLOBAL`. We score the known source for discovery and its evidence separately. Other source hits lack judgments. Unanswerable questions remain in their own slice. A question with no fully mapped answer is excluded from evidence rates. Table and figure scores measure caption or page retrieval only. Mark a question multi-block only when every valid alternative requires multiple blocks.

For Markdown, a primary anchor must intersect at least half the gold block or 80 UTF-16 units, whichever is smaller. `evidence1` measures at least one such match on the first result, `complete1` requires all the blocks of some acceptable answer. `completeAny` allows all visible anchors on the returned paper. These are navigation locations, independent of snippet truncation. For PDF, the analogous measures use physical pages. `page10` tests the primary jump on the correct document anywhere in the top ten. `pageAny` also allows secondary anchors. `nearby1` counts only inexact adjacent jumps. `conditional1` restricts the denominator to correct first files. None of these metrics verifies a viewer's state.

### PDF reference

Select the first 40 dev papers and 16 test papers by lowercase SHA-256 of UTF-8 `20<NUL>id`, breaking ties by ID. The [manifest](arxiv.json) pins the version and PDF bytes from [arXiv](https://arxiv.org/). Download sequentially with three seconds between papers. Respect [arXiv terms](https://info.arxiv.org/help/api/tou.html) and the license for each paper. Only source links and checksums are distributed here. QASPER does not supply revision numbers. Reject papers with multiple versions in this snapshot. Require a v1 identifier, normalized first-page title and at least 75% body shingle coverage. A title mismatch excludes 1706.08198 even though the difference looks like a spelling error.

[alignment.py](../../eval/science/alignment.py) uses Poppler independently of the product. Drop S2ORC placeholders, case fold and keep alphanumeric characters after NFKD. Compare distinct strings of 18 characters every seven positions with each physical page. A mapped block needs at least four strings, at least 70% coverage on the winning page and at most 10% on any other. `alignment.json` retains per-block exclusions. The accepted reference depends on the Poppler version. Verify its digest before comparing two runs.

## SciFact-Open

[Wadden et al.](https://aclanthology.org/2022.findings-emnlp.347/) provide [data and annotation provenance](https://github.com/dwadden/scifact-open/blob/main/doc/data.md). The [original SciFact terms](https://github.com/allenai/scifact/blob/master/LICENSE.md) distinguish claims and annotations (CC BY 4.0) from S2ORC abstracts (ODC-By 1.0). Consult the respective sources for reuse. Each abstract is one Markdown document named by its S2ORC ID. The official candidates comprise 12,236 documents. The 14,236-document `extra` and 25,000-document `expanded` runs add 2,000 and 12,764 independent distractors respectively using the same hash order as QASPER over all remaining corpus IDs. Pool selection changes the difficulty. Report scales separately.

All 279 claims reuse the original SciFact test texts. The [1.4 fixture](../multilingual/README.md) instead scored 100 train and 300 development claims. `overlap.json` flags matching text, token-set Jaccard at least 0.65 (including many negations), and overlap between available source, cited or evidence IDs and the older cited or judged papers. The original release lacks citing-paper IDs. This screen cannot rule out every paraphrase. Connect claims transitively by source, cited or evidence ID or normalized claim. The lowest numeric claim ID names each group. Keep groups with overlap in work. Of the remainder, hashes starting with c through f go to control. These are retrieval splits within the published data, never official fact-verification scores.

[Russian queries](ru.json) are Codex translations of 23 claims selected for polarity, quantities, units and abbreviations. A second Codex agent reviewed each pair against the original before scoring. Claim 29 uses a gender-neutral expression after review. The examples include deliberately false claims. Evaluate RU→EN separately, compare with the same English IDs, and keep each pair in one group. The rare-term slice uses at least one English alphanumeric term of length five or more in one to five candidate documents.

Support and contradiction both count as relevant. Report Recall@10 separately by label and provenance with the applicable gold subset as denominator for each question. Only expert citation highlights enter `manual`, a primary-anchor intersection with any annotated sentence on the retrieved sources. Model-predicted pooling highlights carry no location credit. Report claims without known positives separately. Returned unjudged positions receive zero gain, and their count is reported alongside the returned count. Empty responses stay in the denominator. The paired comparison draws 2,000 bootstrap samples of intact groups with replacement, seed 20, and reports query-weighted percentile intervals and IDs with gains or losses.

## Extraction audit

With both `paired-dev` and `pdf-dev` prepared, run `python3 -B eval/science/diagnose.py "$root" dev` from the engine checkout. This calls the product extractor and checks how many mapped evidence blocks still have 70% shingle coverage on the annotated page. It emits counts, missed IDs and an audit sample, without saving page text. The sampling key is `20<NUL>paper<NUL>block`. For visual review use `pdftoppm -scale-to 1024 -f N -l N -singlefile -png ARTICLE.pdf page` on the listed physical page and its neighbours. Compare with the corresponding paragraph in the original article. Ambiguous blocks stay excluded even if visually interpretable.
