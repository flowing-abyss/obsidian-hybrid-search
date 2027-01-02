import { attachMarks, readerMarks } from './book-marks.js';
import { label, requireBook, scanMarkup } from './book-text.js';
import type { BookSection, ExtractedBook } from './book.js';

const blocks = new Set(
  'article aside blockquote br caption cite dd div dl dt empty-line epigraph figcaption figure footer h1 h2 h3 h4 h5 h6 header hr li main nav ol p poem pre section stanza subtitle table td th title tr ul v'.split(
    ' ',
  ),
);
const omit = new Set(
  'head title script style noscript iframe frame frameset object embed applet portal fencedframe template foreignobject animate animatemotion animatetransform set audio video canvas noembed xmp plaintext'.split(
    ' ',
  ),
);
const invisible =
  /^(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0)\s*(?:!important\s*)?$/iu;
function hiddenCss(style: string): boolean {
  return style.split(';').some((rule) => invisible.test(rule.trim()));
}

// Keep a searchable paragraph boundary even when adjacent DOM elements have no intervening text.
class Chapter {
  private pending = false;
  private atLineStart = true;
  private headingLevel = 0;
  private title = '';
  private text = '';
  private readonly breaks: number[] = [];

  constructor(private readonly source: string) {}

  open(name: string, depth: number): void {
    if (blocks.has(name)) this.pending = true;
    if (!this.title && (/^h[1-6]$/u.test(name) || name === 'title' || name === 'subtitle'))
      this.headingLevel = depth;
  }

  close(name: string, depth: number): void {
    if (blocks.has(name)) this.pending = true;
    if (depth === this.headingLevel) this.headingLevel = 0;
  }

  append(value: string): void {
    if (!value) return;
    if (this.pending && !this.atLineStart && !value.startsWith('\n')) {
      requireBook(this.breaks.length < 1_000_000, 'Too many document paragraphs.');
      this.breaks.push(this.text.length);
      this.text += '\n';
    }
    if (this.headingLevel && this.title.length < 512) this.title += value.slice(0, 512);
    this.pending = false;
    this.atLineStart = value.endsWith('\n');
    this.text += value;
  }

  finish(marks: ReturnType<typeof readerMarks>, relocate = false): BookSection {
    const { source, text, breaks } = this;
    const section: BookSection = { source, text, heading: label(this.title) };
    if (breaks.length) section.breaks = breaks;
    if (marks.has(source)) {
      let raw = '',
        start = 0;
      for (const at of breaks) {
        raw += text.slice(start, at);
        start = at + 1;
      }
      raw += text.slice(start);
      attachMarks(section, raw, marks, relocate);
    }
    return section;
  }
}

function cssRules(css: string, hidden: Set<string>): void {
  for (const rule of css.replaceAll(/\/\*[^]*?\*\//gu, '').split('}')) {
    const at = rule.indexOf('{');
    if (at < 0 || !hiddenCss(rule.slice(at + 1))) continue;
    for (const selector of rule.slice(0, at).split(',')) {
      const key = selector.trim();
      if (/^[.#]?[\w-]+$/u.test(key)) hidden.add(key);
    }
  }
}

function hiddenElement(name: string, attrs: Record<string, string>, hidden: Set<string>): boolean {
  return (
    attrs.hidden !== undefined ||
    attrs['aria-hidden'] === 'true' ||
    hiddenCss(attrs.style ?? '') ||
    hidden.has(name) ||
    hidden.has('#' + attrs.id) ||
    (attrs.class ?? '').split(/\s+/u).some((key) => hidden.has('.' + key))
  );
}

type Format = 'html' | 'epub' | 'mobi';
const trailer = 'abyss-documents:reader:1:';

export function markupSection(
  input: string,
  source: string,
  format: Format,
  marks: ReturnType<typeof readerMarks> = new Map(),
): { title?: string; section: BookSection } {
  let chapter = new Chapter(source);
  const hidden = new Set<string>();
  let body = true,
    inHead = false,
    readingTitle = false;
  let blocked = 0,
    blank = false;
  let title = '',
    style = '';
  scanMarkup(input, format === 'epub', {
    open(name, attr, depth) {
      if (blocked) return;
      if (name === 'head') inHead = true;
      if (name === 'title' && !title) readingTitle = true;
      // Fragments have an implicit body. Only an actual start tag replaces that
      // projection, so comments or script strings cannot hide a whole chapter.
      if (name === 'body') {
        chapter = new Chapter(source);
        body = true;
        inHead = false;
      }
      if (!body || inHead) return;
      const skip = omit.has(name) || (format === 'mobi' && ['form', 'svg', 'math'].includes(name));
      if (skip || hiddenElement(name, attr, hidden)) {
        blocked = depth;
        // EPUB preserves disabled nodes as hidden text markers to keep native offsets stable.
        blank = format === 'epub' || !skip;
        return;
      }
      chapter.open(name, depth);
    },
    text(value, name) {
      if (readingTitle && name === 'title' && title.length < 512) title += value.slice(0, 512);
      if (name === 'style' && style.length < 1024 * 1024) style += value;
      if (!body || inHead) return;
      if (!blocked) chapter.append(value);
      else if (blank) chapter.append(' '.repeat(value.length));
    },
    close(name, depth) {
      if (name === 'title') readingTitle = false;
      if (name === 'head') inHead = false;
      if (name === 'style') {
        cssRules(style, hidden);
        style = '';
      }
      if (depth === blocked) {
        blocked = 0;
        return;
      }
      if (name === 'body') body = false;
      if (body && !inHead && !blocked) chapter.close(name, depth);
    },
    comment(value) {
      if (
        format === 'html' &&
        value.startsWith(trailer) &&
        input.endsWith('<!--' + value + '-->')
      ) {
        marks = readerMarks(value.slice(trailer.length));
      }
    },
  });
  const section = chapter.finish(marks, format === 'epub');
  if (
    !section.heading ||
    (format === 'epub' && title && /^(?:[IVXLCDM]+|\d+)$/u.test(section.heading))
  )
    section.heading = label(title);
  return { section, title: label(title) || undefined };
}

export function fb2Book(input: string): ExtractedBook {
  const sections: BookSection[] = [];
  let book = false,
    body = 0,
    index = 0,
    inBody = false,
    title = '',
    record = '';
  let chapter: Chapter | undefined;
  let marks: ReturnType<typeof readerMarks> = new Map();
  let reading = false;
  scanMarkup(input, true, {
    open(name, attr, depth) {
      if (depth === 1) book = name === 'fictionbook';
      if (depth === 2 && name === 'body') {
        body++;
        index = 0;
        inBody = true;
      }
      if (!inBody) {
        if (name === 'custom-info' && attr['info-type'] === 'urn:abyss-documents:reader:1')
          reading = true;
        return;
      }
      if (depth === 3) chapter = new Chapter(`/body[${body}]/*[${++index}]`);
      chapter?.open(name, depth);
    },
    text(value, name) {
      if (chapter) chapter.append(value);
      else if (reading) record += value;
      else if (name === 'book-title' && title.length < 512) title += value.slice(0, 512);
    },
    close(name, depth) {
      if (reading && name === 'custom-info') {
        marks = readerMarks(record);
        reading = false;
      }
      chapter?.close(name, depth);
      if (depth === 3 && chapter) {
        const section = chapter.finish(marks);
        if (section.text.trim()) sections.push(section);
        chapter = undefined;
      }
      if (depth === 2) inBody = false;
    },
  });
  requireBook(book && body > 0, 'Missing FictionBook body.');
  return { title: label(title) || undefined, sections };
}
