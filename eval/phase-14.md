# Default hybrid search, 2 January 2027

A weak title match used to demote a passage ranked first by both BM25 and E5. On 200 Russian MIRACL work questions, fusion lost 59 of E5's first places and gained 13. The new ranking recovers much of that gap. The other expensive mistake was expanding every short word as a prefix, especially on long documents.

The default keeps the same model, SQLite schema, filters, index and interfaces. Reverting the search change needs no rebuild. Candidate selection and weights depend only on the current query and retrieved rows. If semantic retrieval is unavailable, the broader lexical search still works. A branch failure emits a diagnostic and prevents caching the degraded response. The next request can retry. A repeated heading at the start of an FTS window is displayed once, with the original match offsets.

## Decision and evidence

[PR 115](https://github.com/flowing-abyss/obsidian-hybrid-search/pull/115) and [PR 116](https://github.com/flowing-abyss/obsidian-hybrid-search/pull/116) were merged. The accepted master was `4540037585ed7f7b5a7f812519c4b85a9a05b0db`. The independent Linux review of an earlier revision suggested inspecting title votes and prefix fan-out. Replaying all 700 work top tens on this Mac reproduced the accepted engine. Counts and ranks below come from new local runs.

At 08:30:38 UTC, before scoring control, the comparison was fixed to `3503a11` (accepted engine plus explicit control command) and `1108d66`, with the same evaluator, E5 q8 and index keys. The primary rule required at least +0.02 nDCG@10 on **both** Russian and equal-language MIRACL with each paired interval entirely above zero. Reject a drop exceeding 0.025 nDCG or 0.05 Hit@1 on any language, SciFact or MLDR, or any new empty response. Otherwise keep the candidate. A failure would restore the previous default. The single comparison passed. The 900 queries are now historical test data. Subsequent commit `852ddc2` checks malformed custom reranker outputs and forwards the strict option in the benchmark. It changes no default ranking. No refit or control rerun followed.

These are OHS [fixture metrics](../fixtures/multilingual/README.md), with 10,000 paired bootstrap draws, seed 1301. The macro row weights languages equally. Its counts sum individual questions. Intervals describe nDCG changes against the old hybrid. Work comparisons were exploratory, with many variants and no correction. An unjudged item has zero evaluation gain but unknown relevance. This matters particularly on SciFact and MLDR. The controls support the two primary improvements. They do not establish an improvement on every individual collection or superiority to E5 alone.

### Work

| Set          |   n |             FTS |     E5 | Hybrid before → after |                    Δ [95%] |           Hit@1 |          MRR@10 |       Recall@10 |  nDCG +/−/= | First +/− |
| ------------ | --: | --------------: | -----: | --------------------: | -------------------------: | --------------: | --------------: | --------------: | ----------: | --------: |
| MIRACL RU    | 200 |          0.5573 | 0.8156 |       0.6963 → 0.8056 | +0.1093 [+0.0794, +0.1397] | 0.5250 → 0.7300 | 0.6943 → 0.8340 | 0.8970 → 0.9391 |   114/41/45 |     54/13 |
| MIRACL EN    | 100 |          0.6600 | 0.8201 |       0.7780 → 0.8158 | +0.0379 [+0.0005, +0.0759] | 0.7000 → 0.7600 | 0.8222 → 0.8623 | 0.9296 → 0.9367 |    51/29/20 |      15/9 |
| MIRACL FI    | 100 |          0.6700 | 0.8706 |       0.7816 → 0.8751 | +0.0936 [+0.0520, +0.1381] | 0.6400 → 0.8000 | 0.7697 → 0.8757 | 0.9442 → 0.9850 |    39/16/45 |      19/3 |
| MIRACL JA    | 100 | 0.0261 → 0.4712 | 0.8318 |       0.8106 → 0.8242 | +0.0136 [-0.0063, +0.0344] | 0.6800 → 0.7200 | 0.8006 → 0.8212 | 0.9663 → 0.9725 |    22/20/58 |       5/1 |
| MIRACL macro | 500 | 0.4784 → 0.5897 | 0.8345 |       0.7666 → 0.8302 | +0.0636 [+0.0469, +0.0807] | 0.6362 → 0.7525 | 0.7717 → 0.8483 | 0.9343 → 0.9583 | 226/106/168 |     93/26 |
| SciFact      | 100 |          0.6715 | 0.6766 |       0.6956 → 0.7071 | +0.0114 [-0.0199, +0.0417] | 0.5900 → 0.6400 | 0.6690 → 0.6905 | 0.7892 → 0.7808 |    13/11/76 |       9/4 |
| MLDR         | 100 |          0.8027 | 0.7838 |       0.8257 → 0.8285 | +0.0028 [-0.0185, +0.0257] | 0.7400 → 0.7700 | 0.7936 → 0.8039 | 0.9300 → 0.9100 |     7/10/83 |       4/1 |

### Control

| Set          |   n |             FTS |     E5 | Hybrid before → after |                    Δ [95%] |           Hit@1 |          MRR@10 |       Recall@10 | nDCG +/−/= | First +/− |
| ------------ | --: | --------------: | -----: | --------------------: | -------------------------: | --------------: | --------------: | --------------: | ---------: | --------: |
| MIRACL RU    | 100 |          0.6123 | 0.8326 |       0.7456 → 0.8330 | +0.0874 [+0.0482, +0.1275] | 0.6100 → 0.7300 | 0.7553 → 0.8349 | 0.9063 → 0.9737 |   60/20/20 |     22/10 |
| MIRACL EN    | 100 |          0.5504 | 0.7625 |       0.6745 → 0.7497 | +0.0752 [+0.0384, +0.1130] | 0.4900 → 0.6300 | 0.6636 → 0.7536 | 0.8961 → 0.9259 |   52/21/27 |      21/7 |
| MIRACL FI    | 100 |          0.6301 | 0.8288 |       0.7532 → 0.8339 | +0.0807 [+0.0404, +0.1247] | 0.6100 → 0.7400 | 0.7404 → 0.8408 | 0.9383 → 0.9783 |   46/16/38 |      19/6 |
| MIRACL JA    | 100 | 0.0473 → 0.4733 | 0.7987 |       0.7589 → 0.7747 | +0.0158 [-0.0092, +0.0417] | 0.6500 → 0.6900 | 0.7743 → 0.8020 | 0.9287 → 0.9381 |   27/27/46 |       7/3 |
| MIRACL macro | 400 | 0.4600 → 0.5665 | 0.8056 |       0.7330 → 0.7978 | +0.0648 [+0.0469, +0.0831] | 0.5900 → 0.6975 | 0.7334 → 0.8078 | 0.9173 → 0.9540 | 185/84/131 |     69/26 |
| SciFact      | 300 |          0.6633 | 0.6787 |       0.6996 → 0.7001 | +0.0006 [-0.0203, +0.0222] | 0.5533 → 0.5567 | 0.6567 → 0.6632 | 0.8564 → 0.8407 |  46/57/197 |     24/23 |
| MLDR         | 200 |          0.8547 | 0.9050 |       0.9065 → 0.9149 | +0.0084 [-0.0052, +0.0248] | 0.8700 → 0.8800 | 0.8942 → 0.9036 | 0.9450 → 0.9500 |    9/8/183 |       4/2 |

FTS and E5 columns show nDCG@10. Neither hybrid produced empty lists. Japanese FTS went from 93 empty lists to zero on **each** split. Recall matters separately. SciFact control lost 0.0157 Recall@10 and MLDR work lost 0.0200. On MIRACL control, E5 alone still leads the hybrid by 0.0078 macro, mostly on English and Japanese. The old Russian gap of 0.0870 closed to within 0.0004. Hybrid still leads either single branch on both SciFact and MLDR by point estimate.

Manual checks used the actual passages and labels. Work question RU 3216 moved the passage dating the 43rd German jurists’ meeting to 1960 from fifth to first. RU 4179 moved the R-7 construction answer from first to fourth behind a launch passage. In control RU 5203, the first answer now gives Ostankino Tower's 540.1 m height. Previously it listed antenna elevations and the right paragraph was outside the top ten. In RU 1289, the plot paragraph naming Jeffrey Lebowski slipped from first to second behind the film introduction. These are different passages with the same title.

## Experiment log

### Candidate retrieval and ranking

The [SIGIR RRF paper](https://cormack.uwaterloo.ca/cormacksigir09-rrf.pdf) used k=60. Its TREC lists differ from our short pools. [Bruch et al.](https://arxiv.org/abs/2210.11934) motivated score interpolation. Recent preprints on [per-query losses](https://arxiv.org/abs/2610.30612), [adaptive weighting](https://arxiv.org/abs/2610.24341), [prediction limits](https://arxiv.org/abs/2504.01101) and [rank and score combinations](https://arxiv.org/abs/2609.22770) motivated testing bounded weights against fixed ones. None provided production thresholds for this vault.

In a scratch checkout, record the three ordered lists immediately before fusion in `searchByQuery`, including paths, scores, titles, then the returned snippets and timings. Joining to the work labels gives the following oracle nDCG@10 if judged positives in the union always rank first. The last column counts questions where a branch contributed a relevant document missing from both other lists at depth 20. This does not imply the remaining documents are irrelevant.

| Work    | Depth 1 |     5 |    10 |    20 | Unique E5 / FTS / title |
| ------- | ------: | ----: | ----: | ----: | ----------------------: |
| RU      |   .5624 | .9051 | .9720 | .9902 |              31 / 0 / 0 |
| EN      |   .5475 | .8805 | .9914 |     1 |               5 / 2 / 0 |
| FI      |   .7156 | .9611 | .9938 |     1 |               8 / 0 / 0 |
| JA      |   .6100 | .9196 | .9953 | .9983 |              24 / 0 / 0 |
| SciFact |   .6716 | .7960 | .8377 | .8638 |               3 / 2 / 1 |
| MLDR    |   .8200 | .9200 | .9300 | .9700 |               4 / 9 / 0 |

For replay, first check exact top-ten order using stable insertion order, k=60 and weights 1.5/1.5/2/0.25 for E5, BM25, exact alias and partial title. Then vary k from 0 to 60, lexical weight from 0.1 to 1.5, title contribution, top-two gap and overlap. Score variants invert BM25's score compression, min-max scale each list and treat absent votes as zero contribution. These 1,776 settings form one exploratory search. Illustrative work nDCG@10 follows. The last two proxy rows use fresh SQL lists, trial ICU segmentation and a filter over existing long title hits. Only the main tables measure the complete production implementation.

| Replay                                      |    RU |    EN |    FI |    JA | SciFact |  MLDR |
| ------------------------------------------- | ----: | ----: | ----: | ----: | ------: | ----: |
| k=2, lexical .5, title scaled by similarity | .7987 | .8177 | .8710 | .8277 |   .7116 | .8140 |
| Min-max scores, lexical .6                  | .7837 | .8298 | .8683 | .8216 |   .7088 | .8137 |
| Half rank, half score, k=1                  | .7944 | .8233 | .8758 | .8262 |   .7141 | .8216 |
| New pools, k=2, fixed .6                    | .7925 | .8227 | .8656 | .7876 |   .7047 | .8285 |
| Same with bounded spread                    | .8056 | .8158 | .8751 | .8322 |   .7034 | .8285 |

Removing partial titles alone gave .7281 on RU. A narrower decay keeps a shared leader ahead of accidental matches. With vectors present, default hybrid uses k=2, semantic weight 1, exact identity 2 and partial title 0.15. BM25 gets `clamp(1 - 8 × (cos₁ - cos₂₀), 0.25, 0.6)` or 0.6 with fewer documents. This trades some English performance for more robust transfer across languages. Exact NFD names are also recognized inside the filtered pool, including short names the trigram index misses. Long queries over 32 UTF-16 units retain contiguous title matches and exact aliases. Long misspelled names can lose fuzzy candidates. Explicit title mode retains broad matching.

The broad pool and old score scale remain for `--rerank`. Feeding the new scale to the existing GTE blend cost 0.035 nDCG@5 on Help in a pilot. The [earlier quick run](../fixtures/multilingual/README.md) measured GTE against the old hybrid. That gain does not establish a benefit over the new default, and using a second model adds latency. The [six-encoder comparison](phase-14-models.md) explains why E5 stays.

### Lexical retrieval and large vaults

[SQLite FTS5](https://www.sqlite.org/fts5.html) expands prefixes over the dictionary. EXPLAIN showed a virtual table scan, rowid lookup and temporary ordering tree. With 100 MLDR work queries the isolated top-20 BM25 p50/p95 fell from 47.48/104.98 ms to 2.98/7.74 when short multiword terms became exact. Last-prefix-only took 2.74/6.59, exact-only 2.66/6.49. The chosen rule preserves longer prefixes, completion of single terms and CJK starts. Explicit fulltext keeps all prefixes.

On Russian MIRACL alone, a separate in-memory FTS5 test over 5,000 documents compared exact words (.4880), prefixes (.5646), adjacent phrases added to exact words (.4522), ё folding (.4901), [Snowball](https://snowballstem.org/algorithms/russian/stemmer.html) stems (.6026), first pymorphy3 lemma (.5858) and within-word trigrams (.6433). Trigrams used 3,056 pages vs 1,439 for prefixes. These isolated lexical improvements require extra postings or preprocessing and have no demonstrated benefit over the chosen hybrid.

[Jet Search](https://github.com/eknowledger/jet-search/blob/a1159634ebd3a555ab8cf84035994b12901e07d8/src/engine/analyzer.ts#L360-L402) and [Lucene](https://lucene.apache.org/core/10_3_1/analysis/common/org/apache/lucene/analysis/cjk/CJKBigramFilter.html) use overlapping pairs. [Omnisearch](https://github.com/scambier/obsidian-omnisearch/blob/a6f492b89481b5ea8cc625db4a938e20e305ac07/src/search/tokenizer.ts#L98-L103) supports a separate Chinese tokenizer. On Japanese MIRACL, rebuilding both sides with words, pairs or characters plus pairs scored .6639, .6754 and .6887. The last variant retrieved the distractor in 11 of 12 synthetic name, number and code probes, up from 2. Keeping original prefixes plus up to 32 [ICU](https://nodejs.org/download/release/v22.23.3/docs/api/intl.html) words from Han and kana runs scored .4712 with 3 distractors. Single kana are skipped. This avoids changing triggers, offsets or storage. It can still miss a word inside a continuous indexed token. ICU versions can change boundaries.

On the first 20k/50k/100k documents of the pinned MIRACL extension, a contentless in-memory title/body FTS5 test used 3,819/7,261/12,377 pages of 4 KiB. For 100 rotating work queries, old → new p50/p95 ms was 0.81/10.69 → 0.55/2.68, 1.64/23.68 → 1.00/6.04 and 2.97/44.53 → 1.81/11.51. The 50k and 100k results cover lexical SQL only. No dense index or end-to-end time is inferred from these numbers.

### Long documents

On 115,450 MLDR vectors, [sqlite-vec binary](https://alexgarcia.xyz/sqlite-vec/guides/binary-quant.html) top 500 followed by exact float rescoring recovered only 19.59% of exact top-100 chunks. Its 100-query p50/p95 was 72.47/75.21 ms vs 31.17/33.21 for exact search. Grouped semantic nDCG fell from .7838 to .7002. Adding 10% of the second-best chunk score gave .7935 but favors documents with more opportunities to match. Keep exact retrieval and the best chunk per note. The [chunk size study](https://arxiv.org/abs/2505.21700) and [chunking cost preprint](https://arxiv.org/abs/2608.16586) use different retrieval and answer tasks. MLDR labels alone cannot validate a jump within a note.

The first 100 MLDR files yielded 8,647 and 5,778 estimated sliding windows at size/overlap 256/32 and 384/48. At 512/0, 512/64 and 512/128 this was 3,809, 4,343 and 5,041 windows covering 1.00×, 1.14× and 1.33× the source length. Section-aware 512 produced the same 4,343, with no identical text duplicates. These are pre-tokenizer counts. We did not re-embed every boundary variant or evaluate OCR.

## Cost on the test machine

Apple M4, 10 cores, 16 GiB, Darwin 27.3.0 arm64, Node 22.23.3, npm 12.2.0, sqlite-vec 0.1.9, better-sqlite3 13.2.0. [Recorded identities and results](../fixtures/multilingual/phase-14.json) include the lock, model, source, harness, manifest and index digests. Both versions ran offline on the same verified copies. E5 model, tokenizer, chunking, vectors, file reads and FTS triggers keep their existing contracts.

Work traces showed the old median MLDR query spending 2.8 ms embedding, 31.3 in vector search, 64.8 in BM25, 0.13 in titles, 0.024 in fusion and 19.7 in filtering and formatting. On SciFact the median title search alone took 15.4 ms. Reducing the number of postings touched costs no additional index space. Source reads and anchor construction still make long notes slower.

Two rounds of old then new ran sequentially using private compiled load workers, 10 results, 300-character snippets, no reranking. Each round includes opening SQLite, one first query, five warmups, 100 different searches invalidating the answer cache, 100 verified immediate repeats and three or four new CLI processes. Uncached and repeat show **pooled p50/p95 in ms** from 200 observations each. The two uncached p95s are also shown separately. First and CLI list all individual times in ms. CPU seconds are user plus system for a whole round with CLI children (macOS `time -l`). Memory is peak search process RSS. OS cache and background machine load were uncontrolled, including an ordinary test run. A shared lock kept competing benchmark jobs apart.

| Set               | Version |    Uncached |      Repeat |      Run p95s |    First |                                      CLI |       CPU s | MiB |
| ----------------- | ------- | ----------: | ----------: | ------------: | -------: | ---------------------------------------: | ----------: | --: |
| MIRACL            | old     |   21.6/41.9 | 0.107/0.173 |   34.3 / 45.9 | 569, 679 | 647, 636, 627, 634 / 918, 1065, 727, 905 | 12.4 / 16.3 | 655 |
| MIRACL            | new     |   19.3/26.9 | 0.117/0.144 |   26.2 / 27.5 | 480, 578 |  702, 664, 651, 651 / 701, 666, 676, 658 | 13.7 / 13.9 | 654 |
| MIRACL + anchors  | old     |   22.9/45.5 | 0.115/0.149 |   42.5 / 48.2 | 500, 492 |  715, 682, 679, 670 / 689, 680, 666, 720 | 14.0 / 15.1 | 608 |
| MIRACL + anchors  | new     |   20.1/28.4 | 0.118/0.143 |   28.6 / 28.1 | 507, 528 |  700, 673, 654, 645 / 726, 682, 667, 683 | 14.0 / 14.2 | 658 |
| MLDR              | old     | 127.9/221.6 | 0.095/0.121 | 230.0 / 191.9 | 835, 710 |            705, 653, 759 / 715, 667, 776 | 23.9 / 22.2 | 624 |
| MLDR              | new     |  64.0/117.4 | 0.130/0.176 | 119.2 / 104.1 | 800, 595 |           1017, 927, 941 / 848, 825, 822 | 20.3 / 18.4 | 630 |
| MLDR + anchors    | old     | 163.8/315.8 | 0.092/0.119 | 314.8 / 315.8 | 528, 532 |            732, 671, 779 / 728, 672, 769 | 27.4 / 28.1 | 629 |
| MLDR + anchors    | new     |  85.1/138.6 | 0.129/0.158 | 138.7 / 130.6 | 737, 749 |           1026, 990, 969 / 991, 938, 957 | 22.5 / 21.7 | 670 |
| SciFact           | old     |   35.5/67.7 | 0.098/0.129 |   67.7 / 66.2 | 480, 447 |            640, 675, 647 / 659, 715, 700 | 13.6 / 14.0 | 610 |
| SciFact           | new     |   20.0/29.0 | 0.150/0.191 |   29.0 / 27.3 | 606, 489 |            904, 976, 976 / 696, 709, 771 | 16.1 / 14.2 | 611 |
| SciFact + anchors | old     |   34.9/68.8 | 0.096/0.115 |   68.8 / 68.2 | 469, 488 |            676, 699, 668 / 683, 697, 672 | 13.9 / 14.0 | 615 |
| SciFact + anchors | new     |   20.2/30.6 | 0.137/0.186 |   31.3 / 27.3 | 645, 573 |            922, 907, 902 / 812, 698, 660 | 15.9 / 13.2 | 616 |

The batched CLI readings vary sharply, including slower new-process runs on MLDR and SciFact. A separate check after unit tests paired fresh plain `ohs QUERY` invocations, reversing the version order on alternate queries. Individual times in ms follow. The cost of a new process and E5 load remains high. Use a persistent server for repeated edits.

| Set     |                                     Old |                                    New | Median before → after |
| ------- | --------------------------------------: | -------------------------------------: | --------------------: |
| miracl  |  821, 694, 713, 710, 694, 699, 709, 703 | 691, 715, 696, 706, 700, 698, 701, 722 |         706.0 → 700.5 |
| mldr    | 1090, 720, 884, 825, 885, 747, 875, 785 | 758, 731, 959, 833, 752, 743, 783, 721 |         850.0 → 755.0 |
| scifact |  752, 776, 726, 720, 725, 727, 705, 740 | 715, 741, 713, 714, 719, 745, 708, 707 |         726.5 → 714.5 |

Full builds below are the original recorded builds of the reused indexes. The six-file updates are fresh measurements on separate checkpointed copies after synchronizing timestamps, with two deletes, two edits and two adds. File, posting and vector checks ran on the modified copies. The [earlier clean rebuild comparison](../fixtures/multilingual/README.md) remains the reference for equivalence to a complete rebuild. WAL sizes are before checkpoint and zero afterwards.

| Vault   | Files | Chunks | Vectors | SQLite MiB | WAL MiB | Initial s | Update s |
| ------- | ----: | -----: | ------: | ---------: | ------: | --------: | -------: |
| MIRACL  | 20000 |  26971 |   26971 |      73.70 |   74.64 |    436.80 |     2.18 |
| MLDR    |  1000 | 115450 |  115450 |     197.76 |  200.63 |   1477.28 |     7.19 |
| SciFact |  5183 |   6755 |    6755 |      25.51 |   28.07 |    242.50 |     1.46 |

`probes` runs 100 uncached catalog requests per filter. Rare/common p50 and p95 in ms were 3.24/4.54 and 3.15/3.25 for tags, 0.06/0.10 and 1.30/1.36 for scope, 3.77/4.10 and 4.10/4.53 for metadata fields. This is a 10,001-file metadata catalog with one vector. In the 104,315 UTF-16 unit Cyrillic journal, 3/3 snippets, 3/3 fragments and 3/3 jumps matched, including the final section. Anchored fulltext there took 7.15/9.13 ms.

## Obsidian

[Plugin PR 15](https://github.com/flowing-abyss/obsidian-hybrid-search-plugin/pull/15) fixes stale results, selection and inline replacement, and dispatches paste immediately in the modal and panel. In Obsidian 1.16.2, 25 synthetic notes, real `serve --stdio`, default settings and delayed responses, the new plugin displayed 20/20 final lists vs 18/20. Stale publications fell from 1/6 to zero. All current DOM lists matched the engine order. Both versions sent 26 requests. Six superseded requests still ran. There is no global cancellation.

With the old engine, modal/panel paste took 165.7/195.3 ms before and 16.4/14.3 after the plugin fix. With engine `505b0e7` and the fix, paste took 15.9/22.7 ms and inline insertion took 172.5 ms. Regular fast typing in the panel took 202.7 ms including 181.6 input delay, 18.4 search, ~1 scheduling and IPC, and 1.3 DOM publication. The modal preview followed the paste list by 103.7 ms. These are single DOM observations with synthetic IME events and forced inline focus, without measuring compositor paint. Both clients (gitlink `8b2b779` and plugin `a0c1a6f`) passed concurrent IPC checks against both engines. Upgrade either first. The plugin alone fixes the UI races.

## Product checks

The [standard Help evaluator](README.md) uses 58 queries. The work pilot moved default nDCG@5 from .743 to .747, MRR from .799 to .808 and Recall@10 from .931 to .948. The reranker pilot described above explains why explicit reranking keeps its earlier calibration. No quality floor changed.

Evergreen Notes is a **regression** on a different English task. On 78 queries over 1,357 notes, nDCG@10 fell from .7540 to .7270, paired Δ −.0270 [−.0465, −.0093], while still ahead of .6995 FTS and .6799 semantic. Hit@1 fell from .7949 to .7436 (3 gained, 7 lost), MRR from .8754 to .8399 and recall from .9722 to .9551. Exact-title firsts rose from 9/10 to 10/10, quote firsts stayed at 5/8 and ambiguous-topic firsts fell from 7/9 to 5/9. For instance, “AI safety” now retrieves “AI alignment” first. The six linked-neighborhood queries stayed at 4/6 firsts. This product check was outside the predeclared MIRACL, SciFact and MLDR acceptance rule. The regression and the Chinese diagnostic below warrant a new independent test set before any further changes to weights.

On the first 12 scoped LongMemEval-S questions, both hybrids scored .9167 on nDCG, Hit@1, MRR and recall. All hits respected their question's scope. These are single-session user questions only. Both checks used the fixture's relevant and partial paths, NFC output paths and ten results over the same isolated database per set. Fresh indexing took 145.16 s for Evergreen (3,871 chunks) and 189.74 s for the 594 selected session notes (8,580 chunks).

In 14 synthetic notes, `ЗК`, a full alias, decomposed `Café`, `Телесокп`, `PG-2045` against `PG-20450`, a quote, a tag restriction and a two-query reformulation retained their intended first hit. A heading search for `# Монтаж` rose from second to first. `PostgreSLQ` still returned a related driver first. Keyboard remapping recovered `Телескоп` and `Почта` for wrong-layout input, but changed an exact identifier `Ghbdtn` to `Привет`. No automatic layout rewrite or graph boost was added.

## XQuAD with Chinese and a mixed vault

We used [XQuAD](https://github.com/google-deepmind/xquad/tree/7d30520c717524000f0d9d2f9c10a069acd9d285) under CC BY-SA 4.0. All three languages share the same 1,190 IDs and all 240 paragraph groups. The 1.3 selector supplied one fixed question per group. No answer offsets or question text went into the notes. Each single-language vault has one known positive per query. In the 720-note mixed vault, all three translated contexts receive grade one. The other 717 documents per query are unjudged. Mixed nDCG and recall therefore reward finding several translations. These directions are correlated diagnostic tests excluded from tuning.

Paired nDCG@10 differences compare the same 240 IDs for each query language and target. The intervals are unadjusted percentile intervals from 10,000 paired bootstrap draws, seed 1301. Gains and losses count changes in correct first places.

| Query → target | Semantic before | Hybrid before | Hybrid after |         Δ nDCG@10 [95% CI] | Gains / losses |
| -------------- | --------------: | ------------: | -----------: | -------------------------: | -------------: |
| ZH → ZH        |          0.9476 |        0.9484 |       0.9348 | -0.0136 [-0.0257, -0.0025] |         3 / 10 |
| RU → ZH        |          0.8211 |        0.8158 |       0.8183 | +0.0025 [-0.0061, +0.0109] |          2 / 2 |
| EN → ZH        |          0.8507 |        0.6990 |       0.8322 | +0.1332 [+0.1086, +0.1581] |         65 / 3 |
| ZH → RU        |          0.6019 |        0.6101 |       0.6076 | -0.0025 [-0.0064, +0.0000] |          0 / 1 |
| RU → RU        |          0.9525 |        0.9441 |       0.9592 | +0.0151 [-0.0026, +0.0334] |         12 / 5 |
| EN → RU        |          0.8454 |        0.7337 |       0.8460 | +0.1123 [+0.0899, +0.1352] |         57 / 2 |
| ZH → EN        |          0.8161 |        0.8187 |       0.8176 | -0.0011 [-0.0033, +0.0000] |          0 / 0 |
| RU → EN        |          0.9206 |        0.9206 |       0.9227 | +0.0021 [-0.0031, +0.0083] |          2 / 1 |
| EN → EN        |          0.9808 |        0.9885 |       0.9892 | +0.0007 [-0.0039, +0.0053] |          1 / 1 |
| ZH → MIXED     |          0.4516 |        0.4603 |       0.4461 | -0.0142 [-0.0223, -0.0070] |         3 / 11 |
| RU → MIXED     |          0.5963 |        0.5288 |       0.5899 | +0.0612 [+0.0472, +0.0751] |         12 / 5 |
| EN → MIXED     |          0.6630 |        0.5754 |       0.6555 | +0.0801 [+0.0679, +0.0927] |          3 / 1 |

Chinese fulltext nDCG rose from .0323 to .6209 and empty lists fell from 231 to one. **Chinese hybrid queries regressed on Chinese and mixed targets.** No parameters were changed using these diagnostics. For EN → ZH the Amazon forest loss answer rose from fifth to first, while the question about 66 million years ago fell to second. A two-digit prefix can usefully match the Chinese notation 6600万年. On ZH → ZH the Sky Digital launch year moved up to first, while an English hymn translator fell to third behind a passage on sign-language interpretation.

## Reproduce

Use Node 22.23.3, npm 12.2.0 and the lockfile. Start with [fixture preparation](../fixtures/multilingual/README.md) in a dedicated absolute `ROOT`, including the E5 download. For the historical pair, use clean checkouts of `3503a11` and `1108d66`, in that order. Set `RUN` to a new absolute output prefix per checkout. The baseline command uses the same engine as `4540037`. The actual control comparison ran all three modes before, then hybrid and the MIRACL fulltext diagnostic after. The other control single-branch numbers are references from the baseline. Use a new holdout for future tuning.

```bash
npm run eval:bench -- work --offline --root "$ROOT" --out "$RUN-work"
npm run eval:bench -- control --offline --root "$ROOT" --out "$RUN-control"
npm run eval:bench -- probes --offline --root "$ROOT" --out "$RUN-probes"
npm run eval:bench -- load --set miracl --offline --root "$ROOT"
```

Repeat load for `mldr` and `scifact`. The ordinary load command additionally rebuilds a modified copy after timing. For the paired comparison set `OLD` and `NEW` to the corresponding output directories for the same split.

```bash
for pair in miracl-mixed scifact-en mldr-ru; do
  npm run eval:bench -- compare --factor revision \
    --before "$OLD/$pair-hybrid.json" --after "$NEW/$pair-hybrid.json"
done
```

For the additional [XQuAD](https://github.com/google-deepmind/xquad/tree/7d30520c717524000f0d9d2f9c10a069acd9d285) diagnostic (CC BY-SA 4.0), prepare a separate scratch root once. Use the same directory and a fresh output directory for each engine. This exercise runs the original benchmark workers directly, outside the standard five vaults and comparison schema. For exact historical replay, keep `eval/bench*` from `4540037` on both sides, swapping only the source trees. Use the actual source revision in `REV`. The worker also records the source fingerprint.

```bash
export DIAG="$(mktemp -d)"
mkdir "$DIAG/raw"
for lang in en ru zh; do
  curl -fsSL "https://raw.githubusercontent.com/google-deepmind/xquad/7d30520c717524000f0d9d2f9c10a069acd9d285/xquad.$lang.json" -o "$DIAG/raw/xquad.$lang.json"
done
python3 -B eval/xquad-zh.py "$DIAG"
```

```bash
export REV="$(git rev-parse HEAD)"
node --import tsx --input-type=module <<'JS'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { capture } from './eval/bench/identity.ts'
import { benchEnv } from './eval/bench/runtime.ts'
const { DIAG, REV } = process.env
const out = DIAG + '/' + REV
mkdirSync(out)
for (const target of ['zh', 'mixed', 'ru', 'en']) {
  const env = benchEnv(DIAG + '/xquad-' + target + '/dataset', process.env, true)
  const run = (action, ...args) => execFileSync(process.execPath,
    ['--import', 'tsx', 'eval/bench-' + action + '.ts', ...args, '--offline'],
    { env, maxBuffer: 16777216 })
  run('index', 'ensure', capture().indexer)
  for (const q of ['zh', 'ru', 'en']) for (const mode of ['fulltext', 'semantic', 'hybrid']) {
    const raw = run('search', 'xquad', mode, q, REV)
    writeFileSync(out + '/' + [q, target, mode].join('-') + '.json', raw)
    console.log(q, target, mode, JSON.parse(raw).summary.overall)
  }
}
JS
```
