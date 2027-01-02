import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ContentProjection } from './content-ignore.js';
import type { ExtractedDocument, PdfSpan } from './document.js';
import { projectionParts } from './document.js';

export const pdfVersion = 'pdfium-3.0.1-tess-v1';
export const pdfLimit = 192 * 1024 * 1024;

export function isPdf(file: string) {
  return /\.pdf$/i.test(file);
}

interface Extraction {
  title: string;
  pages: { text: string; ocr: boolean; unreadable?: boolean; unavailable?: boolean }[];
}
interface Raster {
  raster: Uint8Array;
  width: number;
  height: number;
}

function localOcr() {
  const name = process.platform === 'win32' ? 'tesseract.exe' : 'tesseract';
  for (const directory of process.env.PATH?.split(path.delimiter) ?? []) {
    if (!path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue along PATH, excluding relative and empty entries.
    }
  }
  throw Object.assign(
    new Error('Local OCR unavailable. Install Tesseract with eng, rus and osd data on PATH.'),
    { cause: { code: 'ENOENT' } },
  );
}

async function recognize({ raster, width, height }: Raster, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    // Tesseract accepts a PGM stream. Neither source paths nor file contents
    // are passed as process arguments or written to temporary files.
    const child = spawn(
      localOcr(),
      ['stdin', 'stdout', '-l', 'eng+rus', '--psm', '1', '--dpi', '216'],
      {
        signal,
        timeout: 30_000,
        killSignal: 'SIGKILL',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let text = '';
    let diagnostic = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (s: string) => {
      if (diagnostic.length < 2048) diagnostic += s;
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (s: string) => {
      text += s;
      if (text.length > 256_000) child.kill('SIGKILL');
    });
    function failed(cause?: unknown) {
      reject(
        new Error(
          'Local OCR failed. Install Tesseract with eng, rus and osd data on PATH, then run ohs reindex --errors.',
          { cause },
        ),
      );
    }
    child.once('error', failed);
    // Language loading can fail while a large raster is still in the pipe.
    // Wait for stderr to drain before classifying a premature close.
    let pipeError: Error | undefined;
    child.stdin.once('error', (error) => {
      pipeError = error;
    });
    child.once('close', (code) => {
      if (/Error opening data file|Failed loading language/i.test(diagnostic))
        failed({ code: 'ENOENT' });
      else if (code === 0 && !pipeError) resolve(text);
      else failed(pipeError);
    });
    child.stdin.write(`P5\n${width} ${height}\n255\n`);
    child.stdin.end(raster);
  });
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

export async function pdfDocument(
  data: Uint8Array,
  name: string,
  signal: AbortSignal,
  project?: (text: string) => Promise<ContentProjection>,
): Promise<ExtractedDocument> {
  const { title, pages } = await extractPdf(data, signal);
  if (pages.some((p) => p.unavailable)) {
    const message =
      'Local OCR unavailable. Install Tesseract with eng, rus and osd data on PATH. Run ohs reindex --force to restore missing pages.';
    if (!pages.some((p) => p.text)) throw new Error(message);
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
      ocr: page.ocr,
      unreadable: page.unreadable,
      parts: projectionParts(projection),
    });
    strings.push(text);
    offset += text.length + 1;
  }
  const text = strings.join('\n');
  if (!text.trim() && spans.some((p) => p.unreadable))
    throw new Error('Local OCR found no readable text. Check the scan and language data.');
  return {
    title: title || name,
    text,
    pdf: spans,
    aliases: title && title !== name ? [name] : [],
    segments: spans.map(({ start, end }, i) => ({ start, end, page: i + 1 })),
  };
}
