import { buildMatchText, buildMatchTextFromMarkedSnippet } from '../content/chunker.js';
import { projectedLine } from '../storage/document-text.js';
import { markdownProjection } from '../storage/passages.js';

function completeCharacters(text: string) {
  return text.replace(/[\uD800-\uDBFF]$/, '');
}

// Keep the chunk extent for consumers measuring overlap. Navigation instead
// needs the first visible body line, which can follow a heading or code fence.
export function semanticMatch(path: string, start: number, text: string) {
  const matchText = completeCharacters(buildMatchText(text));
  if (matchText && text.includes('\n')) {
    let offset = 0;
    for (const line of text.split('\n')) {
      if (
        !/^#{1,6}\s/.test(line.trimStart()) &&
        completeCharacters(buildMatchText(line)) === matchText
      ) {
        if (!offset) break;
        const matchStart = projectedLine(markdownProjection(path), start + offset)?.matchStart;
        return { matchText, matchStart };
      }
      offset += line.length + 1;
    }
  }
  return { matchText };
}

// Keep the marked token in both the short DOM needle and the display window.
// A long line can otherwise put the same unrelated 80 characters on every hit.
export function lexicalPassage(path: string, offset: number, length: number, limit: number) {
  const projection = markdownProjection(path);
  const line = projectedLine(projection, offset);
  if (!line || projection.text === null) return;
  const text = projection.text;
  const start = offset === 0 ? 0 : text.lastIndexOf('\n', offset - 1) + 1;
  const end = line.throughLine.length;
  const windowStart = (budget: number) => {
    const before = Math.max(0, Math.floor((budget - length) / 2));
    let from = Math.max(start, Math.min(end - budget, offset - before));
    if (from && text.codePointAt(from - 1)! > 0xffff) from++;
    return from;
  };
  const from = windowStart(limit);
  // Keep the explanation under a heading, or the continuation of a short
  // line. Read only the verified projection and stop at the next section.
  let stop = end;
  const heading = /^#{1,6}\s/.test(text.slice(start, start + 7));
  if ((heading || end - start < 80) && end < text.length) {
    const tail = text.slice(end, end + Math.max(limit, 160));
    const skip = tail.search(/\S/);
    if (skip >= 0) {
      const body = tail.slice(skip).split(/\r?\n[ \t]*\r?\n|^#{1,6}\s/m, 1)[0]!;
      stop = end + skip + body.length;
      if (heading && body) {
        const matchText = completeCharacters(buildMatchText(body.split('\n', 1)[0]!));
        const target = projectedLine(projection, end + skip);
        if (matchText && target) {
          const snippet = completeCharacters(text.slice(from, Math.min(stop, from + limit))).trim();
          return { line: target, snippet, matchText };
        }
      }
    }
  }
  const snippet = completeCharacters(text.slice(from, Math.min(stop, from + limit))).trim();
  const needle =
    text.slice(windowStart(80), offset) +
    '\x01' +
    text.slice(offset, Math.min(end, offset + length)) +
    '\x02' +
    text.slice(offset + length, Math.min(end, offset + length + 160));
  const matchText = completeCharacters(buildMatchTextFromMarkedSnippet(needle, '\x01', '\x02'));
  return { line, snippet, matchText };
}
