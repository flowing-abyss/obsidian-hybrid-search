import type { BookArchive } from './book-archive.js';
import { label, requireBook, scanMarkup } from './book-text.js';
import type { ExtractedBook } from './book.js';

function attr(attrs: Record<string, string>, key: string): string {
  return (
    attrs['w:' + key] ??
    attrs[key] ??
    Object.entries(attrs).find(([name]) => name.endsWith(':' + key))?.[1] ??
    ''
  );
}

function hiddenProperty(tag: string, attrs: Record<string, string>): boolean {
  return (
    ['vanish', 'webhidden', 'specvanish'].includes(tag) &&
    !['false', '0', 'off'].includes(attr(attrs, 'val'))
  );
}

function hiddenStyles(xml: string): Set<string> {
  const hidden = new Set<string>();
  let style = '';
  scanMarkup(xml, true, {
    open(name, attrs) {
      if (name === 'style') style = attr(attrs, 'styleId');
      if (style && hiddenProperty(name, attrs)) hidden.add(style);
    },
    close(name) {
      if (name === 'style') style = '';
    },
  });
  return hidden;
}

const excluded = new Set([
  'del',
  'movefrom',
  'instrtext',
  'deltext',
  'rprchange',
  'pprchange',
  'fallback',
  'drawing',
  'pict',
  'object',
]);

function wordPart(
  xml: string,
  part: string,
  hidden: Set<string>,
): { text: string; heading: string } {
  let paragraph = '',
    style = '',
    heading = '',
    text = '';
  let root = false,
    inside = false;
  let blocked = 0,
    inCell = false,
    visible = true,
    paragraphHidden = false;
  let cell = '';
  const row: string[] = [];
  const append = (value: string) => {
    if (visible && !paragraphHidden) paragraph += value;
  };
  scanMarkup(xml, true, {
    open(name, attrs, depth) {
      if (depth === 1) root = name === part;
      if (name === 'body' || name === 'footnote' || name === 'endnote') inside = true;
      if (!inside || blocked) return;
      if (
        excluded.has(name) ||
        (['footnote', 'endnote'].includes(name) &&
          attr(attrs, 'type').toLowerCase().includes('separator'))
      ) {
        blocked = depth;
        return;
      }
      if (name === 'p') {
        style = '';
        paragraph = '';
        paragraphHidden = false;
      }
      if (name === 'pstyle') {
        style = attr(attrs, 'val');
        paragraphHidden = hidden.has(style);
      }
      if (name === 'r') visible = true;
      if (hiddenProperty(name, attrs) || (name === 'rstyle' && hidden.has(attr(attrs, 'val'))))
        visible = false;
      if (name === 'tab') append('\t');
      if (name === 'br' || name === 'cr') append('\n');
      if (name === 'nobreakhyphen') append('‑');
      if (name === 'tc') inCell = true;
    },
    text(value, name) {
      if (name === 't' && inside && !blocked) append(value);
    },
    close(name, depth) {
      if (name === 'body' || name === 'footnote' || name === 'endnote') inside = false;
      if (depth === blocked) {
        blocked = 0;
        return;
      }
      if (!inside || blocked) return;
      if (name === 'p') {
        if (!heading && /^(?:title|heading\s*\d|заголовок)/iu.test(style))
          heading = label(paragraph);
        // Preserved whitespace, especially before note text, counts towards
        // the reader's UTF-16 offsets. Keep paragraph separators inside cells.
        if (inCell) cell += paragraph + '\n';
        else text += paragraph + '\n';
      }
      if (name === 'tc') {
        inCell = false;
        row.push(cell.slice(0, -1));
        cell = '';
      }
      if (name === 'tr') {
        text += row.join('\t') + '\n';
        row.length = 0;
      }
    },
  });
  requireBook(root, 'Invalid Word document part.');
  return { heading, text };
}

export async function docxBook(zip: BookArchive): Promise<ExtractedBook> {
  const styles = 'word/styles.xml';
  const hidden = zip.has(styles) ? hiddenStyles(await zip.text(styles)) : new Set<string>();
  const body = wordPart(await zip.text('word/document.xml'), 'document', hidden);
  const blocks = [body.text];
  for (const part of ['footnotes', 'endnotes']) {
    const path = 'word/' + part + '.xml';
    if (zip.has(path)) blocks.push(wordPart(await zip.text(path), part, hidden).text);
  }
  return {
    title: body.heading || undefined,
    sections: [{ source: 'body', heading: body.heading, text: blocks.join('').trimEnd() }],
  };
}
