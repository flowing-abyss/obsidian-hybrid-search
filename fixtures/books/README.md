# Finding a page in a mixed vault

This benchmark runs OHS on 16 fictional Obsidian notes alone, then the same notes alongside six textbooks and two papers. The two official OpenALG volumes have separate page sequences. The papers about QASPER and SciFact-Open are distractors here. Use the scientific benchmarks for evidence and citation retrieval.

## Reproduce

From the repository root, after `npm ci` and `npm run build`, choose a new directory outside any real vault. The commands below use the default local E5 model. Initial indexing can fetch model weights. Follow the product instructions for local OCR if needed. No corpus downloads run on install or in CI.

```sh
B="$(mktemp -d)"
unset OPENAI_API_KEY OPENAI_BASE_URL OPENAI_EMBEDDING_MODEL LOCAL_EMBEDDING_MODEL
unset OBSIDIAN_IGNORE_PATTERNS OBSIDIAN_INCLUDE_PATTERNS OBSIDIAN_CONTENT_IGNORE_PATTERNS
unset OBSIDIAN_CHUNK_TOKENS OBSIDIAN_DB_PATH
export OBSIDIAN_RESPECT_GITIGNORE=false
node --import tsx eval/books.ts download "$B/cache"
python3 fixtures/books/audit.py "$B/cache"
node --import tsx eval/books.ts prepare "$B/markdown"
node --import tsx eval/books.ts prepare "$B/mixed" "$B/cache"
for vault in markdown mixed
do
  OBSIDIAN_VAULT_PATH="$B/$vault" node dist/src/cli.js reindex
  node --import tsx eval/books.ts work "$B/$vault" "$B/$vault.json"
done
node --import tsx eval/books.ts inspect "$B/mixed" "$B/inspection.json"
node --import tsx eval/books.ts compare "$B/markdown.json" "$B/mixed.json" "$B/competition.json"
node --import tsx eval/books.ts work "$B/mixed" "$B/lexical.json" --mode fulltext
node --import tsx eval/books.ts work "$B/mixed" "$B/dense.json" --mode semantic
node --import tsx eval/books.ts work "$B/mixed" "$B/pages.json" --replay
```

The [manifest](manifest.json) records the exact 339,741,920 bytes, editions, redirects, page counts, authors, exceptions and license links. To import the PDFs manually, use each manifest key plus `.pdf` as its filename in the cache. Omit `download` for offline use. The downloader skips verified files and rejects unexpected bytes. A new edition requires a separate directory, provenance review and fresh page labels. Do not edit the existing digest to bypass this check. The audit uses Python 3 and Poppler's `pdftotext` locally. Preparation copies files into fresh directories and verifies every digest. Subsequent runs reuse those indexes and warmed model files with network fetch disabled. Use a new output file on every run.

The [source notices](manifest.json) apply to the unmodified publications. This repository distributes original queries, translations of those queries, note fixtures, factual pointers and code. Title and short quote searches identify the attributed originals. The repository license grants no rights over the referenced publications, their illustrations, datasets or derived text. Keep PDF copies, OCR results, page images, databases and detailed runs local.

## Labels fixed before retrieval

| Set | Textual facts | RU/EN translations | Visual probes | Note questions |
| --- | ---: | ---: | ---: | ---: |
| [Work](work.tsv) | 54 | 20 | 1 | [16](personal-work.tsv) |
| [Control](control.tsv) | 26 | 10 | 0 | [16](personal-control.tsv) |

Each book row names the PDF, fact ID, search intent, 1-based physical pages with short evidence markers, original language and query, then an optional translation. Each question and its translation share one fact. English and Russian originals were written against the publications. The other language was translated from that question. Control holds out all questions from Geometry and The American Yawp, and eight of the sixteen notes. All files compete in the mixed index on both splits. Related personal queries stay together by source note.

Labels came from Poppler 26.12.0 page text and manual review of rendered page regions with `pdftoppm`, independent of OHS and PDFium. The audit checks 89 textual locations. Visual review covered all 30 control locations and work pages including Algorithms 59, 90, 133 and 280, OpenIntro 202, 207, 349 and 408, Simple Nature 86, 319, 408 and 585, Art I 45 and 163, and Art II 91, 96 and 137. For a single-page spot check, run `pdftoppm -f 138 -l 138 -singlefile -png "$B/cache/geometry.pdf" "$B/spot"`. The statue probe needs visual interpretation and is reported separately. An index entry, bibliography reference or contents heading alone earns no credit. [Weak locations](weak.tsv) are diagnostic examples. Positive judgments are deliberately sparse and can miss other useful answers.

Known development examples were excluded. Geometry theorem 131 is on physical 86 (printed 84), the Erie Canal passage spans Yawp 215–216, and the QASPER paper's evidence instructions are on 3 (4601). The pinned ACL SciFact-Open PDF renders Table 2 on 4 with printed number **4722**.

## Measurement and decisions

Each unique input goes once through the real `search` function, limit 10, anchors enabled, 300-character snippet, default threshold, no reranker. The evaluator preserves product order and ties. It checks the source hashes, model, vector count, index failures and stable generation. It records the engine revision and fingerprint, model digest, labels, hardware, stage timings, index coverage and SQL window sizes. Each mode starts in a fresh process. The first call includes model initialization where applicable. Later calls can reuse verified page reads. For less than 100 observations, retain individual timings and report the median. Inspection measures a first and repeated explicit midpoint-page read per PDF and compares each re-extracted page's hash with the index.

Document nDCG@10 and MRR@10 are means. Hit@1, Recall@10, empty responses, unjudged positions and page hits are counts with query or returned-position denominators. Each query has one target file. `page1` requires the first visible file and its primary page. `page10` accepts a correct primary page anywhere in ten files. `neighbor1` counts near misses one page away. `pageGivenFile1` conditions on a correct first file. `snippet1` also requires the primary snippet to contain the page's markers after Unicode normalization, case folding and removal of spacing and punctuation. This is a conservative proxy for finding supporting text. Inspect rows when a paraphrase or partial snippet might also be useful.

`expanded10` accepts additional user-visible pages. `coverage` averages the fraction of labeled locations exposed, deduplicating pages. `complete10` counts queries exposing every listed location. For `boundary` both sides matter. For `multiple` each location is useful independently. Keep note, book and visual slices separate. `compare` reports gains, losses and paired percentile intervals with 10,000 bootstrap draws, seed 20, resampling whole facts or notes. Small within-book samples give descriptive intervals only.

`--replay` traces first lexical page candidates on mixed hybrid work queries. It holds the top document fixed. Test always taking that lexical page when available and switching only on an adjacent phrase or rare identifier. Both phrase tokens must have at least three characters and one at least five. An identifier has at least three characters and contains digits or two capital letters. At most five pages may contain it. Missing candidates retain the product jump. This estimates strict page hits only. Rerun a selected method through the product for real snippet and timing results.

Use `--engine CHECKOUT` to run a different local source revision with installed dependencies. Keep a separate verified vault for any indexing change. Compare identical notes before and after adding competitors on one revision, then compare revisions on the same corpus. The prior Markdown reference is `3ddd28c`, simple PDF is `6c85a74`. Require an overall strict page@1 gain on work, at most 0.02 absolute loss per language and personal hit@1, p95 cost increase below 20% and index size at most 1.25 times baseline for a discretionary ranking change. Freeze one finalist before substituting `control` for `work` without replay. Retain the simple path if improvement fails to transfer. Keep control closed during tuning.
