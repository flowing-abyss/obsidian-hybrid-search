import { Worker } from 'node:worker_threads';
import type { ContentProjection } from './content-ignore.js';
import type { ExtractedDocument, PdfMark, PdfSpan } from './document.js';
import { projectionParts } from './document.js';
import { recognize, type Raster } from './ocr.js';
import { DocumentExtractionError } from './publication.js';

export const pdfVersion = 'pdfium-3.0.1-tess7-annotations-v2';
export const pdfLimit = 192 * 1024 * 1024;

export function isPdf(file: string) {
  return /\.pdf$/i.test(file);
}

interface Extraction {
  title: string;
  pages: {
    marks?: PdfMark[];
    text: string;
    ocr: boolean;
    unreadable?: boolean;
    unavailable?: boolean;
  }[];
}
function makeWorker() {
  const worker = new Worker(
    new URL(
      import.meta.url.endsWith('.ts') ? './pdf-worker.ts' : './pdf-worker.js',
      import.meta.url,
    ),
    {
      resourceLimits: { maxOldGenerationSizeMb: 256 },
      execArgv: [],
      stdout: true,
      stderr: true,
    },
  );
  // Consuming these streams would keep the idle worker's MessagePort referenced.
  // PDFium has no application output. Keep parser diagnostics off the JSON wire.
  return worker;
}

interface Reader {
  worker: Worker;
  keys: Set<string>;
  timer?: NodeJS.Timeout;
}
let idle: Reader | undefined;

export async function extractPdf(
  input: Uint8Array | { key: string; load: () => Promise<Uint8Array> },
  signal: AbortSignal,
  page?: number,
  ocr = true,
): Promise<Extraction> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const stop = AbortSignal.any([
    signal,
    controller.signal,
    AbortSignal.timeout(page ? 45_000 : 900_000),
  ]);
  // Only a verified, page-specific read can retain its parser. Bulk jobs
  // have a separate lifetime and never displace a reader during indexing.
  const key = input instanceof Uint8Array ? undefined : input.key;
  const reader: Reader = (key && idle) || { worker: makeWorker(), keys: new Set() };
  if (reader === idle) {
    idle = undefined;
    reader.worker.removeAllListeners('error');
    reader.worker.removeAllListeners('exit');
  }
  const { worker } = reader;
  clearTimeout(reader.timer);
  worker.ref();
  let retain = false;
  try {
    const result = await new Promise<Extraction & { keys: string[] }>((resolve, reject) => {
      stop.addEventListener(
        'abort',
        () => reject(new Error('PDF extraction aborted or timed out', { cause: stop.reason })),
        { once: true },
      );
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('PDF extraction worker stopped unexpectedly')));
      let unavailable = false;
      worker.on(
        'message',
        (message: (Extraction & { keys: string[] }) | Raster | { error: string }) => {
          if ('error' in message) reject(new Error(message.error));
          else if ('raster' in message) {
            if (unavailable) worker.postMessage(null);
            else
              void recognize(message, stop)
                .then((text) => worker.postMessage(text))
                .catch((error: unknown) => {
                  if (
                    !key &&
                    !stop.aborted &&
                    error instanceof Error &&
                    (error.cause as NodeJS.ErrnoException)?.code === 'ENOENT'
                  ) {
                    unavailable = true;
                    worker.postMessage(null);
                  } else
                    reject(
                      error instanceof Error
                        ? error
                        : new Error('Local OCR failed', { cause: error }),
                    );
                });
          } else resolve(message);
        },
      );
      const send = (data?: Uint8Array) => {
        stop.throwIfAborted();
        if (data) {
          if (data.length > pdfLimit) throw new Error('PDF exceeds 192 MiB');
          if (!Buffer.from(data.subarray(0, 1024)).includes('%PDF-'))
            throw new Error('Invalid PDF header');
        }
        // Only a buffer owned by this read can be transferred.
        const transfer =
          key &&
          data &&
          data.buffer instanceof ArrayBuffer &&
          data.byteLength === data.buffer.byteLength
            ? [data.buffer]
            : [];
        worker.postMessage({ data, key, page, recognize: ocr }, transfer);
      };
      if (input instanceof Uint8Array) send(input);
      else if (reader.keys.has(input.key)) send();
      else void input.load().then(send).catch(reject);
    });
    if (key && !idle) {
      reader.keys = new Set(result.keys);
      retain = true;
    }
    return { pages: result.pages, title: result.title };
  } finally {
    controller.abort();
    if (retain) {
      worker.removeAllListeners('message');
      worker.removeAllListeners('error');
      worker.removeAllListeners('exit');
      const release = () => {
        if (idle !== reader) return;
        idle = undefined;
        void worker.terminate();
      };
      worker.once('error', release);
      worker.once('exit', release);
      worker.unref();
      idle = reader;
      reader.timer = setTimeout(release, 30000).unref();
    } else await worker.terminate();
  }
}

// Only extraction failures may be isolated during a staged rebuild. Filters,
// embedding providers, storage and cancellation must still abort publication.
export class PdfExtractionError extends DocumentExtractionError {}

export async function pdfDocument(
  data: Uint8Array,
  name: string,
  signal: AbortSignal,
  project?: (text: string) => Promise<ContentProjection>,
): Promise<ExtractedDocument> {
  const { title, pages } = await extractPdf(data, signal).catch((cause: unknown) => {
    signal.throwIfAborted();
    throw new PdfExtractionError(cause instanceof Error ? cause.message : 'Cannot read PDF.', {
      cause,
    });
  });
  if (pages.some((p) => p.unavailable)) {
    const message =
      'Local OCR unavailable. Check the OHS installation. Retry with ohs reindex --errors.';
    if (!pages.some((p) => p.text)) throw new PdfExtractionError(message);
    process.stderr.write('[PDF] Partial coverage. ' + message + '\n');
  }
  const spans: PdfSpan[] = [];
  const strings: string[] = [];
  let offset = 0;
  for (const page of pages) {
    signal.throwIfAborted();
    const projection = await project?.(page.text);
    const text = projection?.text ?? page.text;
    spans.push({
      start: offset,
      end: offset + text.length,
      // Ranges are local to the unfiltered page. Never attach a shifted
      // annotation to an unrelated excerpt after content exclusions.
      ...(text === page.text && page.marks?.length ? { marks: page.marks } : {}),
      ocr: page.ocr,
      unreadable: page.unreadable,
      parts: projectionParts(projection),
    });
    strings.push(text);
    offset += text.length + 1;
  }
  const text = strings.join('\n');
  if (!text.trim() && spans.some((p) => p.unreadable))
    throw new PdfExtractionError(
      'Tesseract found no readable text. Check the scan and retry with ohs reindex --errors.',
    );
  return {
    title: title || name,
    text,
    pdf: spans,
    aliases: title && title !== name ? [name] : [],
    segments: spans.map(({ start, end }, i) => ({ start, end, page: i + 1 })),
  };
}
