import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';

export interface Raster {
  raster: Uint8Array;
  width: number;
  height: number;
}

let engine: Worker | undefined;
let timer: NodeJS.Timeout | undefined;
let queue = Promise.resolve();
const recent = new Map<string, string>();
let units = 0;
function shutdown() {
  const worker = engine;
  engine = undefined;
  if (worker) void worker.terminate();
}

function recognizePage(image: Buffer, signal: AbortSignal) {
  clearTimeout(timer);
  engine ??= new Worker(
    new URL(
      import.meta.url.endsWith('.ts') ? './ocr-worker.ts' : './ocr-worker.js',
      import.meta.url,
    ),
    {
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 192 },
      stdout: true,
      stderr: true,
    },
  );
  const worker = engine;
  const stop = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  return new Promise<string>((resolve, reject) => {
    function done(text: unknown) {
      stop.removeEventListener('abort', cancel);
      worker.removeAllListeners('message');
      worker.removeAllListeners('error');
      worker.removeAllListeners('exit');
      if (typeof text !== 'string') {
        shutdown();
        reject(new Error('Local OCR failed or timed out', { cause: { code: 'ENOENT' } }));
        return;
      }
      worker.once('exit', shutdown);
      worker.once('error', shutdown);
      worker.unref();
      timer = setTimeout(shutdown, 30000).unref();
      resolve(text);
    }
    function cancel() {
      done(null);
    }
    stop.addEventListener('abort', cancel, { once: true });
    worker.removeAllListeners('exit');
    worker.removeAllListeners('error');
    worker.once('message', done);
    worker.once('error', cancel);
    worker.once('exit', cancel);
    worker.ref();
    worker.postMessage(image);
  });
}

// A single WASM heap serves all indexers and explicit page reads. Reuse
// requires exact raster bytes (including dimensions), never mtime alone.
export function recognize({ raster, width, height }: Raster, signal: AbortSignal) {
  const job = queue.then(async () => {
    signal.throwIfAborted();
    const image = Buffer.concat([Buffer.from('P5\n' + width + ' ' + height + '\n255\n'), raster]);
    const key = createHash('sha256').update(image).digest('hex');
    const cached = recent.get(key);
    if (cached !== undefined) return cached;
    const text = await recognizePage(image, signal);
    while (units + text.length > 2_097_152 || recent.size >= 256) {
      const first = recent.keys().next().value!;
      units -= recent.get(first)!.length;
      recent.delete(first);
    }
    units += text.length;
    recent.set(key, text);
    return text;
  });
  queue = job.then(
    () => {},
    () => {},
  );
  return job;
}
