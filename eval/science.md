# Scientific retrieval, 2 January 2027

[Data, scoring and commands](../fixtures/science/README.md) describe the two tasks. All runs used a disposable vault, local Xenova multilingual E5 small q8, 384 float32 dimensions, Node 26.15.1 on Apple M4 with 16 GiB. Workloads overlapped with other development on this host. Elapsed times describe these runs only. The Markdown baseline was `3ddd28c`. New PDF results measure what OHS returned. Viewer state is a separate check.

## SciFact-Open

All 279 English claims matched the original SciFact test texts. Against the 400 older OHS work and control claims there were zero exact matches, 48 high lexical overlap flags and 131 article overlap flags. Those flags can co-occur. Of 220 connected groups, 98 flagged groups went to work. All labeled sources were present. In the 12,236-document candidate vault, 184 work claims had known evidence. Another 65 had no positives and contribute only diagnostics.

| Work, candidates |   n | nDCG@10 | Hit@1 | MRR@10 | Recall@10 | Empty | Unjudged / returned |
| ---------------- | --: | ------: | ----: | -----: | --------: | ----: | ------------------: |
| EN fulltext      | 184 |   .5717 |    94 |  .5999 |     .6677 |     0 |       1,630 / 1,840 |
| EN semantic      | 184 |   .6484 |   106 |  .6790 |     .7513 |     0 |       1,594 / 1,840 |
| EN hybrid        | 184 |   .6750 |   111 |  .7043 |     .7688 |     0 |       1,591 / 1,840 |
| Paired EN hybrid |  19 |   .6544 |    10 |  .6754 |     .7360 |     0 |           166 / 190 |
| RU→EN fulltext   |  19 |   .2447 |     3 |  .2211 |     .3158 |     9 |             71 / 78 |
| RU→EN semantic   |  19 |   .4400 |     7 |  .4180 |     .5544 |     0 |           174 / 190 |
| RU→EN hybrid     |  19 |   .4683 |     7 |  .4391 |     .6070 |     0 |           173 / 190 |

Hybrid minus semantic nDCG@10 was +.0266 [.0023, .0527] on EN and +.0282 [−.0041, .0784] on RU. RU minus its paired EN questions was −.1861 [−.3458, −.0277] on 17 independent groups. The translated queries had a lower score on this sample. For these translations, hybrid Recall@10 was .7143 on support (7), .5444 on contradiction (12), .6667 on citation (15), .4333 on pooling (10), .3926 on multiple sources (9) and .5000 on rare terms (4).

EN hybrid Recall@10 reached .7407 on support (101 claims), .7842 on contradiction (97), .8066 on citation (172) and .5732 on pooling (69). At least one expert highlight intersected the primary location on 133/172 citation claims. Recall reached .5699 on 71 multi-source claims and .8864 on 33 claims containing a rare term. Missing judgments limit interpretation.

Compared with E5 alone, hybrid retrieved a source in five new top tens and lost all known sources in four others. On 932 and 1160, fulltext had the source first and hybrid promoted it into second from outside the semantic ten. Conversely, 796, 412 and 1082 had only a low semantic hit (ranks 10, 8, 8) and none survived in the hybrid ten. Claim 1076 had different known sources at fulltext rank 3 and semantic rank 8 and lost both. Opposing claims 408 and 409 retained their shared paper 2526777 at rank two, down from first. These are ranks from separately executed modes. The hybrid's internal candidate lists can differ.

Indexing 18,164 vectors took 1,853 s at automatic thread count, with 64,684,032 bytes checkpointed SQLite, 67,662,792 bytes WAL before checkpoint and 835,216 KiB peak RSS. Across 268 work requests including unjudged claims and translations, p50/p95 were 30.8/106.6 ms fulltext, 15.7/21.4 ms semantic and 45.7/106.8 ms hybrid. No warmup requests were dropped.

## QASPER page reference

Poppler 26.12.0 independently mapped evidence. Of 40 dev papers, nine had multiple revisions, one failed the normalized title check and 30 passed (314 physical pages). Of 211 unique labeled blocks, 146 mapped, 53 were ambiguous, seven too short and five weak. At least one complete answer was mapped for 85/126 questions. Four questions were unanswerable and 37 lacked a complete mapping. The 12 accepted blocks selected by the audit hash all appeared on the designated page on visual inspection. This spot check has a small denominator. Each of three inspected ambiguities crossed a page break, namely 1703.10344 block 0.1 on pages 1–2, 1806.05513 block 3.11 on pages 2–3 and 1909.01362 block 0.11 on pages 2–3. They remain excluded.

