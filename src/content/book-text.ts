import { Parser } from 'htmlparser2';

export function requireBook(
  condition: unknown,
  message = 'Invalid or unsupported document.',
): asserts condition {
  if (!condition) throw new Error(message);
}

// Score the same legacy families as Abyss TXT, sampling across long files.
function legacyEncoding(data: Uint8Array): string {
  const size = 4096;
  const sample =
    data.length <= 3 * size
      ? [data]
      : [
          data.subarray(0, size),
          data.subarray(data.length / 2, data.length / 2 + size),
          data.subarray(-size),
        ];
  const candidates = ['windows-1251', 'ibm866', 'koi8-r', 'windows-1252'];
  const pairs = new Set(
    'ст но то на ен ов ни ра во ко пр ро по ос го не ал ли от ре та за ер ве ск ка ан ел ор ла ит ет ри те ть ки ле од ол де ий'.split(
      ' ',
    ),
  );
  const ranked = candidates.map((name) => {
    const decoder = new TextDecoder(name);
    const text = sample.map((chunk) => decoder.decode(chunk)).join(' ');
    const count = (pattern: RegExp) => Array.from(text.matchAll(pattern)).length;
    const lower = text.toLowerCase();
    let hits = 0;
    for (let i = 1; i < lower.length; i++) if (pairs.has(lower.slice(i - 1, i + 1))) hits++;
    const cyrillic =
      count(/[а-яё]/gu) + 3 * hits - 4 * count(/[а-яё][А-ЯЁ]|[а-яё][a-z]|[a-z][а-яё]/gu);
    const western = 4 * count(/[a-z][à-ÿ]|[à-ÿ][a-z]|[€£]\s?\d/giu) - count(/[à-ÿ]{2}/giu);
    return {
      name,
      score: (name === 'windows-1252' ? western : cyrillic) - 8 * count(/[─-▟ЀЂ-Џѐђ-џ]/gu),
    };
  });
  return ranked.reduce((best, next) => (next.score > best.score ? next : best), {
    score: -Infinity,
    name: 'windows-1251',
  }).name;
}

function encoding(data: Uint8Array, kind: 'txt' | 'xml' | 'html'): string | undefined {
  const head = Buffer.from(data.subarray(0, 1024)).toString('latin1');
  requireBook(
    !head.startsWith('\xff\xfe\0\0') && !head.startsWith('\0\0\xfe\xff'),
    'Unsupported UTF-32 text.',
  );
  if (head.startsWith('\xef\xbb\xbf')) return 'utf-8';
  if (head.startsWith('\xff\xfe') || head.startsWith('<\0?\0')) return 'utf-16le';
  if (head.startsWith('\xfe\xff') || head.startsWith('\0<\0?')) return 'utf-16be';
  if (kind === 'txt') {
    requireBook(
      !head.startsWith('%PDF-') && !head.startsWith('GIF89a'),
      'Binary data in text file.',
    );
    return undefined;
  }
  const declared = /^<\?xml\s[^?]*?encoding\s*=\s*["']([^"']+)/iu.exec(head)?.[1];
  if (declared || kind === 'xml') return declared ?? 'utf-8';
  return /<meta\s[^>]*?charset\s*=\s*["']?([\w-]+)/iu.exec(head)?.[1];
}

export function decodeText(data: Uint8Array, kind: 'txt' | 'xml' | 'html'): string {
  const label = encoding(data, kind);
  let text: string;
  try {
    text = new TextDecoder(label ?? 'utf-8', { fatal: true }).decode(data);
  } catch {
    requireBook(!label, 'Invalid document encoding.');
    text = new TextDecoder(legacyEncoding(data), { fatal: true }).decode(data);
  }
  requireBook(!/(?![\t\n\r\f])\p{Cc}/u.test(text), 'Unexpected control characters in text.');
  return text.replace(/\r\n?/gu, '\n');
}

interface Markup {
  open?(name: string, attr: Record<string, string>, depth: number): void;
  close?(name: string, depth: number): void;
  text?(text: string, name: string | undefined): void;
  comment?(text: string): void;
}

/** No browser context, external entity resolver, or document-sized DOM. */
export function scanMarkup(input: string, xmlMode: boolean, events: Markup): void {
  requireBook(
    !xmlMode || !/<!ENTITY\b|<\?xml-stylesheet\b/iu.test(input),
    'Unsupported XML declaration.',
  );
  const stack: string[] = [];
  let attrs = 0;
  const local = (name: string) => name.slice(name.lastIndexOf(':') + 1).toLowerCase();
  const parser = new Parser(
    {
      onattribute() {
        requireBook(++attrs <= 2048, 'Too many element attributes.');
      },
      onopentag(raw, attr) {
        attrs = 0;
        requireBook(stack.length < 256, 'Excessive document nesting.');
        const name = local(raw);
        stack.push(name);
        events.open?.(name, attr, stack.length);
      },
      onclosetag(_raw, implied) {
        if (xmlMode && implied)
          requireBook(input[parser.endIndex - 1] === '/', 'Unclosed XML element.');
        const name = stack.pop();
        if (name) events.close?.(name, stack.length + 1);
      },
      ontext(text) {
        events.text?.(text, stack.at(-1));
      },
      oncomment(text) {
        events.comment?.(text);
      },
    },
    { xmlMode },
  );
  parser.end(input);
}

export function label(text: string): string {
  return text
    .slice(0, 512)
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/\p{Surrogate}/gu, '');
}
