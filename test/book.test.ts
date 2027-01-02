import AdmZip from 'adm-zip';
import { describe, expect, it } from 'vitest';
import { extractBook } from '../src/content/book.js';

const signal = new AbortController().signal;
const id = '1c38f859-2b0d-4ed1-8c31-0580d489acba';
const date = '2027-01-01T10:00:00.000Z';
const quote = { exact: 'маяк', prefix: 'утром маяк🧭 ', suffix: '.', color: '#ffce53' };
const mark = { id, created: date, ...quote, source: 'body', start: 12, end: 16, comment: 'берег' };
const state = (source: string, suffix = quote.suffix) =>
  Buffer.from(
    JSON.stringify({ version: 1, position: 'private', marks: [{ ...mark, source, suffix }] }),
  ).toString('base64');
const story = '<h1>утром маяк</h1><p>🧭 <b>ма</b>як.</p>';

function zip(parts: Record<string, string>) {
  const archive = new AdmZip();
  for (const [path, value] of Object.entries(parts)) archive.addFile(path, Buffer.from(value));
  return archive.toBuffer();
}

function epub(extra: Record<string, string> = {}) {
  const annotations = {
    '@context': 'https://www.w3.org/ns/epub-anno.jsonld',
    type: 'AnnotationSet',
    id: 'urn:uuid:abc',
    about: {},
    items: [
      {
        id: 'urn:uuid:' + id,
        type: 'Annotation',
        motivation: 'highlighting',
        created: date,
        target: {
          source: 'Book/a%20b.xhtml',
          selector: [{ type: 'TextPositionSelector', start: 12, end: 16 }],
        },
        body: { type: 'TextualBody', format: 'text/plain', value: 'берег' },
        'urn:abyss-documents:reader': { version: 1, ...quote },
      },
    ],
  };
  return zip({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml':
      '<container><rootfiles><rootfile full-path="Book/main.opf"/></rootfiles></container>',
    'META-INF/annotations.json': JSON.stringify(annotations),
    'Book/main.opf':
      '<package><metadata><title>Море</title><title>Второе название</title></metadata><manifest><item id="a" href="a%20b.xhtml"/><item id="z" href="z.xhtml"/></manifest><spine><itemref idref="z"/><itemref idref="a"/></spine></package>',
    'Book/a b.xhtml': '<html><body>' + story + '</body></html>',
    'Book/z.xhtml': '<html><body><p>Начало</p><aside>Сноска</aside></body></html>',
    ...extra,
  });
}

