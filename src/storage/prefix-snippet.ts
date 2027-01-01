// Single-prefix specialization of SQLite 3.54.1 fts5SnippetFunction.
// unicode61 with tokenchars '+#' is unambiguous in this subset. For one
// phrase, every nonempty window gets 999 + hit count, plus a possible
// sentence bonus. Fall back to SQLite for any other tokenizer/query shape.
interface Window {
  pos: number;
  offset: number;
  count: number;
  sentence?: boolean;
  eligible?: boolean;
}

const token = new Uint8Array(128);
for (let i = 0; i < token.length; ++i)
  token[i] = /[a-z0-9+#]/i.test(String.fromCharCode(i)) ? 1 : 0;

export function asciiSnippet(
  text: string,
  query: string,
  start: string,
  end: string,
  tokens: number,
) {
  const match = /^"([a-z0-9+#]+)"\*$/i.exec(query);
  if (
    !match?.[1] ||
    match[1].length > 1024 ||
    text.includes('\0') ||
    Buffer.byteLength(text) !== text.length
  )
    return;
  const needle = match[1].toLowerCase();
  const width = Math.min(tokens, 64);
  const { anchor, best, size } = selectWindow(text, needle, width);
  return render(text, needle, start, end, width, anchor, best, size);
}

function selectWindow(text: string, needle: string, width: number) {
  const prefix = new RegExp(needle.replaceAll('+', '\\+'), 'gi');
  let pos = 0,
    cursor = 0;
  // Only token distances within one window are observable. Preserve the
  // extra token to distinguish a suffix ellipsis from a true document end.
  function advance(to: number): Window {
    const cap = pos + width + 1;
    while (cursor < to && pos < cap) {
      if (!token[text.charCodeAt(cursor++)]) continue;
      while (token[text.charCodeAt(cursor)]) ++cursor;
      ++pos;
    }
    cursor = to;
    return { pos, offset: to, count };
  }
  const boundary = /[.:][ \n\t\r]+(?=[a-zA-Z0-9+#])/g;
  let next = (text.includes('.') || text.includes(':')) && boundary.test(text);
  let sentence: Window = { pos: 0, offset: 0, count: 0 };
  let count = 0,
    lastHit = 0,
    score = 0,
    anchor = sentence,
    margin = 0;
  // Until its first hit leaves the window, each candidate gains one point
  // per further hit. Finalize in start order, retaining at most 2 * width.
  const pending: Window[] = [];
  function finish(before: number) {
    while (pending.length && pending[0]!.pos + width <= before) {
      const w = pending.shift()!;
      if (w.sentence && !w.eligible) continue;
      const value = count - w.count + (w.sentence ? (w.pos ? 100 : 120) : 0);
      if (value <= score) continue;
      score = value;
      anchor = w;
      margin = w.sentence ? 0 : Math.floor((width - (lastHit - w.pos + 1)) / 2);
    }
  }
  while (prefix.test(text)) {
    const i = prefix.lastIndex - needle.length;
    if (token[text.charCodeAt(i - 1)]) continue;
    while (next && boundary.lastIndex <= i) {
      sentence = advance(boundary.lastIndex);
      next = boundary.test(text);
    }
    const hit = advance(i);
    // A hit strictly after the start triggers SQLite's sentence bonus,
    // even if this hit is itself outside that starting window.
    if (pos > sentence.pos) sentence.eligible = true;
    finish(pos);
    if (!sentence.sentence && pos < sentence.pos + width) {
      sentence.sentence = true;
      sentence.count = count;
      pending.push(sentence);
    }
    count++;
    pending.push(hit);
    lastHit = pos;
  }
  finish(Infinity);
  const size = advance(text.length).pos;
  const best =
    size <= width
      ? 0
      : anchor.sentence
        ? anchor.pos
        : Math.max(0, Math.min(size - width, anchor.pos - margin));

  return { anchor, best, size };
}

function render(
  text: string,
  needle: string,
  start: string,
  end: string,
  width: number,
  anchor: Window,
  best: number,
  size: number,
) {
  let from = best ? anchor.offset : 0;
  for (let j = anchor.pos; best && j > best; --j) {
    while (from && !token[text.charCodeAt(from - 1)]) --from;
    while (from && token[text.charCodeAt(from - 1)]) --from;
  }
  let snippet = best ? '...' : '';
  let last = from,
    offset = -1;
  for (let i = best; i < Math.min(best + width, size); ++i) {
    while (from < text.length && !token[text.charCodeAt(from)]) ++from;
    const begin = from;
    while (token[text.charCodeAt(from)]) ++from;
    if (text.slice(begin, Math.min(from, begin + needle.length)).toLowerCase() === needle) {
      if (offset < 0) offset = begin;
      snippet += text.slice(last, begin) + start + text.slice(begin, from) + end;
      last = from;
    }
  }
  snippet += best + width >= size ? text.slice(last) : text.slice(last, from) + '...';
  return { snippet, offset };
}
