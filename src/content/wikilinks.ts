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
  const paths = new Map<string, string[]>();
  const titles = new Map<string, string>();
  const aliases = new Map<string, string>();
  for (const note of notes) {
    const name = key(path.posix.basename(note.path));
    const candidates = paths.get(name);
    if (candidates) candidates.push(note.path);
    else paths.set(name, [note.path]);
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

  return (raw: string, fromPath: string): string | undefined => {
    const target = normalizeNotePath(raw);
    const file = target.toLowerCase().endsWith('.md') ? target : target + '.md';
    const relative = file.startsWith('./') || file.startsWith('../');
    const rooted = file.startsWith('/');
    const destination = relative
      ? path.posix.join(path.posix.dirname(fromPath), file)
      : rooted
        ? file.slice(1)
        : file;
    const lookup = destination.toLowerCase();
    const candidates = paths.get(path.posix.basename(lookup)) ?? [];
    if (candidates.includes(destination)) return destination;
    const exact = candidates.filter((candidate) => key(candidate) === lookup);
    if (exact.length || relative || rooted) return closest(exact, fromPath);

    // Never discard an explicit folder, even when only one basename matches.
    if (lookup.includes('/')) {
      return closest(
        candidates.filter((candidate) => key(candidate).endsWith('/' + lookup)),
        fromPath,
      );
    }
    return closest(candidates, fromPath) ?? aliases.get(key(target)) ?? titles.get(key(target));
  };
}