The product extractor retained 146/146 mapped labels on their designated page at the 70% threshold. It invoked OCR on physical page 12 of 1909.00105. Shingle survival checks neither perfect reading order nor legibility in a viewer.

| Development, 85 answerable, 29 papers with evidence | First | First complete | Any | Any complete | First multi / 18 | Complete multi / 18 |
| --------------------------------------------------- | ----: | -------------: | --: | -----------: | ---------------: | ------------------: |
| Paired Markdown fulltext                            |    17 |             16 |  17 |           16 |                0 |                   0 |
| Paired Markdown semantic                            |    24 |             22 |  24 |           22 |                2 |                   1 |
| Paired Markdown hybrid                              |    24 |             22 |  31 |           29 |                2 |                   1 |
| PDF fulltext                                        |    31 |             28 |  73 |           66 |                5 |                   8 |
| PDF semantic                                        |    42 |             36 |  42 |           36 |                6 |                   2 |
| PDF hybrid, semantic first                          |    42 |             36 |  75 |           67 |                6 |                   7 |
| PDF hybrid, lexical first                           |    32 |             28 |  75 |           67 |                5 |                   7 |

The Markdown unit is the original block. The PDF unit is the physical page, a coarser target. All queries in the table found their paper under exact-file scope. Primary @10 and accuracy given the correct file therefore equal the first column. Any allows visible alternatives, including up to three secondary PDF pages. It measures the opportunity to navigate further. The last column also allows those alternatives. For the nine questions requiring different physical pages, the simple PDF hybrid found any evidence for eight and a complete set for two. Of twelve with table evidence it landed on a correct page for nine. It landed on a neighbouring page for 16/85 questions overall.

On the same checkpointed index, `6c85a74` selected a semantic page first. Moving the lexical page first in `2aaa8f2` yielded 14 gains and 24 losses, −11.76 percentage points [−28.00, +4.82]. For example, on 1908.11047 the lexical jump sent three questions about probes, baselines and syntax to page one. The semantic jumps reached pages four, five and three respectively. Conversely, on 1805.10824, two translation questions improved from page three to page two. Replaying only rare identifiers or exact two-word phrases with `eval/books/replay.ts` on these two proposed destinations yielded 36/85, six gains and twelve losses, −7.06 points [−18.57, +2.94]. All 28 switches came from phrases. The sample provides little evidence about identifier handling. The development result favors retaining the semantic primary. Adding lexical alternatives helped complete-page coverage by 31/85 [+25.00, +48.24 points] over standalone semantic.

The paired Markdown build took 43.9 s, 922 vectors and 2,613,248 SQLite bytes. The PDF build took 133.7 s, 1,249 vectors and 5,160,960 SQLite bytes. Each used two inference threads. For 126 questions, hybrid p50/p95 were 4.8/12.6 ms on Markdown and 5.0/8.1 ms on PDF. Indexing and querying ran under varying host load.

The narrower rule at `bea38aa` allows a unique verbatim query of at least three tokens. All 126 primary jumps and secondary lists in all three modes were unchanged from `6c85a74` on this sample.

## QASPER structured development sample

This separate 55-paper sample includes both the initial 40-paper draw and 15 additional papers needed for the standalone questions. It overlaps the paired sample. Of 230 in-paper questions, 209 have fully identified evidence, 15 are unanswerable and six lack a complete annotation match. Exact-file search returned that file in all modes including for every unanswerable question. This retrieval metric gives no signal that an answer exists.

| In-paper, 209 answerable | First | First complete | Any | Any complete | First multi / 59 | Complete multi / 59 | First table / 35 | First figure / 6 |
| ------------------------ | ----: | -------------: | --: | -----------: | ---------------: | ------------------: | ---------------: | ---------------: |
| Fulltext                 |    42 |             29 |  42 |           29 |               12 |                   3 |               12 |                0 |
| Semantic                 |    64 |             48 |  64 |           48 |               15 |                   5 |               14 |                0 |
| Hybrid                   |    64 |             48 |  81 |           63 |               15 |                   7 |               14 |                0 |

