# Multilingual encoder screen

**Keep E5 small.** Granite reduced download size by 12.2 MB but lost ground on each MIRACL language and was slower in this sample. Its gain on Help alone is uncertain. GTE’s best MIRACL mean was within sampling uncertainty and its Russian score fell from 0.7962 to 0.7447. EmbeddingGemma had the strongest Help score, but its warm p95 was nearly 22 times E5’s. No candidate satisfied the predeclared requirement for faster CPU inference and consistent gains on both tasks. Retaining E5 requires no model migration. Any replacement, including another 384-dimensional encoder, would require a separately identified space and a fresh index.

[MMTEB](https://arxiv.org/html/2502.13595v4) and [IBM’s retrieval comparison](https://arxiv.org/html/2605.13521v1) guided selection. An [independent AACL audit](https://aclanthology.org/2026.aacl-short.28.pdf) found frequent language-specific rank inversions. [MIRACL’s hard negatives](https://huggingface.co/datasets/mteb/MIRACLRetrievalHardNegatives) use BM25 and two E5-family retrievers. [E5 training](https://arxiv.org/html/2402.05672v1) included 40k MIRACL examples. Obsidian Help supplies an unrelated test.

Reproduce this reduced screen using the first 12 MIRACL work queries per language and the union of their available judged passages (48 queries, 382 documents), then all 58 Help queries and 171 notes. Encode each title and the first 384 Unicode code points of the body together. Score exact cosine, then equal RRF (k=60) over the first 20 dense and 20 FTS5 BM25 hits (OR of Unicode words, title/body weights 2/1). Use the existing metric functions and 10,000 paired bootstrap draws stratified by language, seed 1301. Exploratory intervals are unadjusted for multiple comparisons. This isolates short-text retrieval from production chunking and fusion. No sealed queries or XQuAD entered selection.

## Short-document nDCG@10

| Model                                                                                                                                            | MIRACL dense | MIRACL RRF | Help dense | Help RRF | Help multilingual dense |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | -----------: | ---------: | ---------: | -------: | ----------------------: |
| [E5 small](https://huggingface.co/Xenova/multilingual-e5-small/tree/761b726dd34fb83930e26aab4e9ac3899aa1fa78)                                    |       0.8434 |     0.8176 |     0.7945 |   0.8004 |                  0.5194 |
| [Granite 97M R2](https://huggingface.co/onnx-community/granite-embedding-97m-multilingual-r2-ONNX/tree/536a9f241cb3f02a9c5995a1e708c784bd274859) |       0.7784 |     0.7918 |     0.8356 |   0.8086 |                  0.5915 |
| [EmbeddingGemma](https://huggingface.co/onnx-community/embeddinggemma-300m-ONNX/tree/5090578d9565bb06545b4552f76e6bc2c93e4a66)                   |       0.8307 |     0.8115 |     0.8618 |   0.8465 |                  0.7692 |
| [Harrier 270M](https://huggingface.co/onnx-community/harrier-oss-v1-270m-ONNX/tree/d59c919d0159aea2c19ed7d04288fcdd048d0f9c)                     |       0.7982 |     0.7878 |     0.8316 |   0.8156 |                  0.6029 |
| [GTE base](https://huggingface.co/onnx-community/gte-multilingual-base/tree/2edbf5e672aab465f9ed4c154a8b61791c082c69)                            |       0.8502 |     0.8181 |     0.7934 |   0.8106 |                  0.5418 |
| [Qwen3 0.6B](https://huggingface.co/onnx-community/Qwen3-Embedding-0.6B-ONNX/tree/c25a394dd583836952667c12f008335071b3f43d)                      |       0.7771 |     0.7883 |     0.8161 |   0.8084 |                  0.5750 |

Semantic nDCG@10 by query language and paired change from E5 across both tasks.

| Model          |     RU |     EN |     FI |     JA |             MIRACL Δ [95%] |              Help Δ [95%] |
| -------------- | -----: | -----: | -----: | -----: | -------------------------: | ------------------------: |
| E5 small       | 0.7962 | 0.8204 | 0.8559 | 0.9008 |                          — |                         — |
| Granite 97M R2 | 0.7379 | 0.7340 | 0.8149 | 0.8266 | -0.0650 [-0.1255, -0.0065] |  0.0411 [-0.0007, 0.0855] |
| EmbeddingGemma | 0.8331 | 0.7904 | 0.8431 | 0.8563 |  -0.0126 [-0.0511, 0.0219] |   0.0674 [0.0237, 0.1149] |
| Harrier 270M   | 0.7860 | 0.7434 | 0.8064 | 0.8569 | -0.0452 [-0.0834, -0.0107] |  0.0371 [-0.0062, 0.0810] |
| GTE base       | 0.7447 | 0.8770 | 0.9224 | 0.8567 |   0.0068 [-0.0217, 0.0367] | -0.0011 [-0.0480, 0.0422] |
| Qwen3 0.6B     | 0.6516 | 0.8105 | 0.7878 | 0.8586 | -0.0663 [-0.1221, -0.0126] |  0.0217 [-0.0258, 0.0764] |

## Local CPU and storage costs

| Model          | Dims | Download bytes | Load ms | First ms | Warm p50/p95 ms | Batch s |  CPU s | Peak MiB | DB bytes |
| -------------- | ---: | -------------: | ------: | -------: | --------------: | ------: | -----: | -------: | -------: |
| E5 small       |  384 |      135392016 |     457 |      5.2 |     1.65 / 3.13 |    5.61 |  27.99 |      696 |  1142784 |
| Granite 97M R2 |  384 |      123173845 |     515 |     10.7 |     1.88 / 4.32 |    7.52 |  37.58 |      787 |  1142784 |
| EmbeddingGemma |  768 |      330940405 |     614 |    105.6 |   59.24 / 68.04 |   25.93 | 122.60 |     1710 |  2281472 |
| Harrier 270M   |  640 |      364271130 |     552 |     64.4 |   65.50 / 72.28 |   29.97 | 147.78 |      707 |  2281472 |
| GTE base       |  768 |      357404328 |     788 |     11.4 |     5.53 / 9.97 |   21.68 | 106.63 |     1109 |  2281472 |
| Qwen3 0.6B     | 1024 |      624962643 |     754 |     65.2 |  71.30 / 188.27 |  180.69 | 813.42 |     2086 |  2560000 |

Minimum cosine between the same text in a padded batch and alone was E5 small 0.9991, Granite 97M R2 0.9997, EmbeddingGemma 1.0000, Harrier 270M 1.0000, GTE base 0.9980, Qwen3 0.6B 0.8493.

Run each model offline in a fresh process on Apple M4, 16 GiB, Node 22.23.3, Transformers.js 4.4.0, ONNX Runtime Node 1.31.1, q8 CPU with default threads. Load includes JS import. The first query precedes 106 warm encoder calls. Batch time covers 553 excerpts sorted by character length in groups of four. Database size covers float32 vectors in SQLite only. These single passes cannot establish small timing differences or end-to-end search costs.

Use [E5](https://huggingface.co/intfloat/multilingual-e5-small) query/passage prefixes and masked mean, unprompted [Granite](https://huggingface.co/ibm-granite/granite-embedding-97m-multilingual-r2) and [GTE](https://huggingface.co/Alibaba-NLP/gte-multilingual-base) CLS, and the [Qwen](https://huggingface.co/onnx-community/Qwen3-Embedding-0.6B-ONNX) web-search instruction and last non-padding token. L2-normalize. Use the existing sentence vectors for [Harrier](https://huggingface.co/onnx-community/harrier-oss-v1-270m-ONNX) with its web-search prompt and [EmbeddingGemma](https://huggingface.co/onnx-community/embeddinggemma-300m-ONNX) with search-result and title/text prefixes. All ONNX Community exports downloaded anonymously. [Gemma terms](https://gemma.ai/resources/terms/) include use and distribution conditions.

For eight unequal-length EN/RU/JA/ZH inputs, Python ORT 1.32 and tokenizers 0.22.2 independently reproduced every input ID and mask and matched Node cosine scores within 0.00000032 on the same q8 graphs. Qwen’s strong [batch sensitivity](https://github.com/microsoft/onnxruntime/issues/10111) limits transfer to singleton indexing. The screen does not establish parity with original floating-point weights or other platforms.

[Transformers.js 4.4.0](https://github.com/huggingface/transformers.js/releases/tag/4.4.0) supports per-pipeline environment overrides and pins ORT 1.31.1. [ORT 1.32](https://github.com/microsoft/onnxruntime/releases/tag/v1.32.0) reports large-graph initialization improvements. The [Node package](https://registry.npmjs.org/onnxruntime-node/latest) still reported 1.31.1 on January 2, 2027. The [feature extraction pipeline](https://huggingface.co/docs/transformers.js/en/api/pipelines#featureextractionpipeline) used the same [CPU thread defaults](https://onnxruntime.ai/docs/performance/tune-performance/threading.html) in each run. [Dynamic quantization](https://onnxruntime.ai/docs/performance/model-optimizations/quantization.html) computes activation scales at runtime, one reason to test padded and single inputs separately.

In an additional CPU check with the same E5 inputs, one and four intra-op threads took 13.78 and 8.98 s for the 553 excerpts at batch four. Default threads with batches one and eight took 8.18 and 8.75 s. These single runs under varying host load provide no reason to override automatic thread selection. None of the excerpts required truncation. Full-document boundary behavior and GPU performance of alternative models remain untested.
