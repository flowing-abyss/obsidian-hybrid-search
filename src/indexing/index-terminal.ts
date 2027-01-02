import { isSectioned } from '../contracts/documents.js';
// Leave the final cell free so a terminal never wraps into the other row.
export function terminalWidth(): number {
  return Math.max(1, (process.stderr.columns || 80) - 1);
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function fileLabel(file: string): string {
  const width = terminalWidth() - 2;
  if (width < 1) return '';
  const text = file.normalize('NFC').replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, ' ');
  if (text.length * 2 <= width) return '  ' + text;
  // Keep the extension and the distinguishing end of a long path. Count
  // unfamiliar graphemes conservatively, including CJK and joined emoji.
  const parts = Array.from(graphemes.segment(text), (part) => part.segment);
  let used = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    used += /^[\u0020-\u04ff]$/u.test(parts[i]!) ? 1 : 2;
    if (used > width || (used === width && i > 0)) return '  …' + parts.slice(i + 1).join('');
  }
  return '  ' + text;
}

export function createFileIndicator() {
  const active = new Set<string>();
  let visible: string | undefined;
  // Keep the cursor on the bar so counts and file names update independently.
  function draw(file: string) {
    visible = file;
    process.stderr.write('\n\r\x1b[2K' + fileLabel(file) + '\x1b[1A\r');
  }

  return {
    trackFile(this: void, file: string) {
      active.add(file);
      // Markdown reads overlap. Prefer the active document, then the oldest
      // unfinished note, rather than flashing every item added to the batch.
      if (!visible || !active.has(visible) || isSectioned(file)) draw(file);
      return () => {
        active.delete(file);
        if (file !== visible) return;
        const next = active.values().next().value;
        if (next) draw(next);
      };
    },
    finish() {
      if (visible) process.stderr.write('\n\r\x1b[2K\x1b[1A\r');
      process.stderr.write('\n');
    },
  };
}
