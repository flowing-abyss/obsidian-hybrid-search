import { crc32, inflateRawSync } from 'node:zlib';
import { fromBufferPromise, type Entry } from 'yauzl';
import { decodeText, requireBook } from './book-text.js';
import type { ExtractedBook } from './book.js';

const MiB = 1024 * 1024;

export interface BookArchive {
  has(path: string): boolean;
  text(path: string, maxBytes?: number): Promise<string>;
}

/** Central directory first. Never unpack media, materialize paths on disk, or follow links. */
export async function readArchive(
  data: Uint8Array,
  signal: AbortSignal,
  read: (archive: BookArchive) => Promise<ExtractedBook>,
): Promise<ExtractedBook> {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const zip = await fromBufferPromise(bytes, { autoClose: false, strictFileNames: true });
  const entries = new Map<string, Entry>();
  try {
    requireBook(zip.entryCount <= 16384, 'Too many ZIP entries.');
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted();
      const name = entry.fileName;
      requireBook(
        !entry.isEncrypted() && [0, 8].includes(entry.compressionMethod),
        'Encrypted or unsupported ZIP entry.',
      );
      requireBook(
        name.length <= 4096 &&
          !entries.has(name) &&
          !/[\p{Cc}\\]/u.test(name) &&
          !name.split('/').includes('.'),
        'Invalid ZIP entry name.',
      );
      entries.set(name, entry);
    }
    let remaining = 64 * MiB;
    return await read({
      has: (path) => entries.has(path),
      async text(path, maxBytes = 32 * MiB) {
        signal.throwIfAborted();
        const entry = entries.get(path);
        requireBook(entry, 'Missing archive part.');
        const { compressedSize, uncompressedSize } = entry;
        remaining -= uncompressedSize;
        requireBook(
          uncompressedSize <= maxBytes && remaining >= 0 && compressedSize <= bytes.length,
          'Archive expansion limit exceeded.',
        );
        const header = await zip.readLocalFileHeaderPromise(entry);
        const offset = header.fileDataStart;
        requireBook(
          header.fileName.equals(entry.fileNameRaw) &&
            header.compressionMethod === entry.compressionMethod &&
            offset + compressedSize <= bytes.length,
          'Invalid ZIP local header.',
        );
        const packed = bytes.subarray(offset, offset + compressedSize);
        const expanded =
          entry.compressionMethod === 0
            ? packed
            : inflateRawSync(packed, { maxOutputLength: Math.max(uncompressedSize, 1) });
        requireBook(
          expanded.length === uncompressedSize && crc32(expanded) === entry.crc32,
          'Invalid ZIP content or checksum.',
        );
        return decodeText(expanded, 'xml');
      },
    });
  } finally {
    zip.close();
  }
}
