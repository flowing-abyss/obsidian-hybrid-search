import { posix } from 'node:path';
import type { BookArchive } from './book-archive.js';
import { epubMarks } from './book-marks.js';
import { markupSection } from './book-markup.js';
import { label, requireBook, scanMarkup } from './book-text.js';
import type { BookSection, ExtractedBook } from './book.js';

function localPart(base: string, href: string): string {
  const value = decodeURIComponent(href.split(/[?#]/u, 1)[0] ?? '');
  requireBook(
    value && !value.startsWith('/') && !/[\\:\p{Cc}]/u.test(value),
    'Non-local EPUB reference.',
  );
  const path = posix.join(posix.dirname(base), value);
  requireBook(path !== '..' && !path.startsWith('../'), 'Invalid EPUB reference.');
  return path;
}

async function packagePath(zip: BookArchive): Promise<string> {
  requireBook(
    (await zip.text('mimetype', 32)) === 'application/epub+zip',
    'Invalid EPUB mimetype.',
  );
  const config = await zip.text('META-INF/container.xml', 1024 * 1024);
  let root = '';
  scanMarkup(config, true, {
    open(name, attrs) {
      if (name === 'rootfile' && !root) root = attrs['full-path'] ?? '';
    },
  });
  if (zip.has('META-INF/encryption.xml')) {
    const encryption = await zip.text('META-INF/encryption.xml', 1024 * 1024);
    let refs = 0;
    scanMarkup(encryption, true, {
      open(name, attrs) {
        if (name === 'encryptionmethod')
          requireBook(
            // eslint-disable-next-line sonarjs/no-clear-text-protocols -- OCF font obfuscation identifier, never fetched.
            ['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC'].includes(
              attrs.Algorithm ?? '',
            ),
            'Encrypted EPUB content.',
          );
        if (name === 'cipherreference') {
          requireBook(
            /\.(?:otf|ttf|woff2?|ttc)$/iu.test(attrs.URI ?? ''),
            'Encrypted EPUB content.',
          );
          refs++;
        }
      },
    });
    requireBook(refs, 'Unsupported EPUB encryption.');
  }
  return localPart('', root);
}

export async function epubBook(zip: BookArchive): Promise<ExtractedBook> {
  const path = await packagePath(zip);
  const manifest = new Map<string, string>();
  const spine: string[] = [];
  let title = '',
    parent = '';
  let readingTitle = false;
  scanMarkup(await zip.text(path, 4 * 1024 * 1024), true, {
    open(name, attr, depth) {
      if (depth === 2) parent = name;
      if (depth !== 3) return;
      readingTitle = parent === 'metadata' && name === 'title' && !title;
      if (parent === 'manifest' && name === 'item' && attr.id && attr.href)
        manifest.set(attr.id, attr.href);
      if (parent === 'spine' && name === 'itemref' && attr.idref) spine.push(attr.idref);
    },
    text(value, name) {
      if (readingTitle && name === 'title' && title.length < 512) title += value.slice(0, 512);
    },
  });
  requireBook(spine.length && spine.length <= 16384, 'Missing or excessive EPUB spine.');
  const metadata = 'META-INF/annotations.json';
  const marks = zip.has(metadata)
    ? epubMarks(await zip.text(metadata, 16 * 1024 * 1024))
    : undefined;
  const seen = new Set<string>();
  const sections: BookSection[] = [];
  for (const id of spine) {
    const source = localPart(path, manifest.get(id) ?? '');
    if (seen.has(source)) continue;
    seen.add(source);
    const { section } = markupSection(await zip.text(source), source, 'epub', marks);
    sections.push(section);
  }
  return { title: label(title) || undefined, sections };
}
