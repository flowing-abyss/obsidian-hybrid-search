import { parentPort } from 'node:worker_threads';
const { extractBook }: typeof import('./book.js') = import.meta.url.endsWith('.ts')
  ? ((await (
      await import('tsx/esm/api')
    ).tsImport('./book.ts', import.meta.url)) as typeof import('./book.js'))
  : await import('./book.js');

async function parse({ data, extension }: { data: Uint8Array; extension: string }) {
  try {
    const book = await extractBook(data, extension, new AbortController().signal);
    if (!book.sections.length) throw new Error('Empty publication');
    parentPort!.postMessage({ book });
  } catch (error) {
    // Parser diagnostics may contain text from the file.
    parentPort!.postMessage({
      error:
        error instanceof Error && /encrypted|protected|drm/i.test(error.message)
          ? 'Encrypted or protected document.'
          : 'Invalid or unsupported document, or extraction limit reached.',
    });
  }
}
parentPort!.on('message', (request: Parameters<typeof parse>[0]) => {
  void parse(request);
});
