import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parentPort } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';
import Tesseract from 'tesseract.js';

const require = createRequire(import.meta.url);
const languages = {
  eng: '5dc5d8d640a212c9d6184921ba103b186f50e0fed9ee716c53e6b312b400d747',
  rus: 'eb9be824435f6bb0f993925acb85fd842c8418d6db7613c818e749e619a1ad6d',
  osd: '9cf5d576fcc47564f11265841e5ca839001e7e6f38ff7f7aacf46d15a96b00ff',
};
function resource(code: keyof typeof languages) {
  const file = {
    eng: require.resolve('@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz'),
    rus: require.resolve('@tesseract.js-data/rus/4.0.0_best_int/rus.traineddata.gz'),
    osd: require.resolve('@tesseract.js-data/osd/4.0.0_best_int/osd.traineddata.gz'),
  }[code];
  const data = gunzipSync(readFileSync(file), { maxOutputLength: 16 * 1024 * 1024 });
  if (createHash('sha256').update(data).digest('hex') !== languages[code])
    throw new Error('Invalid OCR resource');
  return { code, data };
}
function failed() {
  parentPort!.postMessage(null);
}
async function start() {
  const { createWorker, OEM, PSM } = Tesseract;
  if ((require('tesseract.js-core/package.json') as { version: string }).version !== '7.0.0')
    throw new Error('Incompatible OCR runtime');
  // v7 expects both language names in one directory. Only verified model
  // bytes enter this private directory, never pixels, text, or vault paths.
  const langPath = mkdtempSync(join(tmpdir(), 'ohs-tess-'));
  const worker = await (async () => {
    try {
      for (const code of ['eng', 'rus'] as const)
        writeFileSync(join(langPath, code + '.traineddata'), resource(code).data);
      return await createWorker(['eng', 'rus'], OEM.LSTM_ONLY, {
        legacyCore: true,
        cacheMethod: 'none',
        gzip: false,
        langPath,
        errorHandler: failed,
      });
    } finally {
      rmSync(langPath, { force: true, recursive: true });
    }
  })();
  await worker.FS('writeFile', ['osd.traineddata', resource('osd').data]);
  await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO_OSD, user_defined_dpi: '216' });
  parentPort!.on('message', (image: Uint8Array) => {
    void worker
      .recognize(Buffer.from(image))
      .then(({ data }) => {
        parentPort!.postMessage(data.text.length <= 256000 ? data.text : null);
      })
      .catch(failed);
  });
}
void start().catch(failed);
