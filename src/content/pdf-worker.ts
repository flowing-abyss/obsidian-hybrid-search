import { PDFiumLibrary, type PDFiumDocument, type PDFiumPage } from '@hyzyla/pdfium';
import { once } from 'node:events';
import { parentPort, workerData } from 'node:worker_threads';

import type { PDFDocument } from 'pdf-lib';
import type { PdfMark } from './document.js';

interface Job {
  data?: Uint8Array;
  key?: string;
  page?: number;
  recognize: boolean;
}

function clean(text: string) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u00ad\ufffe]\s*/gu, '')
    .replace(/[ﬀ-ﬆ]/gu, (c) => c.normalize('NFKC'))
    .normalize('NFC')
    .replace(/\p{Cc}/gu, (c) => (c === '\n' ? '\n' : ' '))
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
}

function needsRaster(page: PDFiumPage, text: string) {
  const count = text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
  if ((text.match(/[\ufffd\p{Co}]/gu)?.length ?? 0) > Math.max(2, count / 5)) return true;
  if (count > 400) return false;
  const { originalWidth, originalHeight } = page.getOriginalSize();
  for (const object of page.objects()) {
    if (count <= 60 && (object.type === 'image' || object.type === 'form')) return true;
    if (object.type === 'image' && imageArea(page, object) > originalWidth * originalHeight * 0.48)
      return true;
  }
  return count === 0 && page.getObjectCount() > 0;
}

async function extract(page: PDFiumPage, recognize: boolean) {
  const text = clean(page.getText());
  if (!recognize || !needsRaster(page, text)) return { text, ocr: false };
  const { originalWidth: w, originalHeight: h } = page.getOriginalSize();
  const scale = Math.min(3, 4096 / w, 4096 / h, Math.sqrt(8_000_000 / (w * h)));
  if (!(w > 0 && h > 0 && Number.isFinite(scale) && w * scale >= 1 && h * scale >= 1))
    throw new Error('Invalid PDF page dimensions');
  const { data, width, height } = await page.render({
    scale,
    colorSpace: 'Gray',
    renderFormFields: false,
  });
  if (data.length !== width * height) throw new Error('Unexpected PDF raster size');
  if (!data.some((pixel) => pixel < 220)) return { text, ocr: false };
  const reply = once(parentPort!, 'message');
  parentPort!.postMessage({ raster: data, width, height });
  const [recognized] = (await reply) as [string | null];
  if (recognized === null) return { text, ocr: false, unavailable: true, unreadable: true };
  const candidate = clean(recognized);
  if (!candidate && !text) return { text, ocr: false, unreadable: true };
  if (text && !/[\ufffd\p{Co}]/u.test(text)) {
    const tokens = (value: string) => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const known = new Set(tokens(text));
    const extra = candidate
      .split('\n')
      .filter((line) => {
        const words = tokens(line);
        return (
          words.length > 0 && words.filter((word) => !known.has(word)).length >= words.length * 0.4
        );
      })
      .join('\n');
    if (extra) return { text: text + '\n' + extra, ocr: true };
    return { text, ocr: false };
  }
  // Prefer OCR over a broken embedded font map.
  return { text: candidate || text, ocr: !!candidate };
}

// @hyzyla/pdfium 3.0.1 exposes page objects but no annotation or image
// bounds wrapper. Keep native handles and ownership inside this worker.
interface NativePage {
  pageIdx: number;
  module: {
    HEAPF32: Float32Array;
    HEAPU8: Uint8Array;
    _malloc: (size: number) => number;
    _free: (ptr: number) => void;
    _FPDFPageObj_GetBounds: (
      obj: number,
      left: number,
      bottom: number,
      right: number,
      top: number,
    ) => number;
    _FPDFPage_GetAnnotCount: (page: number) => number;
    _FPDFPage_GetAnnot: (page: number, index: number) => number;
    _FPDFAnnot_GetSubtype: (annot: number) => number;
    _FPDFPage_CloseAnnot: (annot: number) => void;
    _FPDFText_LoadPage: (page: number) => number;
    _FPDFText_ClosePage: (page: number) => void;
    _FPDFText_GetBoundedText: (
      page: number,
      left: number,
      top: number,
      right: number,
      bottom: number,
      ptr: number,
      size: number,
    ) => number;
  };
}