Hybrid and semantic landed on identical primary evidence. With visible alternatives, hybrid gained 15 complete sets over semantic, +7.18 points [+3.91, +10.42]. Multi-block sets remained particularly hard. The sample took 88.0 s to index, 1,601 vectors and 4,349,952 SQLite bytes. Hybrid p50/p95 were 4.8/15.9 ms over all 252 requests.

Of 22 separately selected standalone questions, six were unanswerable and one lacked a complete mapping. The table covers the 15 with evidence. There were no empty responses. All three methods found the known source for all seven other questions within ten results.

| Global, 15 answerable | nDCG@10 | Hit@1 | MRR@10 | Recall@10 | Unjudged / returned | First evidence | Any complete |
| --------------------- | ------: | ----: | -----: | --------: | ------------------: | -------------: | -----------: |
| Fulltext              |   .9754 |    14 |  .9667 |   15 / 15 |           135 / 150 |              3 |            2 |
| Semantic              |   .9333 |    14 |  .9333 |   14 / 15 |           136 / 150 |              1 |            0 |
| Hybrid                |   .9591 |    14 |  .9467 |   15 / 15 |           135 / 150 |              1 |            2 |

The high discovery rates apply only to this small vault. First-passage performance fell sharply on global questions. Report these as separate tasks because the global questions and in-paper population differ.

## Frozen comparison

At 18:47 local time the selected engine was `bea38aa`. Baselines were `6c85a74` for PDF and `3ddd28c` for Markdown. Use the same answers, weights and exact SQLite copy to isolate search. The 2 percentage point Hit@1 limit applies separately by language. The cost limits were +20% p95 or +25% storage. These short control runs provide no stable p95 estimate and reusing a file excludes indexing costs from the search comparison. The controls did not influence ranking choices.

### QASPER control

Of 16 test papers, five had multiple versions. Eleven passed, with 125 physical pages and 70 unique evidence blocks. Poppler mapped 55. Ten were ambiguous, four too short and one weak. All 55 passed independent same-page survival in the finalist's PDFium extraction. No OCR was used. Of 48 requests, seven were unanswerable and eight lacked a complete mapping. The remaining 33 span eleven papers. Again, the correct paper was first for every request in exact-file scope.

| Control, 33 answerable | First | First complete | Any | Any complete | First multi / 4 | Complete multi / 4 |
| ---------------------- | ----: | -------------: | --: | -----------: | --------------: | -----------------: |
| Markdown fulltext      |     8 |              6 |   8 |            6 |               3 |                  2 |
| Markdown semantic      |    13 |             11 |  13 |           11 |               1 |                  0 |
| Markdown hybrid        |    13 |             11 |  18 |           16 |               1 |                  1 |
| PDF fulltext           |    15 |             14 |  30 |           29 |               3 |                  3 |
| PDF semantic           |    13 |             13 |  13 |           13 |               2 |                  2 |
| PDF hybrid             |    13 |             13 |  29 |           28 |               2 |                  3 |

The PDF hybrid landed exactly one page away eight times. It landed on a correct page on three of four table questions. Two questions required different pages. The primary jump missed both, while visible alternatives covered one full answer. Standalone fulltext reached two more correct first pages than hybrid here, reversing the ordering on development. The PDF and Markdown baselines and their respective finalists returned identical results across all modes, including scores and locations. For both tasks, paired changes in primary and complete coverage were 0 [0, 0]. This equality describes these 33 observations only.

The Markdown index took 8.4 s, 254 vectors and 2,002,944 SQLite bytes. The PDF index took 19.9 s, 432 vectors and 2,580,480 bytes. Baseline to finalist hybrid p50 was 3.9 to 4.0 ms for Markdown and 3.8 to 4.9 ms for PDF, 48 observations each. Both control runs used two threads.

### SciFact-Open control

The 12,236-document vault contained all known sources. Twenty-two English questions had labels across 20 independent groups. Eight without positives stay outside the relevance denominators. Four translations belong to three groups. The latter cannot establish transfer across Russian questions in general.

