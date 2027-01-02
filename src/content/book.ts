import { readArchive } from './book-archive.js';
import { docBook } from './book-doc.js';
import { docxBook } from './book-docx.js';
import { epubBook } from './book-epub.js';
import { fb2Book, markupSection } from './book-markup.js';
import { mobiBook } from './book-mobi.js';
import { decodeText, requireBook } from './book-text.js';

/** All ranges are UTF-16 offsets within the returned section, including paragraph breaks. */
export interface BookMark {
  id: string;
  start: number;
  end: number;
  exact: string;
  prefix: string;
  suffix: string;
  comment: string;
}

export interface BookSection {
  source: string;
  heading: string;
  text: string;
  /** Indices of inserted newlines. Remove these to recover the reader's textContent offsets. */
  breaks?: number[];
  marks?: BookMark[];
}

export interface ExtractedBook {
  title?: string;
  sections: BookSection[];
}

function read(
  data: Uint8Array,
  extension: string,
  signal: AbortSignal,
): ExtractedBook | Promise<ExtractedBook> {
  switch (extension) {
    case 'epub':
      return readArchive(data, signal, epubBook);
    case 'doc':
      return docBook(data);
    case 'mobi':
    case 'prc':
    case 'azw3':
      return mobiBook(data);
    case 'docx':
      return readArchive(data, signal, docxBook);
    case 'fb2':
      return fb2Book(decodeText(data, 'xml'));
    case 'html':
    case 'htm': {
      const { title, section } = markupSection(decodeText(data, 'html'), 'body', 'html');
      return { title, sections: [section] };
    }
    case 'txt':
      return { sections: [{ source: 'body', heading: '', text: decodeText(data, 'txt') }] };
    default:
      throw new Error('Unsupported book format.');
  }
}

export async function extractBook(
  data: Uint8Array,
  extension: string,
  signal: AbortSignal,
): Promise<ExtractedBook> {
  signal.throwIfAborted();
  requireBook(data.byteLength <= 64 * 1024 * 1024, 'Document exceeds input size limit.');
  const book = await read(data, extension, signal);
  signal.throwIfAborted();
  requireBook(book.sections.length <= 16384, 'Too many document sections.');
  let remaining = 32 * 1024 * 1024;
  for (const section of book.sections) {
    remaining -= section.text.length;
    for (const item of section.marks ?? []) remaining -= item.comment.length;
    requireBook(remaining >= 0, 'Document exceeds decoded text limit.');
  }
  return book;
}