function imageArea(page: PDFiumPage, object: unknown) {
  const { module: m } = page as unknown as NativePage;
  const ptr = m._malloc(16);
  try {
    if (
      !m._FPDFPageObj_GetBounds(
        (object as { objectIdx: number }).objectIdx,
        ptr,
        ptr + 4,
        ptr + 8,
        ptr + 12,
      )
    )
      return 0;
    const a = ptr / 4,
      f = m.HEAPF32;
    return Math.abs((f[a + 2]! - f[a]!) * (f[a + 3]! - f[a + 1]!));
  } finally {
    m._free(ptr);
  }
}

function hasMarkup(page: PDFiumPage) {
  const { module: m, pageIdx } = page as unknown as NativePage;
  const count = m._FPDFPage_GetAnnotCount(pageIdx);
  if (count > 4096) throw new Error('PDF exceeds annotation limit');
  for (let i = 0; i < count; i++) {
    const a = m._FPDFPage_GetAnnot(pageIdx, i);
    if (!a) continue;
    try {
      const type = m._FPDFAnnot_GetSubtype(a);
      if (type !== 2 && type !== 16 && type !== 20) return true; // link, popup, widget
    } finally {
      m._FPDFPage_CloseAnnot(a);
    }
  }
  return false;
}

function selectedText(page: PDFiumPage, coords: number[]) {
  const { module: m, pageIdx } = page as unknown as NativePage;
  const text = m._FPDFText_LoadPage(pageIdx);
  if (!text) return '';
  const ptr = m._malloc(8192);
  const lines: string[] = [];
  try {
    for (let i = 0; i + 8 <= coords.length; i += 8) {
      const quad = coords.slice(i, i + 8);
      const xs = quad.filter((_, k) => k % 2 === 0),
        ys = quad.filter((_, k) => k % 2 !== 0);
      const n = m._FPDFText_GetBoundedText(
        text,
        Math.min(...xs),
        Math.max(...ys),
        Math.max(...xs),
        Math.min(...ys),
        ptr,
        4096,
      );
      if (n > 0 && n <= 4096)
        lines.push(Buffer.from(m.HEAPU8.subarray(ptr, ptr + n * 2)).toString('utf16le'));
    }
    return clean(lines.join(' '));
  } finally {
    m._free(ptr);
    m._FPDFText_ClosePage(text);
  }
}

// PDF.js addresses indirect objects as 123R or 123R2. /NM is only a
// page-local name. Read references lazily, only in documents with markup.
async function annotated(page: PDFiumPage, body: string, source: PDFDocument, index: number) {
  const { PDFName, PDFString, PDFHexString, PDFArray, PDFDict, PDFNumber, PDFRef } =
    await import('pdf-lib');
  const list = source.getPage(index).node.Annots();
  const marks: PdfMark[] = [];
  let text = body;
  function add(value: string, id?: string, highlight = false) {
    if (!value) return;
    let start = text.indexOf(value);
    if (start < 0) {
      if (highlight) return;
      start = text.length + (text ? 1 : 0);
      text += (text ? '\n' : '') + value;
    }
    if (text.length > 256000) throw new Error('PDF text exceeds extraction limit');
    const unique = text.lastIndexOf(value) === start;
    if (unique) marks.push({ start, end: start + value.length, id });
  }
  for (let i = 0; list && i < Math.min(4096, list.size()); i++) {
    const item = list.lookup(i);
    if (!(item instanceof PDFDict)) continue;
    const type = String(item.get(PDFName.of('Subtype')));
    if (
      !/^\/(?:Text|FreeText|Highlight|StrikeOut|Squiggly|Underline|Ink|Square|Circle|Stamp|Line|Polygon|PolyLine|Caret)$/.test(
        type,
      )
    )
      continue;
    const ref = list.get(i);
    const id =
      ref instanceof PDFRef
        ? String(ref.objectNumber) + 'R' + (ref.generationNumber || '')
        : undefined;
    const note = item.lookup(PDFName.of('Contents'));
    if (note instanceof PDFString || note instanceof PDFHexString)
      add(clean(note.decodeText()), id);
    const pts = item.lookup(PDFName.of('QuadPoints'));
    if (pts instanceof PDFArray && pts.size() <= 2048) {
      const coords = pts.asArray().map((n) => (n instanceof PDFNumber ? n.asNumber() : NaN));
      if (coords.every(Number.isFinite)) add(selectedText(page, coords), id, true);
    }
  }
  return { text, marks };
}

