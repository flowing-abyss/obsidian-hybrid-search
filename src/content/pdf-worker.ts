import { PDFiumLibrary, type PDFiumDocument, type PDFiumPage } from '@hyzyla/pdfium';
import { once } from 'node:events';
import { parentPort, workerData } from 'node:worker_threads';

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
  if (count > 60) return false;
  for (const object of page.objects()) {
    if (object.type === 'image' || object.type === 'form') return true;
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
  // Keep the embedded layer intact unless OCR recovers substantial extra text.
  if (candidate.length <= text.length * 1.35 && !/[\ufffd\p{Co}]/u.test(text))
    return { text, ocr: false };
  return { text: candidate || text, ocr: !!candidate };
}

const documents = new Map<string, { doc: PDFiumDocument; bytes: number }>();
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
  while (documents.size >= 12 || size + job.data.byteLength > 256 * 1024 * 1024) {
    const key = documents.keys().next().value!;
    const evicted = documents.get(key)!;
    documents.delete(key);
    size -= evicted.bytes;
    evicted.doc.destroy();
  }
  const doc = await lib.loadDocument(job.data);
  if (job.key) {
    documents.set(job.key, { doc, bytes: job.data.byteLength });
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
    let units = 0;
    for (let i = job.page ?? 1; i <= (job.page ?? count); i++) {
      const page = doc.getPage(i - 1);
      try {
        const part = await extract(page, job.recognize);
        units += part.text.length;
        if (part.text.length > 256_000 || units > 16_000_000)
          throw new Error('PDF text exceeds extraction limit');
        pages.push(part);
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
