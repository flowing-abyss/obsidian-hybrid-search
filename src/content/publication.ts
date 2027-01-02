import { Worker } from 'node:worker_threads';
import type { BookSection, ExtractedBook } from './book.js';
import type { ContentProjection } from './content-ignore.js';
import { projectionParts, type ExtractedDocument, type PdfMark, type PdfSpan } from './document.js';

export const bookVersion = 'publication-v1';
export const bookLimit = 64 * 1024 * 1024;
export class DocumentExtractionError extends Error {}

// Only the parser code survives a short burst of requests. A worker handles
// one file at a time and is discarded on any error, timeout or cancellation.
let idle: { worker: Worker; timer: NodeJS.Timeout } | undefined;
function acquire() {
  if (idle) {
    const { worker, timer } = idle;
    idle = undefined;
    clearTimeout(timer);
    worker.removeAllListeners('error');
    worker.removeAllListeners('exit');
    worker.ref();
    return worker;
  }
  return new Worker(
    new URL(
      import.meta.url.endsWith('.ts') ? './publication-worker.ts' : './publication-worker.js',
      import.meta.url,
    ),
    {
      resourceLimits: { maxOldGenerationSizeMb: 256 },
      execArgv: [],
      stdout: true,
      stderr: true,
    },
  );
}

function release(worker: Worker) {
  const forget = () => {
    if (idle?.worker === worker) idle = undefined;
  };
  const timer = setTimeout(() => {
    forget();
    void worker.terminate();
  }, 3000).unref();
  idle = { worker, timer };
  worker.once('exit', forget);
  worker.once('error', forget);
  worker.unref();
}

export async function parsePublication(data: Uint8Array, extension: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (data.byteLength > bookLimit) throw new DocumentExtractionError('Document exceeds 64 MiB.');
  const worker = acquire();
  const stop = AbortSignal.any([signal, AbortSignal.timeout(45000)]);
  const listener = new AbortController();
  let reusable = false;
  try {
    const result = await new Promise<ExtractedBook>((resolve, reject) => {
      const fail = (cause: unknown) =>
        reject(new DocumentExtractionError('Document extraction failed or timed out.', { cause }));
      stop.addEventListener('abort', () => fail(stop.reason), {
        once: true,
        signal: listener.signal,
      });
      worker.once('exit', fail);
      worker.once('error', fail);
      worker.once('message', ({ book, error }: { book: ExtractedBook; error?: string }) => {
        if (error) reject(new DocumentExtractionError(error));
        else resolve(book);
      });
      worker.postMessage({ data, extension });
    });
    reusable = true;
    return result;
  } finally {
    listener.abort();
    if (reusable && !idle && data.byteLength <= 16 * 1024 * 1024) {
      worker.removeAllListeners('exit');
      worker.removeAllListeners('error');
      release(worker);
    } else await worker.terminate();
  }
}

export function projectSection(section: BookSection) {
  const marks: PdfMark[] = [];
  let text = section.text;
  for (const mark of section.marks ?? []) {
    if (!mark.exact || text.slice(mark.start, mark.end) !== mark.exact) continue;
    const { start, end, id } = mark;
    marks.push({ start, end, id });
    const comment = mark.comment.trim();
    if (!comment) continue;
    const offset = text.length + 1;
    text += '\n' + comment;
    marks.push({ start: offset, end: text.length, id });
  }
  return { text, marks };
}

export async function publicationDocument(
  data: Uint8Array,
  extension: string,
  name: string,
  signal: AbortSignal,
  project?: (text: string) => Promise<ContentProjection>,
): Promise<ExtractedDocument> {
  const book = await parsePublication(data, extension, signal);
  const sections: PdfSpan[] = [];
  const strings: string[] = [];
  let start = 0;
  for (const section of book.sections) {
    signal.throwIfAborted();
    const raw = projectSection(section);
    const projection = await project?.(raw.text);
    const text = projection?.text ?? raw.text;
    const marks = text === raw.text && raw.marks.length ? raw.marks : undefined;
    sections.push({
      start,
      end: start + text.length,
      marks,
      ocr: false,
      parts: projectionParts(projection),
    });
    strings.push(text);
    start += text.length + 1;
  }
  const title = book.title?.trim().slice(0, 300) || name;
  return {
    title,
    aliases: title === name ? [] : [name],
    text: strings.join('\n'),
    pdf: sections,
    segments: sections.map(({ start, end }, index) => {
      const heading = book.sections[index]!.heading?.trim().slice(0, 120);
      return {
        start,
        end,
        page: index + 1,
        headings: heading && strings[index]!.includes(heading) ? [heading] : [],
      };
    }),
  };
}
