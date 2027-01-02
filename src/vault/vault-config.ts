import { existsSync, lstatSync, statSync } from 'node:fs';
import path from 'node:path';
import { readVaultLocator } from '../storage/vault-locator.js';

const INDEX_FILENAME = '.obsidian-hybrid-search.db';

export function validateVaultPath(vaultPath: string | undefined): asserts vaultPath is string {
  if (vaultPath === undefined) {
    throw new Error('OBSIDIAN_VAULT_PATH environment variable is required');
  }
  if (vaultPath.trim().length === 0) {
    throw new Error('OBSIDIAN_VAULT_PATH must name an existing directory (received an empty path)');
  }
  let isDirectory = false;
  try {
    isDirectory = statSync(vaultPath).isDirectory();
  } catch {
    // Convert missing/unreadable paths to a stable startup diagnostic below.
  }
  if (!isDirectory) {
    throw new Error(`OBSIDIAN_VAULT_PATH must name an existing directory: ${vaultPath}`);
  }
}

/** Walk up from cwd looking for a file/dir with the given name. Returns the containing dir or undefined. */
function walkUpFind(name: string): string | undefined {
  let dir = process.cwd();
  while (true) {
    if (existsSync(path.join(dir, name))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function isCanonicalIndex(dbFile: string): boolean {
  const name = path.basename(dbFile);
  if (name === INDEX_FILENAME) return true;
  if (name.toLowerCase() !== INDEX_FILENAME) return false;

  // Case variants can be separate locators on a case-sensitive filesystem.
  const canonical = path.join(path.dirname(dbFile), INDEX_FILENAME);
  const index = lstatSync(canonical, { throwIfNoEntry: false });
  const file = lstatSync(dbFile, { throwIfNoEntry: false });
  return Boolean(index && file && index.dev === file.dev && index.ino === file.ino);
}

/** Select the vault; defaults are restored later from its actual database connection. */
export function discoverConfig(dbPathOpt?: string): void {
  const explicitVault = process.env.OBSIDIAN_VAULT_PATH;
  if (explicitVault !== undefined) {
    validateVaultPath(explicitVault);
    return;
  }

  let dbFile: string | undefined = dbPathOpt;
  if (!dbFile) {
    const vaultDir = walkUpFind(INDEX_FILENAME);
    if (vaultDir) dbFile = path.join(vaultDir, INDEX_FILENAME);
  }

  if (!dbFile) {
    const inferredVault = walkUpFind('.obsidian');
    if (inferredVault) {
      process.env.OBSIDIAN_VAULT_PATH = inferredVault;
      return;
    }
    throw new Error(
      `Could not find ${INDEX_FILENAME}\n` +
        'Run this command from inside your Obsidian vault, use --db <path>, or set OBSIDIAN_VAULT_PATH.',
    );
  }

  // A copied index can retain the original vault's path after relocation.
  if (isCanonicalIndex(dbFile)) {
    const file = lstatSync(dbFile, { throwIfNoEntry: false });
    if (file?.isSymbolicLink()) {
      throw new Error(`The vault database cannot be a symbolic link: ${dbFile}`);
    }
    if (file?.isFile()) process.env.OBSIDIAN_VAULT_PATH = path.dirname(path.resolve(dbFile));
    return;
  }

  try {
    // A locator supplies only the target vault, never its provider or ignore defaults.
    process.env.OBSIDIAN_VAULT_PATH = readVaultLocator(dbFile) || path.dirname(dbFile);
  } catch {
    // DB unreadable — let normal startup errors surface without inventing a target.
  }
}
