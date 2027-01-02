import { z } from 'zod';
import type { BookMark, BookSection } from './book.js';

const owner = 'urn:abyss-documents:reader';
const coord = z.number().int().nonnegative();
const text = z.string().refine((value) => !/\p{Surrogate}/u.test(value));
const quote = {
  exact: text.min(1),
  prefix: text,
  suffix: text,
  color: text.regex(/^#[\da-f]{6}$/iu),
};
const created = text.refine((value) => Number.isFinite(Date.parse(value)));
const mark = z.strictObject({
  id: text.regex(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu),
  source: text.min(1),
  start: coord,
  end: coord,
  comment: text,
  created,
  ...quote,
});
const state = z.strictObject({
  version: z.literal(1),
  position: text.min(1).nullable(),
  marks: z.array(mark),
});
const annotation = z.object({
  id: z.string().startsWith('urn:uuid:'),
  type: z.literal('Annotation'),
  motivation: z.literal('highlighting'),
  created,
  target: z.object({
    source: text,
    selector: z.tuple([
      z.object({
        type: z.literal('TextPositionSelector'),
        start: coord,
        end: coord,
        refinedBy: z.undefined().optional(),
      }),
    ]),
  }),
  body: z.object({ type: z.literal('TextualBody'), format: z.literal('text/plain'), value: text }),
  [owner]: z.object({ version: z.literal(1), ...quote }),
});
const annotationSet = z.object({
  '@context': z.literal('https://www.w3.org/ns/epub-anno.jsonld'),
  type: z.literal('AnnotationSet'),
  items: z.array(z.unknown()),
});

type ReaderMark = BookMark & { source: string };
type Marks = Map<string, ReaderMark[]>;

function group(marks: ReaderMark[]): Marks {
  const grouped: Marks = new Map();
  const ids = new Set<string>();
  for (const item of marks) {
    const key = item.id.toLowerCase();
    if (ids.has(key)) return new Map();
    ids.add(key);
    const items = grouped.get(item.source) ?? [];
    items.push(item);
    grouped.set(item.source, items);
  }
  return grouped;
}

/** Reader state is optional. Like Abyss, ignore unreadable versions without losing the publication. */
export function readerMarks(payload: string | Uint8Array): Marks {
  if (payload.length > 24 * 1024 * 1024) return new Map();
  try {
    const bytes = typeof payload === 'string' ? Buffer.from(payload, 'base64') : payload;
    if (
      bytes.length > 16 * 1024 * 1024 ||
      (typeof payload === 'string' && Buffer.from(bytes).toString('base64') !== payload)
    )
      return new Map();
    const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const value: unknown = JSON.parse(json);
    if (JSON.stringify(value) !== json) return new Map();
    const result = state.safeParse(value);
    if (result.success) return group(result.data.marks);
  } catch {
    // Corrupt reader metadata does not invalidate the document text.
  }
  return new Map();
}

export function epubMarks(json: string): Marks {
  const marks: ReaderMark[] = [];
  try {
    const set = annotationSet.safeParse(JSON.parse(json));
    if (!set.success) return new Map();
    for (const item of set.data.items) {
      const parsed = annotation.safeParse(item);
      if (!parsed.success) continue;
      const { id, target, body, created } = parsed.data;
      const { exact, prefix, suffix, color } = parsed.data[owner];
      const { start, end } = target.selector[0];
      const result = mark.safeParse({
        id: id.slice(9),
        source: decodeURIComponent(target.source),
        comment: body.value,
        created,
        exact,
        prefix,
        suffix,
        color,
        start,
        end,
      });
      if (result.success) marks.push(result.data);
    }
  } catch {
    return new Map();
  }
  return group(marks);
}

// Count UTF-16 surrogate pairs once across all selectors, including overlapping ones.
function positions(raw: string, marks: ReaderMark[]): Map<number, number> {
  const result = new Map<number, number>();
  const pairs = raw.matchAll(/[\u{10000}-\u{10ffff}]/gu);
  let next = pairs.next();
  let count = 0;
  for (const start of marks.map((m) => m.start).sort((a, b) => a - b)) {
    while (!next.done && next.value.index < start + count) {
      count++;
      next = pairs.next();
    }
    result.set(start, start + count);
  }
  return result;
}

function projected(offset: number, breaks: number[], end: boolean): number {
  let left = 0,
    right = breaks.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    const raw = (breaks[mid] ?? 0) - mid;
    if (raw < offset || (!end && raw === offset)) left = mid + 1;
    else right = mid;
  }
  return offset + left;
}

function matches(raw: string, index: number, item: ReaderMark): boolean {
  const { exact, prefix, suffix } = item;
  if (!raw.startsWith(exact, index)) return false;
  const end = index + exact.length;
  return (
    Array.from(raw.slice(Math.max(0, index - 48), index))
      .slice(-24)
      .join('') === prefix &&
    Array.from(raw.slice(end, end + 48))
      .slice(0, 24)
      .join('') === suffix
  );
}

export function attachMarks(
  section: BookSection,
  raw: string,
  grouped: Marks,
  relocate = false,
): void {
  const items = grouped.get(section.source);
  if (!items?.length) return;
  const indices = positions(raw, items);
  const breaks = section.breaks ?? [];
  for (const item of items) {
    const { id, exact, prefix, suffix, comment } = item;
    if (
      item.end - item.start !==
      exact.length - (exact.match(/[\u{10000}-\u{10ffff}]/gu)?.length ?? 0)
    )
      continue;
    let index = indices.get(item.start) ?? -1;
    if (!matches(raw, index, item)) {
      if (!relocate) continue;
      const context = prefix + exact + suffix;
      const match = raw.indexOf(context);
      if (match < 0 || raw.indexOf(context, match + 1) >= 0) continue;
      index = match + prefix.length;
    }
    const start = projected(index, breaks, false);
    const end = projected(index + exact.length, breaks, true);
    const selected = section.text.slice(start, end);
    section.marks ??= [];
    section.marks.push({ id, start, end, exact: selected, prefix, suffix, comment });
  }
}