| Control, candidates |   n | nDCG@10 | Hit@1 | MRR@10 | Recall@10 | Empty | Unjudged / returned |
| ------------------- | --: | ------: | ----: | -----: | --------: | ----: | ------------------: |
| EN fulltext         |  22 |   .5963 |    11 |  .5823 |     .7389 |     0 |           195 / 220 |
| EN semantic         |  22 |   .5355 |     9 |  .5886 |     .7025 |     0 |           196 / 220 |
| EN hybrid           |  22 |   .6068 |     9 |  .6035 |     .8212 |     0 |           191 / 220 |
| Paired EN hybrid    |   4 |   .9077 |     3 |  .8750 |    1.0000 |     0 |             36 / 40 |
| RU→EN fulltext      |   4 |   .2500 |     0 |  .1667 |     .5000 |     1 |             28 / 30 |
| RU→EN semantic      |   4 |   .6622 |     1 |  .5500 |    1.0000 |     0 |             36 / 40 |
| RU→EN hybrid        |   4 |   .7544 |     2 |  .6750 |    1.0000 |     0 |             36 / 40 |

All modes returned the same ranks, locations and scores in both implementations. Paired hybrid nDCG@10, Hit@1 and Recall@10 changes were 0 [0, 0] per language. Hybrid minus semantic nDCG@10 was +.0713 [.0127, .1343] on EN and +.0923 [0, .1845] on RU. The RU versus paired EN difference was −.1533 [−.6131, 0]. All of the translation gap comes from 257, whose known paper ranked first in English and fifth in Russian.

Hybrid found at least one source for 21/22 EN. For 101, fulltext had article 23787061 first, semantic missed it in the first ten and hybrid returned it sixth. Article 469066 for 1198 was absent from all three top tens. Hybrid Recall@10 was .7689 on support (15), .8229 on contradiction (8), .8333 on citation (18), .7569 on pooling (12), .7067 on multiple sources (10) and 1.0 on rare terms (2). Expert highlights matched in 14/18 cases. For the four translations, hybrid recovered every support (2), contradiction (2) and citation (4), with expert evidence matched on two. The eight EN queries without positives returned 80 unjudged hits. Hybrid p50 went from 30.5 to 33.9 ms across 34 requests, two threads.

### Independent distractors and resource limit

We validated the 500,000 unique abstract IDs while assembling the larger vaults. Using the fixed hash order over non-candidates, we added 2,000 documents to the official pool. We preserved all source IDs and all 302 EN and RU queries across the two splits. The incremental build indexed 2,000 articles and skipped the unchanged 12,236 in 176.3 s with two threads. The resulting 14,236 documents had 20,738 vectors and occupied 73,801,728 SQLite bytes. Peak indexing RSS reached 579,120 KiB. No documents failed.

We prepared 25,000 documents and the complete 281-paper QASPER development vault. Runtime measurements cover the 14,236-document extension and the smaller QASPER samples above. On this host we reduced the planned larger runs to prioritize paired controls. At the observed extension rate, adding 12,764 documents would take roughly 19 minutes and adding all 487,764 would take roughly 12 hours. Both are projections. Corpus composition, incremental writes and concurrent CPU work can change throughput. The [full invocation](../fixtures/science/README.md) is available. Judgments reflect the published pool and cannot establish retrieval quality across all 500,000 abstracts.

| 14,236 documents, hybrid |   n | nDCG@10 | Hit@1 | MRR@10 | Recall@10 | Empty | Unjudged / returned |
| ------------------------ | --: | ------: | ----: | -----: | --------: | ----: | ------------------: |
| Work EN                  | 184 |   .6744 |   111 |  .7043 |     .7675 |     0 |       1,592 / 1,840 |
| Work RU→EN               |  19 |   .4683 |     7 |  .4391 |     .6070 |     0 |           173 / 190 |
| Control EN               |  22 |   .6058 |     9 |  .6025 |     .8212 |     0 |           191 / 220 |
| Control RU→EN            |   4 |   .7544 |     2 |  .6750 |    1.0000 |     0 |             36 / 40 |

The added articles changed work EN hybrid nDCG@10 by −.00065 [−.00247, +.00061]. Four queries gained and three lost. Only 512 lost Recall@10, as paper 12770738 fell out of tenth place while the other three sources remained. Control EN changed by −.00104 [−.00327, 0]. Only 656 lost, with paper 19992369 slipping from sixth to seventh. Neither split changed RU hybrid scores. Again both implementations returned identical control ranks, scores and locations in all three modes. Work hybrid p50/p95 were 43.6/89.9 ms for 268 requests. Control p50 went from 41.2 to 42.5 ms for 34 requests. Differing host load and thread counts preclude attributing the timing changes between vault sizes to the additional articles.
