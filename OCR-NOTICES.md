# Local PDF recognition

The npm archive includes the WebAssembly runtime from
[tesseract.js-core 7.0.0](https://www.npmjs.com/package/tesseract.js-core/v/7.0.0)
and the language packages listed below. The JavaScript API is
[Tesseract.js 7.0.0](https://github.com/naptha/tesseract.js/tree/v7.0.0).
Both projects use Apache-2.0. See the included node_modules/tesseract.js-core/LICENSE.
The opt-in donation prompt is unnecessary for recognition.

The [naptha/tessdata](https://github.com/naptha/tessdata) npm wrappers declare MIT.
The underlying [Tesseract data](https://github.com/tesseract-ocr/tessdata) use
Apache-2.0. OHS reads the 4.0.0_best_int directory of each package and checks
the SHA-256 digest after decompression. The lockfile records npm tarball integrity.

| Package                      | Use         | SHA-256 of traineddata                                           |
| ---------------------------- | ----------- | ---------------------------------------------------------------- |
| @tesseract.js-data/eng@1.0.0 | English     | 5dc5d8d640a212c9d6184921ba103b186f50e0fed9ee716c53e6b312b400d747 |
| @tesseract.js-data/rus@1.0.0 | Russian     | eb9be824435f6bb0f993925acb85fd842c8418d6db7613c818e749e619a1ad6d |
| @tesseract.js-data/osd@1.0.0 | Orientation | 9cf5d576fcc47564f11265841e5ca839001e7e6f38ff7f7aacf46d15a96b00ff |

The OCR worker stages only verified English and Russian models in a private
temporary directory during initialization and loads orientation data into
WASM memory. It never uses the Tesseract executable or a download URL.
The first use of the separate local embedding model may need network access.
Recognition is best effort. Use `ohs status` for incomplete coverage and
`ohs reindex --errors` after correcting a failed source or installation.
