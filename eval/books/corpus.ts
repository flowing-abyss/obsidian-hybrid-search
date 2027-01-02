import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { dbFile, readJson, sha } from '../bench/runtime.js';

const root = path.resolve('fixtures/books');
const notes = path.join(root, 'notes');
interface Source {
  language: string;
  url: string;
  sha256: string;
  bytes: number;
  pages: number;
}
export const manifest = readJson<Record<string, Source>>(path.join(root, 'manifest.json'));

export interface Question {
  id: string;
  group: string;
  text: string;
  kind: string;
  direction: string;
  path: string;
  translation: boolean;
  markers: Record<number, string>;
  weak?: Record<number, string>;
}

function lines(name: string) {
  return readFileSync(path.join(root, name + '.tsv'), 'utf8')
    .trimEnd()
    .split(/\r?\n/)
    .slice(1)
    .map((row) => row.split('\t'));
}

export function questions(split: 'work' | 'control'): Question[] {
  const result: Question[] = [];
  const decoys = lines('weak');
  for (const [note, lang, kind, text] of lines('personal-' + split)) {
    assert(note && lang && kind && text && existsSync(path.join(notes, note + '.md')));
    result.push({
      id: note + '-' + kind,
      group: note,
      path: note + '.md',
      kind,
      text,
      direction: lang + '-' + lang,
      translation: false,
      markers: {},
    });
  }
  for (const [book, id, kind, pages, lang, text, translation] of lines(split)) {
    assert(book && manifest[book] && id && kind && pages && lang && text);
    const markers: Record<number, string> = {};
    for (const target of pages.split(',')) {
      const [n, words] = target.split(':');
      const page = Number(n);
      assert(
        Number.isInteger(page) &&
          page > 0 &&
          page <= manifest[book].pages &&
          words &&
          !markers[page],
        target,
      );
      markers[page] = words;
    }
    const group = book + '-' + id;
    const target = manifest[book].language;
    const weak: Record<number, string> = {};
    for (const [doc, fact, reason, locations] of decoys) {
      if (doc !== book || fact !== id) continue;
      assert(locations && reason);
      for (const location of locations.split(',')) {
        const page = Number(location);
        assert(page > 0 && page <= manifest[book].pages && !markers[page] && !weak[page]);
        weak[page] = reason;
      }
    }
    const item = {
      weak,
      id: group + '-' + lang,
      group,
      path: book + '.pdf',
      kind,
      text,
      markers,
      direction: lang + '-' + target,
      translation: false,
    };
    result.push(item);
    if (translation) {
      const other = lang === 'ru' ? 'en' : 'ru';
      result.push({
        ...item,
        id: group + '-' + other,
        text: translation,
        direction: other + '-' + target,
        translation: true,
      });
    }
  }
  assert.equal(new Set(result.map((q) => q.id)).size, result.length);
  assert.equal(new Set(result.map((q) => q.text)).size, result.length);
  return result;
}

async function digest(file: string) {
  assert(lstatSync(file).isFile(), 'Expected regular file ' + file);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

function catalog(mixed: boolean) {
  const entries = readdirSync(notes)
    .filter((file) => file.endsWith('.md'))
    .map((file) => ({
      file: file.normalize('NFC'),
      hash: sha(readFileSync(path.join(notes, file))),
    }));
  if (mixed)
    for (const [key, book] of Object.entries(manifest)) {
      entries.push({ file: key + '.pdf', hash: book.sha256 });
    }
  return entries.sort((a, b) => Buffer.compare(Buffer.from(a.file), Buffer.from(b.file)));
}

export async function verifyVault(vault: string) {
  assert(lstatSync(vault).isDirectory());
  const files = readdirSync(vault)
    .filter((f) => ![dbFile, dbFile + '-shm', dbFile + '-wal'].includes(f))
    .map((f) => f.normalize('NFC'))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const mixed = files.some((f) => f.endsWith('.pdf'));
  const manifest = catalog(mixed);
  assert.deepEqual(
    files,
    manifest.map((row) => row.file),
    'Expected the exact books benchmark vault',
  );
  for (const { file, hash } of manifest) {
    assert.equal(
      await digest(path.join(vault, file)),
      hash,
      'Different edition or changed fixture: ' + file,
    );
  }
  return { files, mixed, manifest, hash: sha(JSON.stringify(manifest)) };
}

export async function prepare(vault: string, cache?: string) {
  assert(!existsSync(vault), 'Use a new directory for the books benchmark');
  const stage = mkdtempSync(vault + '.tmp-');
  try {
    for (const { file } of catalog(Boolean(cache))) {
      const source = path.join(file.endsWith('.pdf') ? cache! : notes, file);
      assert(existsSync(source), 'Missing pinned file ' + source);
      copyFileSync(source, path.join(stage, file));
    }
    await verifyVault(stage);
    renameSync(stage, vault);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

// Never replace an imported edition or publish a partial download.
export async function download(cache: string) {
  mkdirSync(cache, { recursive: true });
  for (const [name, book] of Object.entries(manifest)) {
    const file = path.join(cache, name + '.pdf');
    if (existsSync(file)) {
      assert.equal(await digest(file), book.sha256, 'Unexpected edition: ' + file);
      continue;
    }
    const stage = mkdtempSync(file + '.tmp-');
    try {
      const tmp = path.join(stage, name + '.pdf');
      const response = await fetch(book.url, { signal: AbortSignal.timeout(600_000) });
      assert(response.ok && response.body, book.url + ' HTTP ' + response.status);
      const handle = await open(tmp, 'wx');
      let bytes = 0;
      try {
        for await (const chunk of response.body) {
          bytes += chunk.byteLength;
          assert(bytes <= book.bytes, 'Larger than pinned PDF: ' + file);
          await handle.writeFile(chunk);
        }
      } finally {
        await handle.close();
      }
      assert.equal(await digest(tmp), book.sha256, 'Different edition from ' + response.url);
      copyFileSync(tmp, file, constants.COPYFILE_EXCL);
      console.log(name, bytes, book.sha256, response.url);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
}
