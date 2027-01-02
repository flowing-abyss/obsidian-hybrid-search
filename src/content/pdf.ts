import { spawn } from 'node:child_process';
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
  pages: { text: string; ocr: boolean; unreadable?: boolean }[];
}
interface Raster {
  raster: Uint8Array;
  width: number;
  height: number;
}

async function recognize({ raster, width, height }: Raster, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    // Tesseract accepts a PGM stream. Neither source paths nor file contents
    // are passed as process arguments or written to temporary files.
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- installed local OCR executable, constant argv and no shell
    const child = spawn('tesseract', ['stdin', 'stdout', '-l', 'eng+rus', '--dpi', '216'], {
      signal,
      timeout: 30_000,
      killSignal: 'SIGKILL',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let text = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (s: string) => {
      text += s;
      if (text.length > 256_000) child.kill('SIGKILL');
    });
    function failed(cause?: unknown) {
      reject(
        new Error(
          'Local OCR failed. Install Tesseract with eng and rus data on PATH, then run ohs reindex --errors.',
          { cause },
        ),
      );
    }
    child.once('error', failed);
    child.once('close', (code) => {
      if (code === 0) resolve(text);
      else failed();
    });
    child.stdin.once('error', failed);
    child.stdin.write(`P5\n${width} ${height}\n255\n`);
    child.stdin.end(raster);
  });
}

export async function extractPdf(
  data: Uint8Array,
  signal: AbortSignal,
  page?: number,
  ocr = true,
): Promise<Extraction> {
  signal.throwIfAborted();
  if (data.length > pdfLimit) throw new Error('PDF exceeds 192 MiB');
  if (!Buffer.from(data.subarray(0, 1024)).includes('%PDF-')) throw new Error('Invalid PDF header');
  const controller = new AbortController();
  const stop = AbortSignal.any([
    signal,
    controller.signal,
    AbortSignal.timeout(page ? 45_000 : 900_000),
  ]);
  const worker = new Worker(
    new URL(
      import.meta.url.endsWith('.ts') ? './pdf-worker.ts' : './pdf-worker.js',
      import.meta.url,
    ),
    {
      workerData: { data, page, recognize: ocr },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
      execArgv: [],
      stdout: true,
      stderr: true,
    },
  );
  worker.stdout.resume();
  worker.stderr.resume();
  try {
    return await new Promise<Extraction>((resolve, reject) => {
      stop.addEventListener(
        'abort',
        () => reject(new Error('PDF extraction aborted or timed out', { cause: stop.reason })),
        { once: true },
      );
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('PDF extraction worker stopped unexpectedly')));
      worker.on('message', (message: Extraction | Raster | { error: string }) => {
        if ('error' in message) reject(new Error(message.error));
        else if ('raster' in message)
          void recognize(message, stop)
            .then((text) => worker.postMessage(text))
            .catch(reject);
        else resolve(message);
      });
    });
  } finally {
    controller.abort();
    await worker.terminate();
  }
}

export async function pdfDocument(
  data: Uint8Array,
  name: string,
  signal: AbortSignal,
  project?: (text: string) => Promise<ContentProjection>,
): Promise<ExtractedDocument> {
  const { title, pages } = await extractPdf(data, signal);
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
