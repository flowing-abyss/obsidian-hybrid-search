import { expect, it } from 'vitest';
import { checkPassage } from '../eval/bench/probes.js';

it('distinguishes a correct snippet from a jump into the wrong Cyrillic passage', () => {
  const opening = '# Поле\n\n🗻 Начало пути.\n\n';
  const heading = '# Лес';
  const sentence = 'Здесь растёт кипрей.';
  const source = opening + heading + '\n\n' + sentence + '\n';
  const target = {
    heading,
    sentence,
    query: 'кипрей',
    start: opening.length,
    end: source.length - 1,
  };
  const anchor = {
    kind: 'bm25' as const,
    headingPath: heading,
    matchText: sentence,
    charStart: target.start,
    charEnd: target.end,
  };
  const preview = { snippet: sentence, previewAnchors: [anchor], primaryAnchorIndex: 0 };
  expect(checkPassage(preview, target)).toEqual({
    snippetHit: true,
    fragmentHit: true,
    jumpHit: true,
  });
  const shifted = { ...anchor, charStart: [...opening].length };
  expect(checkPassage({ ...preview, previewAnchors: [shifted] }, target)).toEqual({
    snippetHit: true,
    fragmentHit: false,
    jumpHit: false,
  });
  const unrelated = { ...anchor, matchText: 'Начало пути.' };
  expect(checkPassage({ ...preview, previewAnchors: [unrelated] }, target).jumpHit).toBe(false);
  expect(checkPassage({ snippet: opening }, target)).toEqual({
    snippetHit: false,
    fragmentHit: false,
    jumpHit: false,
  });
});
