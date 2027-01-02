import fs from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';

interface NoteSourceReader {
  physicalPath(notePath: string): string | undefined;
  fingerprint(notePath: string): string;
  binary(notePath: string, maxBytes: number): Promise<Buffer | null>;
  read(notePath: string): string | null;
}

function errorCode(error: unknown): string | undefined {
  return error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

function isMissing(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function readError(notePath: string, cause: unknown): Error {
  return new Error(`Cannot read note ${notePath} (${errorCode(cause) ?? 'filesystem error'})`, {
    cause,
  });
}

function readFile(fullPath: string, notePath: string): string | null {
  try {
    return fs.readFileSync(fullPath, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw readError(notePath, error);
  }
}

/** Directory names are cached for one read batch, never note contents. */
export function createNoteSourceReader(vaultPath: string): NoteSourceReader {
  const directories = new Map<string, Map<string, string[]>>();

  const readNames = (directory: string, notePath: string): Map<string, string[]> | null => {
    const cached = directories.get(directory);
    if (cached) return cached;
    let names: string[];
    try {
      names = fs.readdirSync(directory);
    } catch (error) {
      if (isMissing(error)) return null;
      throw readError(notePath, error);
    }
    const normalized = new Map<string, string[]>();
    for (const name of names) {
      const key = name.normalize('NFD');
      const matches = normalized.get(key) ?? [];
      matches.push(name);
      normalized.set(key, matches);
    }
    directories.set(directory, normalized);
    return normalized;
  };

  // The vault itself may be a symlink. Entries beneath it come from the index
  // and must never redirect a lookup into another vault, including after a move.
  const locate = (notePath: string) => {
    const components = notePath.split('/');
    if (
      path.isAbsolute(notePath) ||
      components.some(
        (c) => !c || c === '..' || c === '.' || (process.platform === 'win32' && /[\\:]/.test(c)),
      )
    )
      throw readError(notePath, new Error('Invalid source path'));
    let directory = vaultPath;
    try {
      for (const [i, component] of components.entries()) {
        let file = path.join(directory, component);
        let stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stat) {
          const matches = readNames(directory, notePath)?.get(component.normalize('NFD'));
          if (!matches?.length) return null;
          if (matches.length > 1) throw new Error('ambiguous normalized path');
          file = path.join(directory, matches[0]!);
          stat = fs.lstatSync(file);
        }
        if (stat.isSymbolicLink()) throw new Error('Source is a symlink');
        directory = file;
        if (!stat.isDirectory())
          return i === components.length - 1 && stat.isFile() ? { file, stat } : null;
      }
    } catch (error) {
      if (isMissing(error)) return null;
      if (error instanceof Error && error.message === 'ambiguous normalized path')
        throw new Error(`Cannot read note ${notePath}: ambiguous normalized path`, {
          cause: error,
        });
      throw readError(notePath, error);
    }
    throw readError(notePath, { code: 'EISDIR' });
  };
  return {
    physicalPath(notePath) {
      return locate(notePath)?.file;
    },
    fingerprint(notePath) {
      const entry = locate(notePath);
      if (!entry) return '';
      const { dev, ino, size, mtimeMs, ctimeMs } = entry.stat;
      return [dev, ino, size, mtimeMs, ctimeMs].join('/');
    },
    async binary(notePath, maxBytes) {
      const entry = locate(notePath);
      if (!entry) return null;
      if (entry.stat.size > maxBytes) throw new Error('Source exceeds the binary read limit');
      const file = await open(entry.file, 'r');
      try {
        const current = await file.stat();
        if (
          current.ino !== entry.stat.ino ||
          current.dev !== entry.stat.dev ||
          current.size !== entry.stat.size
        )
          throw readError(notePath, new Error('Source changed'));
        const bytes = Buffer.allocUnsafeSlow(current.size);
        let at = 0;
        while (at < bytes.length) {
          const { bytesRead } = await file.read(bytes, at, bytes.length - at, at);
          if (!bytesRead) return null;
          at += bytesRead;
        }
        return bytes;
      } finally {
        await file.close();
      }
    },
    read(notePath) {
      if (!/\.md$/i.test(notePath)) return null;
      const entry = locate(notePath);
      return entry ? readFile(entry.file, notePath) : null;
    },
  };
}

/** Treat the selected root as authoritative, including a symlink spelling of
 * the vault itself. No descendant may redirect indexing outside that root. */
export function statNoteSource(root: string, fullPath: string): fs.Stats {
  const relative = path.relative(root, fullPath);
  const components = relative.split(path.sep);
  if (!relative || path.isAbsolute(relative) || components[0] === '..')
    throw new Error('Invalid source path outside the vault');
  let current = path.resolve(root);
  for (const [index, component] of components.entries()) {
    current = path.join(current, component);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) throw new Error('Cannot index a symbolic link in the vault');
    if (index === components.length - 1) return stat;
  }
  throw new Error('Invalid source path');
}
