import path from 'node:path';
import { normalizeNotePath } from './text-normalization.js';

interface WikiNote {
  path: string;
  title: string;
  aliases: string | null;
}

function key(value: string): string {
  return normalizeNotePath(value).toLowerCase();
}

function addPath(index: Map<string, string[]>, name: string, file: string): void {
  const paths = index.get(name);
  if (paths) paths.push(file);
  else index.set(name, [file]);
}

function sharedFolders(source: string[], candidate: string): number {
  const folders = candidate.split('/');
  let shared = 0;
  while (shared < folders.length - 1 && source[shared] === folders[shared]) shared++;
  return shared;
}

// Equal candidates must keep the same winner across SQLite scan orders and watcher updates.
function closest(paths: string[], fromPath: string): string | undefined {
  if (paths.length < 2) return paths[0];
  const source = fromPath.split('/').slice(0, -1);
  let best = paths[0]!;
  let rank = sharedFolders(source, best);
  for (const candidate of paths.slice(1)) {
    const shared = sharedFolders(source, candidate);
    if (
      shared > rank ||
      (shared === rank &&
        (candidate.length < best.length || (candidate.length === best.length && candidate < best)))
    ) {
      best = candidate;
      rank = shared;
    }
  }
  return best;
}

export function createWikiTargetResolver(notes: readonly WikiNote[]) {
  const byPath = new Map<string, string[]>();
  const byName = new Map<string, string[]>();
  const titles = new Map<string, string>();
  const aliases = new Map<string, string>();
  for (const note of notes) {
    const normalized = key(note.path);
    addPath(byPath, normalized, note.path);
    addPath(byName, path.posix.basename(normalized), note.path);
    titles.set(key(note.title), note.path);
    if (!note.aliases) continue;
    try {
      const values: unknown = JSON.parse(note.aliases);
      if (!Array.isArray(values)) continue;
      for (const alias of values) {
        if (typeof alias !== 'string' || !alias) continue;
        const label = key(alias);
        if (!aliases.has(label)) aliases.set(label, note.path);
      }
    } catch {
      // Malformed stored aliases must not hide a valid filename or title.
    }
  }

  function exact(file: string, fromPath: string): string | undefined {
    const matches = byPath.get(file.toLowerCase());
    if (!matches) return undefined;
    return matches.includes(file) ? file : closest(matches, fromPath);
  }

  return (raw: string, fromPath: string): string | undefined => {
    const target = normalizeNotePath(raw);
    // Preserve an explicit attachment extension when the catalog contains it.
    const named = byName.has(path.posix.basename(target).toLowerCase());
    const file = named || /\.md$/i.test(target) ? target : target + '.md';
    const folder = path.posix.dirname(fromPath);
    if (file.startsWith('./') || file.startsWith('../'))
      return exact(path.posix.join(folder, file), fromPath);
    if (file.startsWith('/')) return exact(file.slice(1), fromPath);

    // Both common cases use a direct lookup even in vaults with many Index.md files.
    const direct = exact(file, fromPath);
    if (direct) return direct;
    const local = exact(folder + '/' + file, fromPath);
    if (local?.startsWith(folder + '/')) return local;

    // Never discard an explicit folder, even when only one basename matches.
    const lookup = file.toLowerCase();
    const candidates = byName.get(path.posix.basename(lookup)) ?? [];
    if (lookup.includes('/')) {
      return closest(
        candidates.filter((candidate) => key(candidate).endsWith('/' + lookup)),
        fromPath,
      );
    }
    return closest(candidates, fromPath) ?? aliases.get(key(target)) ?? titles.get(key(target));
  };
}