const documents = new Map<string, { doc: PDFiumDocument; bytes: number; source: Uint8Array }>();
let size = 0;
async function open(lib: PDFiumLibrary, job: Job) {
  if (job.key) {
    const cached = documents.get(job.key);
    if (cached) {
      documents.delete(job.key);
      documents.set(job.key, cached);
      return cached.doc;
    }
  }
  if (!job.data) throw new Error('PDF cache expired');
  while (documents.size >= 12 || size + job.data.byteLength > 384 * 1024 * 1024) {
    const key = documents.keys().next().value!;
    const evicted = documents.get(key)!;
    documents.delete(key);
    size -= evicted.bytes;
    evicted.doc.destroy();
  }
  const doc = await lib.loadDocument(job.data);
  if (job.key) {
    documents.set(job.key, { doc, bytes: job.data.byteLength, source: job.data });
    size += job.data.byteLength;
  }
  return doc;
}

async function run(lib: PDFiumLibrary, job: Job) {
  const doc = await open(lib, job);
  try {
    const count = doc.getPageCount();
    if (count < 1 || count > 5000) throw new Error('PDF exceeds the 1–5000 page limit');
    if (
      job.page !== undefined &&
      (!Number.isSafeInteger(job.page) || job.page < 1 || job.page > count)
    )
      throw new Error('PDF page outside document');
    const pages = [];
    let annotations: PDFDocument | undefined;
    let units = 0;
    for (let i = job.page ?? 1; i <= (job.page ?? count); i++) {
      const page = doc.getPage(i - 1);
      try {
        const part = await extract(page, job.recognize);
        let marked;
        if (hasMarkup(page)) {
          try {
            const input = job.data ?? documents.get(job.key!)?.source;
            if (input) {
              annotations ??= await (
                await import('pdf-lib')
              ).PDFDocument.load(input, { updateMetadata: false, capNumbers: true });
              if (annotations.getPageCount() === count)
                marked = await annotated(page, part.text, annotations, i - 1);
            }
          } catch {
            if (!job.page) throw new Error('PDF annotation extraction failed');
          }
        }
        units += marked?.text.length ?? part.text.length;
        if (part.text.length > 256_000 || units > 16_000_000)
          throw new Error('PDF text exceeds extraction limit');
        pages.push(marked ? { ...part, ...marked } : part);
      } finally {
        page.close();
      }
    }
    const title = clean(doc.getMetaText('Title') ?? '').slice(0, 256);
    return { pages, title, keys: [...documents.keys()] };
  } finally {
    if (!job.key) doc.destroy();
  }
}

async function serve() {
  if (workerData != null)
    throw new Error('PDF worker version changed. Restart the search process.');
  const lib = await PDFiumLibrary.init();
  for (;;) {
    const [job] = (await once(parentPort!, 'message')) as [Job];
    const result = await run(lib, job);
    parentPort!.postMessage(result);
  }
}
serve().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : '';
  parentPort!.postMessage({
    error: /^(PDF |Invalid PDF|Unexpected PDF)/.test(message)
      ? message
      : 'Cannot parse PDF. Check for damage or password protection.',
  });
});