describe('book projections', () => {
  it('reads EPUB in spine order and maps scalar selectors to visible UTF-16 offsets', async () => {
    const result = await extractBook(epub(), 'epub', signal);
    expect(result.title).toBe('Море');
    expect(result.sections[0]).toMatchObject({ source: 'Book/z.xhtml', text: 'Начало\nСноска' });
    expect(result.sections[1]).toMatchObject({
      source: 'Book/a b.xhtml',
      heading: 'утром маяк',
      text: 'утром маяк\n🧭 маяк.',
      breaks: [10],
      marks: [{ id, start: 14, end: 18, exact: 'маяк', comment: 'берег' }],
    });
  });
  it('uses the chapter title when a heading only supplies its number', async () => {
    const result = await extractBook(
      epub({
        'Book/z.xhtml':
          '<html><head><title>XII. Суд</title></head><body><h2>XII</h2><p>Суд</p></body></html>',
      }),
      'epub',
      signal,
    );
    expect(result.sections[0]?.heading).toBe('XII. Суд');
  });

  it('renders large HTML chapters without losing paragraphs or inserting breaks between inline runs', async () => {
    const data = Buffer.from('<p>Before <i>and</i> after</p>'.repeat(20000));
    const section = (await extractBook(data, 'html', signal)).sections[0];
    expect(section?.breaks).toHaveLength(19999);
    expect(section?.text).toBe('Before and after\n'.repeat(20000).trim());
  });

  it('reads legacy Russian encodings without guessing over XML declarations', async () => {
    const sentence = 'Маленький дом на берегу';
    for (const hex of [
      'cce0ebe5edfceae8e920e4eeec20ede020e1e5f0e5e3f3',
      '8ca0aba5adecaaa8a920a4aeac20ada020a1a5e0a5a3e3',
      'edc1ccc5ced8cbc9ca20c4cfcd20cec120c2c5d2c5c7d5',
    ]) {
      const result = await extractBook(Buffer.from(hex, 'hex'), 'txt', signal);
      expect(result.sections[0]?.text).toBe(sentence);
    }
    const xml = Buffer.concat([
      Buffer.from('<?xml version="1.0" encoding="windows-1251"?><FictionBook><body><section>'),
      Buffer.from('cce0ebe5edfceae8e920e4eeec20ede020e1e5f0e5e3f3', 'hex'),
      Buffer.from('</section></body></FictionBook>'),
    ]);
    expect((await extractBook(xml, 'fb2', signal)).sections[0]?.text).toBe(sentence);
  });

  it('ignores stale selectors, private metadata, and external resources', async () => {
    const result = await extractBook(
      epub({
        'Book/a b.xhtml':
          '<html><body><p>маяк</p><img src="https://invalid.invalid/file"/></body></html>',
      }),
      'epub',
      signal,
    );
    expect(result.sections[1]?.text).toBe('маяк');
    expect(result.sections[1]?.marks).toBeUndefined();
  });
  it('joins DOCX runs in reading order and omits hidden and deleted text', async () => {
    const body =
      '<w:p><w:r><w:t>маяк</w:t></w:r></w:p><w:p/><w:p><w:r><w:t>снова </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>ма</w:t></w:r><w:r><w:t>як</w:t></w:r><w:del><w:r><w:t>deleted</w:t></w:r></w:del><w:r><w:rPr><w:vanish/></w:rPr><w:t>hidden</w:t></w:r><w:r><w:instrText>unwanted</w:instrText></w:r></w:p>';
    const row =
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Пост</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>20:46</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
    const result = await extractBook(
      zip({
        'word/document.xml':
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
          body +
          row +
          '</w:body></w:document>',
        'word/footnotes.xml':
          '<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:id="1"><w:p><w:r><w:t xml:space="preserve"> Время</w:t></w:r></w:p></w:footnote></w:footnotes>',
      }),
      'docx',
      signal,
    );
    expect(result.sections[0]).toMatchObject({
      source: 'body',
      text: 'маяк\n\nснова маяк\nПост\t20:46\n Время',
    });
  });
  it('keeps visible DOCX headings and endnotes while omitting hidden styles and separators', async () => {
    const data = zip({
      'word/styles.xml': '<styles><style styleId="secret"><rPr><vanish/></rPr></style></styles>',
      'word/document.xml':
        '<document><body><p><pPr><pStyle val="Heading1"/></pPr><r><t>Visible</t></r><r><rPr><rStyle val="secret"/></rPr><t>private</t></r></p></body></document>',
      'word/endnotes.xml':
        '<endnotes><endnote type="separator"><p><r><t>private</t></r></p></endnote><endnote><p><r><t>Last</t><tab/><t>note</t></r></p></endnote></endnotes>',
    });
    const result = await extractBook(data, 'docx', signal);
    expect(result.sections[0]).toMatchObject({ heading: 'Visible', text: 'Visible\nLast\tnote' });
  });
  it.each(['html', 'htm'])(
    'keeps visible links and validates a terminal %s reader record',
    async (ext) => {
      const input =
        '<html><head><title>Example</title><style>.secret {display:none}</style></head><body>' +
        story +
        '<p>more visible words here</p><script>private</script><!--private--><p hidden>private</p><p style="display:none">private</p><p class="secret">private</p><p><a href="https://invalid.invalid">read &amp; go</a></p></body></html><!--abyss-documents:reader:1:' +
        state('body', '.more visible words here') +
        '-->';
      const result = await extractBook(Buffer.from(input), ext, signal);
      expect(result.title).toBe('Example');
      expect(result.sections[0]).toMatchObject({
        source: 'body',
        marks: [{ id, start: 14, end: 18, comment: 'берег' }],
      });
      expect(result.sections[0]?.text).toContain('read & go');
      expect(JSON.stringify(result)).not.toMatch(/private|invalid/);
    },
  );
  it('preserves FB2 numbering through images and notes', async () => {
    const source = '/body[1]/*[2]';
    const input =
      '<FictionBook><description><title-info><book-title>Море</book-title></title-info><custom-info info-type="urn:abyss-documents:reader:1">' +
      state(source) +
      '</custom-info></description><body><image/><section><title><p>утром маяк</p></title><p>🧭 маяк.</p></section></body><body name="notes"><section><p>Сноска</p></section></body><binary>secret</binary></FictionBook>';
    const result = await extractBook(Buffer.from(input), 'fb2', signal);
    expect(result.sections).toMatchObject([
      { source, marks: [{ id, start: 14, end: 18 }] },
      { source: '/body[2]/*[1]', text: 'Сноска' },
    ]);
    expect(result.title).toBe('Море');
  });
  it('reads TXT with BOM, CRLF and legacy Cyrillic', async () => {
    for (const input of [
      Buffer.from('\uFEFFПривет\r\nа'),
      Buffer.from('\uFEFFПривет\rа', 'utf16le'),
      Buffer.from('cff0e8e2e5f20ae0', 'hex'),
    ]) {
      expect((await extractBook(input, 'txt', signal)).sections[0]?.text).toBe('Привет\nа');
    }
  });
  it('rejects binary text, malformed ZIPs, encrypted chapters, XML entities and deep nesting', async () => {
    await expect(extractBook(Buffer.from([0]), 'txt', signal)).rejects.toThrow();
    await expect(extractBook(Buffer.from('not a zip'), 'docx', signal)).rejects.toThrow();
    await expect(
      extractBook(
        epub({ 'META-INF/encryption.xml': '<encryption><EncryptedData/></encryption>' }),
        'epub',
        signal,
      ),
    ).rejects.toThrow();
    await expect(
      extractBook(
        Buffer.from(
          '<!DOCTYPE foo [<!ENTITY x "x">]><FictionBook><body><p>&x;</p></body></FictionBook>',
        ),
        'fb2',
        signal,
      ),
    ).rejects.toThrow();
    await expect(extractBook(Buffer.from('<div>'.repeat(4096)), 'html', signal)).rejects.toThrow();
  });
  it('rejects invalid checksums and oversized expansion declarations before returning any text', async () => {
    const source = zip({
      'word/document.xml': '<document><body><p><r><t>Word</t></r></p></body></document>',
    });
    const central = source.indexOf('PK\x01\x02');
    expect(central).toBeGreaterThan(0);
    const badChecksum = Buffer.from(source);
    badChecksum.writeUInt32LE(0, central + 16);
    await expect(extractBook(badChecksum, 'docx', signal)).rejects.toThrow(/checksum/iu);
    const tooLarge = Buffer.from(source);
    tooLarge.writeUInt32LE(40 * 1024 * 1024, central + 24);
    await expect(extractBook(tooLarge, 'docx', signal)).rejects.toThrow(/expansion limit/iu);
  });
  it('keeps visible fragments with tag-like comments and ignores hidden titles', async () => {
    const input =
      '<!-- possible <body> wrapper --><p>Visible</p><svg hidden><title>unwanted</title></svg>';
    const result = await extractBook(Buffer.from(input), 'html', signal);
    expect(result.sections[0]?.text.trim()).toBe('Visible');
    expect(JSON.stringify(result)).not.toContain('unwanted');
  });
  it('accepts a reader mark spanning adjacent paragraphs and excludes duplicates', async () => {
    const span = { ...mark, start: 6, end: 16, exact: 'маяк🧭 маяк', prefix: 'утром ' };
    const input = (marks: (typeof span)[]) =>
      Buffer.from(
        story +
          '<!--abyss-documents:reader:1:' +
          Buffer.from(JSON.stringify({ version: 1, position: null, marks })).toString('base64') +
          '-->',
      );
    const single = await extractBook(input([span]), 'html', signal);
    expect(single.sections[0]?.marks).toMatchObject([
      { start: 6, end: 18, exact: 'маяк\n🧭 маяк' },
    ]);
    const repeated = await extractBook(input([span, span]), 'html', signal);
    expect(repeated.sections[0]?.marks).toBeUndefined();
  });
  it('preserves cancellation before parsing any input', async () => {
    await expect(extractBook(epub(), 'epub', AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});
