import type { BookSection } from '../content/book.js';
import type { PdfMark } from '../content/document.js';
import type { PassageTarget } from '../contracts/documents.js';
import type { PageRow } from '../storage/pdf-queries.js';

export function safeRange(text: string, start: number, end: number) {
  const from = start > 0 && text.codePointAt(start - 1)! > 0xffff ? start - 1 : start;
  const to = end > 0 && text.codePointAt(end - 1)! > 0xffff ? end - 1 : end;
  return text.slice(from, to);
}

export function targetFor(
  row: PageRow,
  text: string,
  offset: number,
  length: number,
  kind: PassageTarget['kind'],
  section?: BookSection,
  ref?: string,
): PassageTarget | undefined {
  const marks = row.marks ? (JSON.parse(row.marks) as PdfMark[]) : [];
  const annotation = ref ?? marks.find((m) => m.start <= offset && m.end > offset)?.id;
  const mark = annotation ? section?.marks?.find((m) => m.id === annotation) : undefined;
  const body = section?.text ?? text;
  const start = mark?.start ?? offset;
  if (start < 0 || start >= body.length) return;
  const end = mark?.end ?? Math.min(start + length, body.length);
  const exact = safeRange(body, start, Math.min(start + 256, end));
  if (!exact.trim()) return;
  return {
    section: row.page - 1,
    source: section?.source ?? String(row.page),
    heading: section?.heading.slice(0, 240) ?? '',
    start,
    end: start + exact.length,
    exact,
    prefix: safeRange(body, Math.max(0, start - 80), start),
    suffix: safeRange(body, start + exact.length, start + exact.length + 80),
    kind: annotation ? 'annotation' : kind,
    ...(annotation && { annotation }),
    version: row.version,
  };
}

export function* literals(text: string, query: string) {
  const needle = query.replaceAll('"', ' ').trim().replaceAll(/\s+/gu, ' ');
  if (!needle || needle.length > 4096) return;
  // Runs are separated by non-whitespace literals. Match lazily without
  // copying the entire text or losing UTF-16 offsets in a normalized copy.
  const escaped = needle.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(escaped.replaceAll(' ', '\\s+'), 'giu');
  for (const match of text.matchAll(pattern))
    yield { start: match.index, end: match.index + match[0].length };
}

// Chunk overlap can start mid-word, on a heading, or in the previous paragraph.
// Prefer a full sentence containing distinctive query terms inside the winning
// chunk. This is a display decision only and never changes retrieval scores.
export function semanticRange(body: string, query: string) {
  const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [];
  const terms = new Set(words(query));
  let best = { start: 0, length: Math.min(body.length, 256) };
  let score = -Infinity;
  for (const match of body.matchAll(/[^.!?。！？\n]+[.!?。！？]*/gu)) {
    const sentence = match[0].trim();
    if (!sentence) continue;
    const start = match.index + match[0].indexOf(sentence);
    const present = new Set(words(sentence).filter((w) => terms.has(w)));
    const relevance =
      present.size * 2 + Math.min(sentence.length, 120) / 120 - start / body.length / 4;
    if (relevance <= score) continue;
    best = { start, length: sentence.length };
    score = relevance;
  }
  return best;
}
