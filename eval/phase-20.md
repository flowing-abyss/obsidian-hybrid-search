# Finding evidence in PDFs and Markdown

## Upgrade and use

Install the [desktop plugin](https://github.com/flowing-abyss/obsidian-hybrid-search-plugin/pull/16) first. Stop the previous CLI server before replacing the package, then restart it. For local E5 users a normal `ohs reindex` discovers PDFs already in the vault. The background owner also discovers them at startup. Existing Markdown vectors survive. Expect the initial pass through a library of textbooks to take time. Ctrl+C cancels the operation. Run the same command to resume an incremental pass. Keep a backup of the closed index before upgrading. For rollback, stop the server and restore that snapshot or rebuild with the old version.

```sh
ohs "manual classification paper-specific questions 200" --limit 1 --open
ohs "какую долю свидетельств нашли при объединении" --json
ohs read Qasper.pdf --page 3 --snippet-length 6000
ohs status
```

Search returns one row per file. A PDF may add `page` (physical, one-based) and `pages` (up to three other hits). Open the row or select a different page. In Obsidian, follow `[[Qasper.pdf#page=3]]`. A printed label can differ considerably. In the [SciFact-Open paper](https://aclanthology.org/2022.findings-emnlp.347.pdf#page=4), the viewer shows 4722 on page 4. A title-only match opens at the beginning. An unverified or stale file loses its page target. No viewer offsets or rectangles are inferred. Page reads default to the first 2,000 UTF-16 units and stop at 16,000. The path-only formats keep the raw file path. Raw binary output is disabled.

The [Obsidian CLI](https://obsidian.md/help/cli) on the test host treated the page suffix as part of the filename. The CLI passes the selected vault and a fixed script to Obsidian as separate arguments. The script looks up the file by its encoded path and opens it with the native PDF subpath. There is no shell interpolation or plugin dependency. If the host cannot evaluate this request, the CLI prints the link and attempts to open the file.

Old clients expect text files. A capable client supplies `pdf: true` in JSON-lines search options or MCP search arguments, including Streamable HTTP. The filter applies before the result limit. Wait for the ready message before sending lines.

```json
{ "id": "one", "query": "paper-specific questions", "options": { "pdf": true, "limit": 5 } }
```

MCP `read` accepts `paths` and `page`. In a PDF result without an excerpt the page link can still be valid. A positive threshold remains an explicit cutoff on the current mode's normalized score. The score depends on the candidate list. With disjoint synthetic candidate lists, 0.3 kept 5 of 10 under compact fusion and 10 of 10 under the earlier broad fusion. The default stays zero.

## Local extraction and recovery

The locked npm package includes [PDFium in WebAssembly and third-party notices](https://github.com/hyzyla/pdfium/blob/main/THIRD_PARTY_NOTICES.md) (MIT wrapper, PDFium chromium/8046, no V8 or XFA). Ordinary text PDFs need no OCR installation. For scans, install [Tesseract](https://tesseract-ocr.github.io/tessdoc/Installation.html) with the [English, Russian and orientation data](https://tesseract-ocr.github.io/tessdoc/Data-Files.html). On macOS use `brew install tesseract tesseract-lang`. On Debian use `apt install tesseract-ocr tesseract-ocr-eng tesseract-ocr-rus tesseract-ocr-osd`. Check `tesseract --list-langs` in the launching environment for eng, rus and osd. Restart the server after changing PATH. No scan or language pack is downloaded by the plugin. A configured remote embedding endpoint requires explicit `OBSIDIAN_PDF_REMOTE=true` to process PDF text. The local OCR process receives only a raster on standard input.

The worker normalizes line endings, soft hyphens, common ligatures and NFC. Substantial embedded text takes priority. Sparse image and form pages or a high density of invalid characters can trigger an orientation-aware OCR pass. An empty raster is skipped. OCR replaces the layer when it recovers substantial text or repairs suspect encoding. Scans with no readable text produce an error. If OCR is unavailable, surviving text from mixed documents remains searchable with a partial coverage warning. Check `status.pdf.unreadable_pages` and `indexing_errors`. Use `ohs reindex --errors` for failures and `ohs reindex book.pdf --force` for partially covered files after repairing OCR. Clean scans with a valid hidden layer can bypass OCR. Dense broken encodings, formulas, diagrams, partly scanned prose next to long selectable text, dehyphenation and reading order remain limitations.

The limits per PDF are 192 MiB input, 5,000 pages, 256,000 UTF-16 units on one page and 16 million overall. A raster is at most 4,096 pixels on a side and 8 megapixels. The OCR subprocess has 30 seconds. Extraction has 15 minutes or 45 seconds for one page. Worker heap limits do not bound all native or WASM allocations. Treat resource-intensive or hostile files accordingly. A failed forced rebuild leaves the published snapshot intact.

## How page results work

The derived tables appear on first PDF publication under the existing write lease. Page spans refer to the filtered UTF-16 projection. A page may split into multiple embedding inputs but an input cannot cross a page. A file digest includes the extractor policy. Input digests include the endpoint, model, token budget and prepared model input, so an inserted page can preserve unrelated vectors. A forced rebuild refreshes them. Triggers own the [contentless page FTS5 index](https://www.sqlite.org/fts5.html#contentless_delete_tables). Page rows contain hashes, spans, optional projection ranges and coverage flags. The existing per-document excerpt limit stays at the smaller of half the body and 300 UTF-16 units.

Search reads the selected page, checks source and projection hashes and rechecks file identity. The first request may read the entire binary to verify it. Later page reads can reuse up to 12 recently opened parser handles with a combined input budget of 384 MiB and a 30-second idle timeout. Extracted page text has a separate bound of 128 pages or 2,097,152 UTF-16 units. An uncached scan uses only the overlap with the bounded excerpt. Explicit reads may repeat OCR. Requesting zero snippet length still verifies the file. The result cache tracks source fingerprints.

The same multilingual E5 q8 and adaptive reciprocal rank fusion apply. A unique contiguous phrase of 3–32 tokens in a mixed vault gets an additional vote unless an exact title or alias wins. When both arms find a PDF, keep the semantic page by default. A verbatim phrase can select its own page. Retain the other arm among the links. A second bounded vector pass excluding confirmed minima can avoid a full scalar pass. Candidates tied with the last neighbor remain uncertified. See [the exhaustive oracle](../test/knn-document-oracle.test.ts).

## Evaluation

Use [the science runner](../fixtures/science/README.md) for in-paper evidence and open scientific claims and [the books runner](../fixtures/books/README.md) for authentic PDF pages and note competition. Keep datasets outside your personal vault. The test suite uses generated inputs. To compare OCR on generated scans with optional Apple Vision, choose a local Cyrillic-capable font and an empty directory.

```sh
swiftc -O eval/pdf/vision.swift -o /tmp/ohs-vision
python3 eval/pdf/scans.py /tmp/ohs-scans "/System/Library/Fonts/Supplemental/Arial.ttf" /tmp/ohs-vision
```

On other systems omit the final argument and Swift step. Python needs NumPy and Pillow. Neither is required by search.

## Results on 2 January 2027

The [science report](./science.md) covers retrieval from 12,236 and 14,236 abstracts and navigation within papers. The book comparison used six textbooks in seven files, two papers and 16 original notes. On an Apple M4 with 16 GiB, the mixed database took 20,512,768 bytes for 7,955 vectors and 3,143 physical pages. OCR ran on nine pages and supplied six replacement layers. All 89 textual marker sets survived extraction. A separate check on the publicly known geometry example lost the visible theorem number 131 under PDFium. PDF.js preserved it.

For the comparison, both engines used the same page text and E5 model. We froze the release candidate on the work split. Choosing the first lexical page whenever available improved the book work sample from 36 to 41 exact jumps out of 74 but reduced exact jumps in QASPER from 42 to 32 out of 85. We kept semantic priority and added a vote for unique phrases. This recovered two displaced quotes out of 16 personal work queries without changing primary pages on either work set.

| Held-out questions         | File first | Page first, simple to final | Correct primary in top ten | Page reachable with alternatives |
| -------------------------- | ---------: | --------------------------: | -------------------------: | -------------------------------: |
| Geometry and Yawp          |      23/36 |                  16 → 19/36 |                      23/36 |                            27/36 |
| QASPER, within one article |      Given |                  13 → 13/33 |         See science report |                            29/33 |

The paired book difference was +8.33 percentage points with a 95% interval of [0, 19.44] from 10,000 resamples of the 26 fact groups. File nDCG@10 stayed at 0.7852 and MRR@10 at 0.7353. Improvements came from a sector in Geometry and the whiskey and Cherokee questions in Yawp. Only 2/9 Russian questions about the English book and 1/7 English questions about the Russian book hit the correct primary page. Same-language results were 9/11 Russian and 7/9 English. The first file was correct on 11/11, 8/9, 3/9 and 1/7 in RU→RU, EN→EN, RU→EN and EN→RU respectively. Translation remains a major limitation.

All 16 held-out personal queries found the target first in the Markdown collection with either engine. Both PDF implementations reached 14/16 in the mixed collection. Each language lost one answer to second place. A geometry page displaced an idea and a history page displaced an ambiguous journal entry. Names and quotes stayed at 4/4 each. The 95% interval for the effect of adding publications was [−31.25, 0] percentage points. Public test data measure this specific collection and cannot establish the same rates for other vaults.
