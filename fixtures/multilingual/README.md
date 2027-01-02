# Multilingual Markdown

Five local vaults measure retrieval over 26,663 Markdown notes. The working split contains 700 queries. The 900 control queries were opened for the [phase 1.4 comparison](../../eval/phase-14.md). XQuAD pairs translations separately. Scores are comparable within a vault and split.

| Vault         |    Notes |      Work | Held out | Source and terms                                                                                                                                                                                                                                            |
| ------------- | -------: | --------: | -------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MIRACL        |   20,000 |       500 |      400 | [MTEB hard negatives, dev](https://huggingface.co/datasets/mteb/MIRACLRetrievalHardNegatives/tree/d7d94fa4b946cec4a27c84653aa0cf6b33f74a3c), CC BY-SA 4.0                                                                                                   |
| SciFact       |    5,183 |       100 |      300 | [BEIR archive and checksum](https://github.com/beir-cellar/beir/blob/ef83d29307061c65d04b035b4f4e7c18bd8374af/README.md#L358), [CC BY 4.0 for claims and labels, ODC-By 1.0 for S2ORC abstracts](https://github.com/allenai/scifact/blob/master/LICENSE.md) |
| MLDR-RU       |    1,000 |       100 |      200 | [Russian corpus, dev and test](https://huggingface.co/datasets/Shitao/MLDR/tree/d67138e705d963e346253a80e59676ddb418810a/mldr-v1.0-ru), MIT per dataset card                                                                                                |
| XQuAD EN / RU | 240 each | 240 pairs |        — | [DeepMind parallel contexts](https://github.com/google-deepmind/xquad/tree/7d30520c717524000f0d9d2f9c10a069acd9d285), CC BY-SA 4.0                                                                                                                          |

## Files

[checksums.json](checksums.json) pins URLs, snapshot revisions, byte counts, SHA-256 digests and usage terms. The default cache is `fixtures/multilingual/data/`. Set `--root DIR` to use a dedicated directory elsewhere.

- `raw/` holds 18 data files. Initial download totals 490,410,146 bytes including 289,819,177 for MIRACL, 2,816,079 for SciFact, 195,269,139 for MLDR and 2,505,751 for XQuAD. The three working sets need 487,904,395 bytes. Model weights and isolated tooling are additional downloads.
- Each vault contains `dataset/` with flat Markdown files and the OHS database. Siblings include `documents.json` (source, language, original ID and path), `golden-set.json` (working queries or translation pairs with original judgments), `control.json`, `manifest.json` and the local build record `index.json`. Only the explicit `control` run passes the held-out file to the search worker. Integrity checks cover both splits.
- `runs/` contains dated runs. An explicit `--out DIR` must name a new directory. `environment.json` records the Git commit, committed source tree, working copy status, implementation and benchmark fingerprints, toolchain, hardware and arguments. Only a completed run has `report.json`. Detailed JSON includes external text and judgments. Keep raw inputs, generated files, databases and detailed runs local.

## Prepare the dataset

Use a Git checkout, the project Node version, npm, Python 3.9+ and [uv](https://docs.astral.sh/uv/). For Parquet, uv runs Python 3.13 with PyArrow 21.0.0 outside OHS. An active virtual environment with that PyArrow version also works. The other sets and existing cache checks use the Python standard library. The runner downloads data files only from the pinned snapshots.

```bash
npm ci
npm run eval:bench -- prepare
npm run eval:bench -- check --offline
npm run eval:bench -- prepare --reverse --offline
```

Preparation is automatic on a cache miss. The last command reverses input iteration, rebuilds in scratch space and checks all output hashes. Existing vaults are preserved. A mismatch fails the run. To recover, move the affected cache entry aside and prepare again. The Markdown digest hashes UTF-8 lines `filename<TAB>sha256<LF>` sorted by filename bytes. The parser must extract the exact title and body from every note.

## Run the eval

```bash
npm run eval:bench -- quick
npm run eval:bench -- work --out fixtures/multilingual/data/work --json
npm run eval:bench -- quick --set miracl --mode rerank
npm run eval:bench -- xquad
npm run eval:bench -- compare --factor mode \
  --before fixtures/multilingual/data/work/miracl-mixed-semantic.json \
  --after fixtures/multilingual/data/work/miracl-mixed-hybrid.json
```

`quick` keeps the entire index and takes the first 20 work queries per language per set. It adds `rerank` (hybrid with GTE) and `title` (MIRACL and SciFact) to the three `work` modes `fulltext`, `semantic` and `hybrid`. Use `--set miracl|scifact|mldr` or `--mode` to narrow a run. `xquad` runs semantic and hybrid in four directions. File names use the **target vault first**, then query language and mode. Use `npm run eval:bench -- control` to reproduce the historical held-out comparison. Keep these questions out of tuning.

The runner uses local E5 and GTE with separate OHS state, strips personal vault settings and cloud model overrides, and shares the normal model file cache. The first run may download weights. `--offline` requires cached inputs, tooling and models and disables model fetches in workers, including the GPU process. `--json` prints the summary to stdout. Failures, missing queries, empty vector stages, fallback logits and mixed reranker devices invalidate runs.

## Reproduce the baseline

```bash
npm run eval:bench -- index
npm run eval:bench -- quick --offline
npm run eval:bench -- load --set miracl --offline
npm run eval:bench -- load --set scifact --offline
npm run eval:bench -- load --set mldr --offline
npm run eval:bench -- probes
node eval/long-documents.mjs --vectors 100128 --docs 256 --runs 3 --seed 2873 .
```

Each run captures a private copy of the engine and benchmark inputs, including uncommitted and new source files. Ranking runs execute this snapshot with tsx. `load` and `probes` compile it once before timing and run both the API and CLI from the same build. Existing CLI output in `dist` is ignored.

A fresh root measures the first full build. On the baseline host, the five initial builds took 36 min 14 s in total, producing 150,173 vectors in 301.4 MiB of checkpointed SQLite files. An offline quick repeat took 135 s. Reuse requires matching manifest, local embedding weights and tokenizer, indexer fingerprint (including lockfile, platform and Node), settings and database generation. Each reuse checks file hashes, counts, model, ordered note metadata, chunk coordinates and exact embedding bytes. Query-only changes, including ranking and retrieval SQL, keep the same index key. Changes to shared code, the parser, chunker, embeddings or schema invalidate it. Compatible older records are upgraded after all reuse checks. The initial cost remains in `index.json`.

`load` uses working questions from the selected vault and runs hybrid twice, with 300-character snippets and anchors off then on. Separate processes time database open, first search, five warm-ups, 100 searches with answer-cache invalidation and 100 immediate repeats. MIRACL cycles RU, EN, FI and JA. A fresh CLI process handles each of the first four mixed queries or three monolingual queries. The entire JSON result must match the API, including individual scores, with semantic evidence in each response. Offline E5 may use a cached tokenizer configuration after a blocked refresh. Only that specific warning is accepted and recorded as `cacheWarning` after model verification. Other CLI diagnostics fail the run. Query IDs, timings, response sizes and repeat checks are recorded. Medians use the mean of the two central values for even counts. The p95 is the nearest rank for at least 100 observations.

The update test copies a checkpointed database and all notes, synchronizes file timestamps outside the timed interval, then deletes the first two paths in byte order, edits the next two and copies the following two under new names. It compares with a clean build of that same modified vault, checking document and vector digests, BM25 and trigram term counts and the edited postings. The original vault stays unchanged. `probes` uses temporary fixtures, a built CLI and cached E5. The final command runs the original synthetic vector accuracy check.

The optional MIRACL extensions share the same labels and preserve exact document-list prefixes. Run `npm run eval:bench -- prepare --set miracl --size 50000` or use `100000`. Replace `prepare` with `check`, `index` or `load` as needed. The baseline verifies both extensions without indexing them.

## Query categories

All selection uses the lowercase SHA-256 hex of UTF-8 `ohs-1.3-v1<NUL>purpose<NUL>key` with original ID bytes as the tiebreaker. Numeric IDs become strings. Paths use `d-<hash>.md` with purpose `<source>-doc` and key `language<NUL>id`. Each document has a JSON-quoted YAML title, an empty title where absent, and the original body with one leading BOM removed, LF line endings and exactly one final LF.

- **MIRACL** searches 5,000 passages per language in one catalog without language hints. Rank positive queries by `miracl-query` on language and ID separated by NUL, deduplicate NFC text with collapsed whitespace and keep original query strings. Take work first, then control excluding relevant articles already in work (ID before `#`). Keep all positives and available judged zeros across both splits. Fill by `miracl-fill` with the same language prefix. All 129 duplicate bodies retain distinct IDs.
- **SciFact** uses all titles and abstracts. Select the first 100 labeled train queries by `scifact-query` on ID and keep all 300 test queries. Evidence can support or refute a claim.
- **MLDR** ranks dev IDs by `mldr-query`, takes 100, keeps all 200 test questions and includes the 300 positive documents. Fill by `mldr-fill` on ID. One full document is one note. Preserve seven explicit negative passages per query as zeros.
- **XQuAD** aligns 240 paragraph pairs by their sets of 1,190 common question IDs. The smallest ID identifies the paragraph. The minimum `xquad-query` hash selects one question per pair. Only contexts enter the notes. All five independent input, selected-ID and output checksums matched.

| MIRACL | Work | Held out | Excluded by article | Positive IDs | Unavailable zero judgments | Required IDs |
| ------ | ---: | -------: | ------------------: | -----------: | -------------------------: | -----------: |
| RU     |  200 |      100 |                   7 |          865 |                469 / 2,292 |        2,682 |
| EN     |  100 |      100 |                   1 |          595 |                233 / 1,508 |        1,867 |
| FI     |  100 |      100 |                   4 |          370 |                231 / 1,461 |        1,593 |
| JA     |  100 |      100 |                   1 |          423 |                216 / 1,554 |        1,752 |

## Measured baseline

The engine is the merge of [#115](https://github.com/flowing-abyss/obsidian-hybrid-search/pull/115) at `0319b6988da2e50006e121eb26382f1e4315d831`. Its [CI passed](https://github.com/flowing-abyss/obsidian-hybrid-search/actions/runs/53223866257). The benchmark revision is `6baa42ad89e65fdd68358018400e2552173eb95d`. Both use source tree `8e70c3ae5a2639a438b028a4b5fe96c5727620c9`.

Scores use linear gain `grade / log2(rank + 1)`, one-based ranks, and the ideal ordering of all known positives at the same cutoff. MRR and Hit use the first positive. Recall divides by all known positives. Empty responses contribute zero and stay in the query count. Unjudged hits score zero with unknown relevance. Unjudged and other-language shares use returned documents as the denominator (zero when none were returned). MIRACL averages each metric equally across its four languages.

A revision combines the Git commit with a SHA-256 digest of paths and contents under `src/`, the package manifest, lockfile and TypeScript configuration. To compare local ranking edits, run the same command with different `--out` directories before and after the edit, then use `compare --factor revision`. No intermediate commit is needed. The evaluator and corpus pins have their own digest and must stay fixed. Results from before fingerprinting remain historical measurements. Rerun a pair to compare it with the current tool.

Keep the same manifest, index key, model files, parameters, working split and query IDs. Use `--factor mode` for the same revision or `--factor queryLang` for XQuAD on one target. The comparator recomputes scores and checks labels, input text except for translated pairs, and paths. `comparison.json` records every query with both top tens, signed nDCG@10 delta, and counts improved, regressed, unchanged and reordered. The 95% interval uses 10,000 paired bootstrap draws with replacement, stratified by language and averaged equally. Query order is canonical, the Park–Miller generator uses multiplier 48271 and seed 1301, and bounds are the nearest-rank 2.5th and 97.5th percentiles.

The offline quick repeat reused all three working indexes. All 580 ordered top tens, including reranked results, matched the first pass. Their 360 overlapping lists matched the working runs. Both XQuAD runs agreed on all 1,920 rankings. A second implementation checked graded nDCG and recall against the per-query output.

[Aggregates at full precision](baseline.json) include all metrics, paired intervals, model fingerprints and resource costs. Per-query text, labels and rankings remain in the local runs.

### Working queries · nDCG@10

Unjudged and other-language shares refer to hybrid results. Empty fulltext is a share of queries.

| Set         |   n | Fulltext | Semantic | Hybrid | Hybrid R@10 | Unjudged | Other language | Empty fulltext |
| ----------- | --: | -------: | -------: | -----: | ----------: | -------: | -------------: | -------------: |
| MIRACL RU   | 200 |   0.5573 |   0.8156 | 0.6963 |      0.8970 |   22.15% |          0.10% |          0.00% |
| MIRACL EN   | 100 |   0.6600 |   0.8201 | 0.7780 |      0.9296 |   21.10% |          0.30% |          0.00% |
| MIRACL FI   | 100 |   0.6700 |   0.8706 | 0.7816 |      0.9442 |   32.50% |          1.40% |          0.00% |
| MIRACL JA   | 100 |   0.0261 |   0.8318 | 0.8106 |      0.9663 |   27.00% |          0.00% |         93.00% |
| MIRACL mean | 500 |   0.4784 |   0.8345 | 0.7666 |      0.9343 |   25.69% |          0.45% |         23.25% |
| SciFact EN  | 100 |   0.6715 |   0.6766 | 0.6956 |      0.7892 |   91.30% |              — |          0.00% |
| MLDR RU     | 100 |   0.8027 |   0.7838 | 0.8257 |      0.9300 |   90.70% |              — |          0.00% |

### Quick slice · nDCG@10

| Set         |   n | Fulltext | Semantic | Hybrid | Rerank |  Title |
| ----------- | --: | -------: | -------: | -----: | -----: | -----: |
| MIRACL RU   |  20 |   0.6528 |   0.7745 | 0.7193 | 0.8038 | 0.3937 |
| MIRACL EN   |  20 |   0.6319 |   0.8162 | 0.7966 | 0.8113 | 0.3236 |
| MIRACL FI   |  20 |   0.6810 |   0.8824 | 0.8069 | 0.8692 | 0.4342 |
| MIRACL JA   |  20 |   0.0244 |   0.8395 | 0.8371 | 0.8817 | 0.6007 |
| MIRACL mean |  80 |   0.4975 |   0.8281 | 0.7900 | 0.8415 | 0.4380 |
| SciFact EN  |  20 |   0.5406 |   0.6430 | 0.6095 | 0.6290 | 0.2952 |
| MLDR RU     |  20 |   0.8781 |   0.9366 | 0.9531 | 0.9815 |      — |

### Paired changes in nDCG@10

| Set     |            Change |             Delta [95% CI] | Better | Worse | Tied | Top 10 changed |
| ------- | ----------------: | -------------------------: | -----: | ----: | ---: | -------------: |
| MIRACL  | semantic → hybrid | -0.0679 [-0.0861, -0.0500] |     99 |   241 |  160 |            482 |
| SciFact | semantic → hybrid | +0.0190 [-0.0178, +0.0580] |     19 |    14 |   67 |            100 |
| MLDR    | semantic → hybrid | +0.0419 [+0.0063, +0.0773] |     15 |     5 |   80 |            100 |
| MIRACL  | fulltext → hybrid | +0.2882 [+0.2681, +0.3083] |    351 |    65 |   84 |            500 |
| SciFact | fulltext → hybrid | +0.0242 [-0.0164, +0.0655] |     19 |    11 |   70 |            100 |
| MLDR    | fulltext → hybrid | +0.0230 [-0.0198, +0.0661] |     12 |    11 |   77 |            100 |
| MIRACL  |   hybrid → rerank | +0.0515 [+0.0305, +0.0759] |     34 |     4 |   42 |             76 |
| SciFact |   hybrid → rerank | +0.0195 [+0.0000, +0.0568] |      2 |     0 |   18 |             20 |
| MLDR    |   hybrid → rerank | +0.0285 [+0.0000, +0.0754] |      2 |     0 |   18 |             20 |

### XQuAD · 240 paired questions per target

| Target |     Mode | EN question | RU question |           RU − EN [95% CI] |
| ------ | -------: | ----------: | ----------: | -------------------------: |
| EN     | semantic |      0.9808 |      0.9206 | -0.0602 [-0.0839, -0.0389] |
| EN     |   hybrid |      0.9885 |      0.9206 | -0.0679 [-0.0922, -0.0460] |
| RU     | semantic |      0.8454 |      0.9525 | +0.1071 [+0.0745, +0.1403] |
| RU     |   hybrid |      0.7337 |      0.9441 | +0.2104 [+0.1720, +0.2500] |

### Cost on Apple M4 · 10 cores, 16 GiB, macOS 27.3.1

Node 22.23.3, npm 12.2.0, Transformers.js 4.4.0, ONNX Runtime 1.31.1. E5-small uses CPU q8, 384 dimensions and a 512-token chunk policy. GTE uses WebGPU fp16. The model digests hash the concatenated config, tokenizer, tokenizer config and ONNX bytes in that order. Preparation uses verified local downloads. The first builds overlapped other work. Search and update scenarios ran sequentially. A brief comparison and diagnostic replay overlapped the MIRACL copy rebuild.

Initial conversion in seconds / peak MiB was miracl 7.58 / 182, scifact 0.72 / 48, mldr 5.68 / 104, xquad 0.18 / 30, miracl-50000 16.67 / 240, miracl-100000 25.63 / 375. Conversion used Python 3.13 with PyArrow 21.0.0 for MIRACL. No input bytes were downloaded on the reverse build.

| Vault    | Files | Chunks | Vectors |  Full s | RSS MiB | DB MiB before | WAL MiB before | DB MiB after |
| -------- | ----: | -----: | ------: | ------: | ------: | ------------: | -------------: | -----------: |
| MIRACL   | 20000 |  26971 |   26971 |  436.80 |     984 |         73.70 |          74.64 |        73.70 |
| SciFact  |  5183 |   6755 |    6755 |  242.50 |     775 |         25.51 |          28.07 |        25.51 |
| MLDR     |  1000 | 115450 |  115450 | 1477.28 |    1081 |        197.76 |         200.63 |       197.76 |
| XQuAD EN |   240 |    246 |     246 |    6.75 |     701 |         0.004 |           2.38 |         2.11 |
| XQuAD RU |   240 |    751 |     751 |   10.95 |     743 |         0.004 |           2.59 |         2.32 |

All WALs were empty after checkpoint. Full build times cover the index service through close. They exclude parsing checks, database open, output verification and explicit checkpoint.

| Modified copy | Update s | RSS MiB | Clean s | RSS MiB | Vectors | Digests match |
| ------------- | -------: | ------: | ------: | ------: | ------: | ------------: |
| MIRACL        |     2.03 |    1210 |  409.24 |    1716 |   26967 |           yes |
| MLDR          |     5.51 |     744 | 1361.65 |    1122 |  115526 |           yes |
| SciFact       |     1.09 |     844 |  253.32 |    1000 |    6755 |           yes |

Hybrid latency in milliseconds. CLI numbers are individual process lifetimes. Warm and repeat cells show p50 / p95 over 100 observations per scenario.

| Vault           |            New CLI |  Open |   First |              Warm |        Repeat | API RSS MiB |
| --------------- | -----------------: | ----: | ------: | ----------------: | ------------: | ----------: |
| MIRACL default  | 651, 640, 636, 631 | 2.356 | 567.611 |   15.820 / 28.386 | 0.072 / 0.089 |         720 |
| MIRACL anchors  | 652, 638, 634, 640 | 2.417 | 576.832 |   16.991 / 33.011 | 0.076 / 0.094 |         720 |
| MLDR default    |      735, 662, 750 | 2.280 | 647.171 | 119.458 / 190.045 | 0.078 / 0.099 |         708 |
| MLDR anchors    |      734, 676, 782 | 2.313 | 641.760 | 158.774 / 316.242 | 0.082 / 0.101 |         716 |
| SciFact default |      661, 686, 644 | 2.278 | 586.493 |   30.102 / 58.512 | 0.079 / 0.093 |         713 |
| SciFact anchors |      656, 690, 687 | 2.849 | 613.606 |   32.694 / 63.164 | 0.083 / 0.102 |         706 |

### Working queries worth investigating

- On MIRACL RU, hybrid lost 59 semantic first-place hits and gained 13. Across RU and SciFact, eight queries lost the same relevant winner that both semantic and BM25 had ranked first. In all eight the hybrid winner had a fuzzy title contribution. For RU ID `3216`, the shared winner fell to fifth.
- Fulltext returned nothing for 93 of 100 Japanese queries, including ID `1813`. All 86 queries without ASCII letters, ASCII digits or whitespace had empty results. Semantic ranked a positive first for 67 of the 93.
- SciFact hybrid missed all known positives in 20 queries. In 13 cases, including `620`, no judged positive appeared in the initial 20 candidates of any branch. The other seven included at least one such candidate. MLDR had three and four cases respectively.

To separate retrieval from ordering, replay the hybrid misses and lost joint winners with the original limit of ten. Trace the two FTS result lists and the deduplicated vector document list before fusion. Match paths to the positive IDs for the query language. All 42 replays preserved the original top ten. These observations concern known labels only.

## Diagnostics

The existing long-document oracle passed all seven scenarios on 100,128 synthetic vectors across 256 documents, seed 2873 and three runs. No preview issues were reported.

The 10,001-file catalog tests filters with 1 or 10,000 eligible files. Both tag and scope found `selected/Zebra.md` across the 10,000 boundary. Broad filters returned all 10,001 matches with no limit or zero. Background files contain only YAML, so the catalog has just one vector.

The 188,044-byte Russian journal produced 243 chunks. All three rare words landed in the expected snippets, fragments and anchors. The last match began at UTF-16 offset 104,277 of 104,315. Preview scenarios use that final word. Latencies are milliseconds, with one CLI process and three API warm-ups before 100 pairs per row.

| Filter or preview | New CLI | First | Warm p50 / p95 | Repeat p50 / p95 | API RSS MiB |
| ----------------- | ------: | ----: | -------------: | ---------------: | ----------: |
| rareTag           | 144.454 | 2.422 |  1.657 / 1.697 |    0.013 / 0.020 |          97 |
| rareScope         | 142.108 | 0.697 |  0.028 / 0.047 |    0.012 / 0.019 |          97 |
| rareField         | 144.586 | 3.224 |  2.197 / 2.254 |    0.013 / 0.019 |         100 |
| frequentTag       | 144.701 | 3.538 |  2.023 / 2.073 |    0.013 / 0.023 |         104 |
| frequentScope     | 146.485 | 2.240 |  0.822 / 0.864 |    0.013 / 0.020 |         103 |
| frequentField     | 145.090 | 4.515 |  2.811 / 2.870 |    0.013 / 0.019 |         107 |
| noPreview         | 142.539 | 1.240 |  0.058 / 0.124 |    0.020 / 0.028 |          98 |
| snippet           | 151.088 | 9.566 |  4.599 / 4.885 |    0.027 / 0.064 |         102 |
| anchored          | 152.173 | 9.986 |  4.611 / 4.717 |    0.026 / 0.038 |         103 |

The passage probe found a repeated heading in BM25 previews. Minimal input for one Markdown file, expressed in JavaScript.

```js
'# День 1\n\n' +
  'Озеро. '.repeat(256) +
  '\n\n# Станция 3\n\nВ журнале экспедиции записали прибор термограф и номер последнего замера.\n';
```

Index that file and run `ohs search термограф --mode fulltext --anchors --json`. The snippet begins `# Станция 3\n...# Станция 3`. The second heading consumes preview space. The anchor correctly spans UTF-16 offsets [1804, 1890) and contains the target sentence. The same duplication occurred in the journal. This baseline retains that engine behavior.

## Limitations

- This mixed [MIRACL](https://project-miracl.github.io/) subset measures OHS internally. Official MIRACL scores use different collections. The [MTEB candidate pool](https://huggingface.co/datasets/mteb/MIRACLRetrievalHardNegatives) depends on BM25 and E5 variants. [Multilingual E5 training](https://arxiv.org/html/2402.05672v1) included MIRACL. Overlap of specific questions is unknown.
- The [MLDR questions](https://huggingface.co/datasets/Shitao/MLDR/blob/main/README.md) are model-generated. Its labels assess whole documents. Only the separate Cyrillic fixture measures exact passage navigation.
- XQuAD measures translation sensitivity on a small parallel set. It is excluded from parameter selection. All sets have incomplete judgments. Other-language results in MIRACL may be useful even when unjudged.
- Timings are local observations. The OS page cache was uncontrolled. RSS is a per-process high-water mark, excluding the separate WebGPU worker from the search process measurement. No timing threshold or dataset download is part of the ordinary test suite.
