// unicode61 treats an unspaced run as one token. Keep the original prefix
// (including mixed identifiers) and also look for words at token starts.
// Use a fixed locale, independent of the desktop's language preferences.
let segmenter: Intl.Segmenter | undefined;
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]+/gu;

function extraWords(query: string) {
  const words: string[] = [];
  for (const [run] of query.normalize('NFC').matchAll(cjk)) {
    segmenter ??= new Intl.Segmenter('ja', { granularity: 'word' });
    for (const { segment, isWordLike } of segmenter.segment(run)) {
      if (!isWordLike || (segment.length === 1 && !/\p{Script=Han}/u.test(segment))) continue;
      words.push(segment);
      if (words.length === 32) return words;
    }
  }
  return words;
}

export function lexicalQuery(query: string, hybrid = false) {
  const clean = query.replace(/["*^()]/g, ' ').trim();
  if (!clean) return '""';
  const words = clean.split(/\s+/);
  const expanded = extraWords(clean);
  const terms = expanded.length ? [...new Set([...words, ...expanded])] : words;
  // In a sentence, a one-letter prefix can scan a large fraction of
  // the dictionary. Keep single-term completion and CJK token starts.
  return terms
    .map((word) => {
      const exact =
        hybrid &&
        words.length > 1 &&
        word.length < 4 &&
        !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(word);
      return `"${word}"${exact ? '' : '*'}`;
    })
    .join(' OR ');
}
