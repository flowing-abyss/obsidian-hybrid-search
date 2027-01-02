import Table from 'cli-table3';
import { Command } from 'commander';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pc from 'picocolors';
import { isPdf } from '../content/pdf.js';
import { parseCliIntegerOption, parseCliNumberOption } from '../contracts/boundary-validation.js';
import {
  extensions,
  isBook,
  type DocumentExtension,
  type PassageTarget,
} from '../contracts/documents.js';
import { getChunkPolicyStatus, getIndexContextLength } from '../indexing/chunk-policy.js';
import { createIndexService, openIndexDatabase } from '../indexing/index-service.js';
import { createIndexProgress, formatDuration } from '../indexing/indexer.js';
import { activeModelName, primeEmbeddingDim } from '../inference/embedder.js';
import { MAX_CPU_THREADS, saveCpuThreads } from '../inference/inference-settings.js';
import { enableModelDownloadProgress } from '../inference/model-download-progress.js';
import { config } from '../runtime/config.js';
import { isAmbiguousNotePathError, readDocuments, search } from '../search/searcher.js';
import {
  applyDbConfigDefaults,
  closeDb,
  getFailedChunks,
  getNotesNeedingRepair,
  getStats,
  getStoredEmbeddingDim,
  getStoredModel,
} from '../storage/db.js';
import { pdfCoverage } from '../storage/pdf-queries.js';
import { createNoteSourceReader, statNoteSource } from '../vault/note-source.js';
import { discoverConfig } from '../vault/vault-config.js';
import {
  formatSnippetForTable,
  getSearchTableLayout,
  truncatePathMiddle,
  wrapPathForTable,
} from './cli-table-layout.js';
import { runHttpMcpServerCli } from './mcp-http-server.js';
import { runStdioMcpServer } from './mcp-stdio-server.js';
import { ensureMcpServer, formatMcpInfo, getMcpStatus, stopMcpServer } from './mcp-supervisor.js';
import { buildStatusPayload } from './status-payload.js';
import { handleStdioLine } from './stdio-server.js';

const execAsync = promisify(execFile);

/**
 * Read the package version from the nearest package.json above this module.
 * The depth differs between the compiled layout (dist/src/) and running the
 * sources directly (src/), so the file is located rather than assumed.
 */
function readPackageVersion(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    const candidate = path.join(dir, 'package.json');
    if (existsSync(candidate)) {
      return (JSON.parse(readFileSync(candidate, 'utf-8')) as { version: string }).version;
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('Could not locate package.json for the CLI version');
    dir = parent;
  }
}

const version = readPackageVersion();

function failCliValidation(err: unknown): never {
  console.error('Error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
}

function failAmbiguousPath(err: unknown): boolean {
  if (!isAmbiguousNotePathError(err)) return false;
  console.error(`Found ${err.candidates.length} matches:`);
  err.candidates.forEach((candidate, index) => {
    console.error(`  ${index + 1}. ${candidate}`);
  });
  console.error('Use full path to disambiguate');
  process.exit(1);
}

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parseAllowedHostsEnv(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((host) => host.trim())
    .filter((host) => host.length > 0);
}

function normalizeCliAllowedHosts(hosts: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const host of hosts) {
    const value = host.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    normalized.push(value);
  }
  return normalized;
}

/** Truncate text at a word boundary, appending '...' if cut */
function truncateAtWord(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > maxLen * 0.7 ? cut.slice(0, lastSpace) : cut) + '...';
}

function validLocation(n?: number) {
  return n !== undefined && Number.isSafeInteger(n) && n > 0;
}
function targetState(result: { path: string; page?: number; annotation?: string; line?: number }) {
  const annotation =
    result.annotation && /^[1-9]\d{0,9}R(?:[1-9]\d{0,4})?$/.test(result.annotation)
      ? '&annotation=' + result.annotation
      : '';
  return isPdf(result.path)
    ? "{subpath:'#page=" + result.page + annotation + "'}"
    : '{line:' + ((result.line ?? 1) - 1) + '}';
}
async function openInObsidian(
  vaultPath: string,
  results: {
    path: string;
    passage?: PassageTarget;
    page?: number;
    annotation?: string;
    line?: number;
  }[],
): Promise<void> {
  const vault = 'vault=' + path.basename(vaultPath);
  const executable =
    process.platform === 'darwin'
      ? '/Applications/Obsidian.app/Contents/MacOS/obsidian'
      : 'obsidian';
  for (const result of results) {
    const file = result.path.normalize('NFC');
    if (!file) continue;
    const page = result.page;
    if (
      isBook(file) ||
      (validLocation(page) && isPdf(file)) ||
      (validLocation(result.line) && !isPdf(file))
    ) {
      const state = targetState(result);
      // The CLI's open command treats #page= as part of the filename. Only
      // base64 data enters the fixed script; vault names travel as argv.
      const encoded = Buffer.from(file).toString('base64');
      const passage = Buffer.from(JSON.stringify(result.passage ?? null)).toString('base64');
      const code = `(async()=>{
        const decode=s=>new TextDecoder().decode(Uint8Array.from(atob(s),c=>c.charCodeAt(0)));
        const f=app.vault.getFileByPath(decode('${encoded}'));
        if(!f)throw Error('Missing document');
        let service;
        document.dispatchEvent(new CustomEvent('abyss-documents:preview-v1',{detail:v=>service=v}));
        if(/^docx$/i.test(f.extension)&&service?.canOpen&&!service.canOpen(f)){
          const controller=new AbortController();
          try{await service.open(f,controller.signal)}catch{console.warn('DOCX preview unavailable. Using the system application.')}finally{controller.abort()}
        }
        if(/^docx?$/i.test(f.extension)&&!service?.canOpen?.(f)){
          await app.openWithDefaultApp(f.path);
        }else{
          const passage=JSON.parse(decode('${passage}'));
          const eState=${isBook(file) ? '{}' : state};
          if(passage)Object.assign(eState,{hybridSearchPath:f.path,hybridSearchSection:passage.section,hybridSearchPassage:passage});
          const leaf=app.workspace.getLeavesOfType('abyss-document-view').find(l=>l.getViewState().state?.file===f.path)||app.workspace.getLeaf('tab');
          await leaf.openFile(f,{active:true,eState});
        }
        return 'ohs-opened'})()`.replaceAll('\n', ' ');
      try {
        const { stdout } = await execAsync(executable, [vault, 'eval', 'code=' + code], {
          timeout: 10000,
        });
        if (/^(?:=> )?ohs-opened\s*$/m.test(stdout)) continue;
      } catch {
        // Older hosts can still open the file through the normal command.
      }
      if (isBook(file)) console.error('Passage navigation unavailable. Opening the document.');
      else if (!page) console.error('Line navigation unavailable. Opening the note.');
      else console.error(`Page navigation unavailable. Open [[${file}#page=${page}]]`);
    }
    try {
      const { stdout } = await execAsync(executable, [vault, 'open', 'path=' + file, 'newtab'], {
        timeout: 10000,
      });
      if (/^Error:/m.test(stdout)) throw new Error('Obsidian could not open this file');
    } catch (error) {
      console.error(
        `Failed to open ${file}:`,
        error instanceof Error ? error.message : String(error),
      );
      process.exitCode = 1;
    }
  }
}

interface SearchOpts {
  path?: string;
  mode?: 'hybrid' | 'semantic' | 'fulltext' | 'title';
  ext?: DocumentExtension;
  within?: string;
  scope: string[];
  folder: string[];
  limit?: string;
  threshold: string;
  tag: string[];
  frontmatter: string[];
  prop: string[];
  related?: boolean;
  depth: string;
  direction?: 'outgoing' | 'backlinks' | 'both';
  linkType?: 'wiki' | 'markdown' | 'all';
  snippetLength?: string;
  json?: boolean;
  open?: boolean;
  extended?: boolean;
  onlyPaths?: boolean;
  onlyAbsolutePaths?: boolean;
  rerank?: boolean;
  anchors?: boolean;
}

interface ReindexOpts {
  force?: boolean;
  errors?: boolean;
  threads?: string;
}

/**
 * Re-embeds only the notes that hold rejected chunks. A chunk keeps its `failed`
 * status until the note itself changes, so after a provider outage or a bad key
 * the gaps would otherwise stay in the index indefinitely.
 */
async function reindexFailedNotes(): Promise<void> {
  await init();
  const paths = getNotesNeedingRepair();

  if (paths.length === 0) {
    process.stderr.write('Nothing to repair.\n');
    return;
  }

  const noun = paths.length === 1 ? 'note' : 'notes';
  const header = `Repairing ${String(paths.length)} ${noun} with indexing errors...`;
  const progress = process.stderr.isTTY ? createIndexProgress(paths.length, header) : undefined;
  if (!progress) process.stderr.write(header + '\n');
  const startTime = Date.now();
  const result = await cliIndexer
    .reindexFiles(
      paths,
      progress?.update ??
        ((processed, total) => {
          process.stderr.write(
            `${processed}/${total} (${Math.round((processed / total) * 100)}%)\n`,
          );
        }),
      progress?.trackFile,
    )
    .finally(() => progress?.finish());
  const failures = result.errors;

  const remaining = getNotesNeedingRepair();
  const repaired = paths.length - remaining.length;
  if (remaining.length > 0 || failures.length > 0) process.exitCode = 1;
  const elapsed = formatDuration((Date.now() - startTime) / 1000);
  const summary = [`${String(repaired)} repaired`, `${String(remaining.length)} still failing`];
  if (failures.length > 0) {
    summary.push(`${String(failures.length)} error${failures.length > 1 ? 's' : ''}`);
  }
  process.stderr.write(`Done in ${elapsed} — ${summary.join(', ')}\n`);

  for (const failure of failures) {
    process.stderr.write(`  ${failure.path}: ${failure.error}\n`);
  }
  // A note can index cleanly and still hold a rejected chunk, so the two lists differ.
  for (const relPath of remaining) {
    if (!failures.some((failure) => failure.path === relPath)) {
      process.stderr.write(`  ${relPath}: still has unreadable pages or rejected embeddings\n`);
    }
  }
}

interface ServeOpts {
  stdio?: boolean;
  http?: boolean;
  host: string;
  port: string;
  allowedHost?: string[];
  allowAnyHost?: boolean;
  foreground?: boolean;
}

const cliIndexer = createIndexService();
async function init(rebuild = false): Promise<void> {
  await openIndexDatabase({ rebuild });
  applyDbConfigDefaults();
  const modelName = currentModelName();
  const stored = getStoredModel();
  if (stored && stored !== modelName)
    process.stderr.write(
      `[warn] Embedding model mismatch: DB has "${stored}", current env has "${modelName}". Restore the recorded model or use full reindex --force.\n`,
    );
  const dimension = getStoredEmbeddingDim();
  if (dimension !== null) primeEmbeddingDim(dimension);
}
let previousChunkNotice: string | undefined;
function reportChunkPolicyNotice(contextLength: number): void {
  const { notice } = getChunkPolicyStatus(contextLength);
  if (notice && notice !== previousChunkNotice) process.stderr.write(`${notice}\n`);
  previousChunkNotice = notice;
}
function currentModelName(): string {
  return activeModelName();
}

/** Color-code a score value based on relevance thresholds. */
function colorScore(score: number): string {
  const s = score.toFixed(2);
  if (score >= 0.8) return pc.green(s);
  if (score >= 0.5) return pc.yellow(s);
  if (score >= 0.2) return s;
  return pc.blackBright(s);
}

/** Format tags and aliases into a single TAGS/ALIASES cell for --extended output. */
function formatMeta(r: { tags: string[]; aliases: string[] }): string {
  return [...r.tags.map((t) => `#${t}`), ...r.aliases].join('\n');
}

/** Build and print the related-mode depth table. */
function printRelatedTable(
  results: Awaited<ReturnType<typeof import('../search/searcher.js').search>>,
  extended: boolean,
): void {
  const table = extended
    ? new Table({
        head: ['DEPTH', 'PATH', 'TAGS/ALIASES', 'SNIPPET'],
        colWidths: [7, 40, 20, 40],
        wordWrap: true,
        style: { head: [] },
      })
    : new Table({
        head: ['DEPTH', 'PATH', 'SNIPPET'],
        colWidths: [7, 45, 55],
        wordWrap: true,
        style: { head: [] },
      });
  for (const r of results) {
    const d = r.depth ?? 0;
    const depthStr = d === 0 ? ' 0 ●' : d > 0 ? `+${d}` : `${d}`;
    const context = r.snippet
      ? truncateAtWord(r.snippet.replace(/\t/g, ' ').replace(/ {2,}/g, ' '), 160)
      : r.title;
    if (extended) {
      table.push([depthStr, r.path, formatMeta(r), context]);
    } else {
      table.push([depthStr, r.path, context]);
    }
  }
  console.log(table.toString());
}

/** Build and print the normal search results table. */
function printSearchTable(
  results: Awaited<ReturnType<typeof import('../search/searcher.js').search>>,
  extended: boolean,
  filterOnlyMode: boolean,
): void {
  const hasSnippets = results.some((r) => (r.snippet ?? '').trim().length > 0);
  const layout = getSearchTableLayout({
    extended,
    filterOnlyMode,
    hasSnippets,
    terminalColumns: process.stdout.columns,
  });

  const heads = [];
  if (!filterOnlyMode) {
    heads.push('SCORE');
  }
  heads.push('PATH');

  if (extended && hasSnippets) heads.push('TAGS/ALIASES', 'SNIPPET');
  else if (extended) heads.push('TAGS/ALIASES');
  else if (hasSnippets) heads.push('SNIPPET');

  const table = new Table({
    head: heads,
    colWidths: layout.colWidths,
    wordWrap: true,
    style: { head: [] },
  });

  for (const r of results) {
    const location = r.page
      ? r.path + '#page=' + r.page + (r.annotation ? '&annotation=' + r.annotation : '')
      : r.line
        ? r.path + ':' + r.line
        : r.path;
    const row = [];
    if (!filterOnlyMode) row.push(colorScore(r.score));
    row.push(
      hasSnippets
        ? wrapPathForTable(location, layout.pathColumnWidth - 2)
        : truncatePathMiddle(location, layout.pathColumnWidth - 2),
    );
    if (extended && hasSnippets) {
      row.push(
        formatMeta(r),
        formatSnippetForTable(r.snippet ?? '', (layout.snippetColumnWidth ?? 47) - 2),
      );
    } else if (extended) {
      row.push(formatMeta(r));
    } else if (hasSnippets) {
      row.push(formatSnippetForTable(r.snippet ?? '', (layout.snippetColumnWidth ?? 60) - 2));
    }
    table.push(row);
  }
  console.log(table.toString());
}

async function fetchUpdateStatus(): Promise<
  | { state: 'up_to_date' }
  | { state: 'update_available'; latestVersion: string }
  | { state: 'offline' }
> {
  try {
    const signal = AbortSignal.timeout(3000);
    const res = await fetch('https://registry.npmjs.org/obsidian-hybrid-search/latest', { signal });
    if (!res.ok) return { state: 'offline' };
    const data = (await res.json()) as { version: string };
    return data.version !== version
      ? { state: 'update_available', latestVersion: data.version }
      : { state: 'up_to_date' };
  } catch {
    return { state: 'offline' };
  }
}

/**
 * Name the CLI was invoked as, so help and usage match the binary the user typed.
 * Falls back to the canonical name for anything else (`tsx src/cli.ts`, custom symlinks).
 */
function invokedName(): string {
  const entry = process.argv[1];
  if (!entry) return 'obsidian-hybrid-search';
  const base = path.basename(entry).replace(/\.[cm]?[jt]s$/, '');
  return base === 'ohs' ? 'ohs' : 'obsidian-hybrid-search';
}

const program = new Command()
  .name(invokedName())
  .description('Hybrid search for your Obsidian vault')
  .version(version)
  .option(
    '--db <path>',
    'Path to .obsidian-hybrid-search.db (auto-discovered from CWD by default)',
  );

// eslint-disable-next-line @typescript-eslint/require-await
program.hook('preAction', async (_thisCommand, actionCommand) => {
  const isServeCommand =
    actionCommand.name() === 'serve' || actionCommand.parent?.name() === 'serve';
  if (isServeCommand) return;

  const opts = program.opts<{ db?: string }>();
  discoverConfig(opts.db);
  const output = actionCommand.opts<{
    json?: boolean;
    onlyPaths?: boolean;
    onlyAbsolutePaths?: boolean;
  }>();
  const interactiveCommand =
    actionCommand.name() === 'search' ||
    (actionCommand.name() === 'reindex' && actionCommand.args.length === 0);
  if (interactiveCommand && !output.json && !output.onlyPaths && !output.onlyAbsolutePaths) {
    enableModelDownloadProgress();
  }
});

program
  .command('mcp')
  .description('Start the MCP server over stdio')
  .action(async () => {
    await runStdioMcpServer();
  });

program
  .command('search [queries...]', { isDefault: true })
  .description('Search the vault (default command). Pass multiple queries for fan-out search.')
  .option(
    '--mode <mode>',
    'Search mode: hybrid|semantic|fulltext|title (applies to text search only)',
    'hybrid',
  )
  .option(
    '--path <path>',
    'Note path for semantic similarity search; with --related, traverses links/backlinks',
  )
  .option('--within <file>', 'Rank passages in one exact vault-relative file')
  .option('--ext <format>', 'Restrict results to ' + extensions.join(', '))
  .option(
    '--scope <scope>',
    'Limit to subfolder(s). Repeatable; prefix with "-" to exclude',
    (v: string, a: string[]) => [...a, v],
    [] as string[],
  )
  .option(
    '--folder <folder>',
    'Short for --scope',
    (v: string, a: string[]) => [...a, v],
    [] as string[],
  )
  .option(
    '--limit <n>',
    'Maximum results for search/filter modes; 0 means no limit; --related uses --depth',
  )
  .option('--threshold <n>', 'Minimum score threshold 0..1 for search/path modes', '0')
  .option(
    '--tag <tag>',
    'Filter by tag. Repeatable; prefix with "-" to exclude',
    (v: string, a: string[]) => [...a, v],
    [] as string[],
  )
  .option(
    '--frontmatter <filter>',
    'Filter by frontmatter field (e.g., status:todo). Repeatable; prefix with "-" to exclude',
    (v: string, a: string[]) => [...a, v],
    [] as string[],
  )
  .option(
    '--prop <filter>',
    'Short for --frontmatter',
    (v: string, a: string[]) => [...a, v],
    [] as string[],
  )
  .option('--related', 'Graph traversal: show notes linked to/from this note (path input only)')
  .option('--depth <n>', 'Traversal depth for --related mode', '1')
  .option(
    '--direction <direction>',
    'Direction for --related: outgoing|backlinks|both (default: both)',
  )
  .option('--link-type <type>', 'Graph type for --related: wiki|markdown|all (default: wiki)')
  .option('--snippet-length <n>', 'Max snippet length in characters (default: 300)')
  .option('--json', 'Output as JSON')
  .option('--only-paths', 'Output note paths one per line (for use in pipes)')
  .option(
    '--only-absolute-paths',
    'Output absolute filesystem paths one per line (vault-relative paths prefixed with vault root; useful for Cmd+click in terminal emulators)',
  )
  .option('--open', 'Open results in Obsidian')
  .option('--extended', 'Show tags and aliases column in output table')
  .option(
    '--rerank',
    'Enable cross-encoder re-ranking (downloads ~570MB model on first use, hybrid mode only)',
  )
  .option(
    '--anchors',
    'Include previewAnchors (headingPath, matchText, charStart/charEnd) in JSON output',
  )
  .action(async (queries: string[], opts: SearchOpts) => {
    const effectiveInput = opts.path ?? queries[0];
    const frontmatterFilters = [...opts.frontmatter, ...opts.prop];
    const scopeFilters = [...opts.scope, ...opts.folder];
    const hasFilters =
      frontmatterFilters.length > 0 ||
      opts.tag.length > 0 ||
      scopeFilters.length > 0 ||
      opts.ext !== undefined;
    if (opts.ext !== undefined && !extensions.includes(opts.ext))
      failCliValidation(new Error('Expected --ext ' + extensions.join(', ')));
    if (!effectiveInput && !hasFilters) {
      program.help();
      return;
    }

    const isFilterOnlyMode = !effectiveInput && !opts.path;
    // No explicit --limit in filter-only mode → 0 (return all). Otherwise use the specified value or default 10.
    let parsedLimit: number;
    let threshold: number;
    let depth: number;
    let snippetLength: number | undefined;
    try {
      parsedLimit =
        opts.limit !== undefined
          ? parseCliIntegerOption('--limit', opts.limit, { min: 0 })
          : isFilterOnlyMode
            ? 0
            : 10;
      threshold = parseCliNumberOption('--threshold', opts.threshold, { min: 0, max: 1 });
      depth = parseCliIntegerOption('--depth', opts.depth, { min: 0 });
      snippetLength =
        opts.snippetLength !== undefined
          ? parseCliIntegerOption('--snippet-length', opts.snippetLength, { min: 0 })
          : undefined;
      if (
        opts.linkType !== undefined &&
        opts.linkType !== 'wiki' &&
        opts.linkType !== 'markdown' &&
        opts.linkType !== 'all'
      ) {
        throw new Error('Invalid --link-type: expected wiki, markdown, or all');
      }
    } catch (err) {
      failCliValidation(err);
    }

    await init();

    let results;
    try {
      results = await search(effectiveInput ?? '', {
        mode: opts.mode,
        within: opts.within,
        occurrences: Boolean(opts.within),
        ext: opts.ext,
        scope: scopeFilters.length > 0 ? scopeFilters : undefined,
        limit: parsedLimit,
        threshold,
        tag: opts.tag.length > 0 ? opts.tag : undefined,
        frontmatter: frontmatterFilters.length > 0 ? frontmatterFilters : undefined,
        related: opts.related ?? false,
        depth,
        direction: opts.direction,
        linkType: opts.linkType,
        snippetLength,
        notePath: opts.path,
        rerank: opts.rerank ?? false,
        anchors: opts.anchors ?? false,
        queries: !opts.path && queries.length > 1 ? queries : undefined,
      });
    } catch (err) {
      failAmbiguousPath(err);
      throw err;
    }

    if (opts.json) {
      console.log(JSON.stringify(results, null, 2));
      return;
    }

    if (opts.onlyPaths) {
      for (const r of results) {
        console.log(r.path);
      }
      return;
    }

    if (opts.onlyAbsolutePaths) {
      const reader = createNoteSourceReader(config.vaultPath);
      for (const r of results) {
        console.log(reader.physicalPath(r.path) ?? path.join(config.vaultPath, r.path));
      }
      return;
    }

    if (results.length === 0) {
      console.log('No results found.');
      return;
    }

    if (opts.related) {
      printRelatedTable(results, opts.extended ?? false);
      if (opts.open) {
        await openInObsidian(config.vaultPath, results);
      }
      return;
    }

    printSearchTable(results, opts.extended ?? false, isFilterOnlyMode);

    if (opts.open) {
      await openInObsidian(config.vaultPath, results);
    }
  });

program
  .command('reindex [path]')
  .description('Reindex the vault or a specific file')
  .option('--force', 'Rebuild the full index; with a path, only retry that file')
  .option('--errors', 'Retry notes with indexing errors or rejected embeddings')
  .option(
    '--threads <count>',
    'Save local CPU embedding/reranking threads (0 for native auto); restart services to apply',
  )
  .action(async (filePath: string | undefined, opts: ReindexOpts) => {
    if (opts.errors && filePath) {
      failCliValidation(new Error('--errors reindexes the failed notes, so it takes no path'));
    }
    if (opts.threads !== undefined) {
      try {
        saveCpuThreads(
          parseCliIntegerOption('--threads', opts.threads, {
            min: 0,
            max: MAX_CPU_THREADS,
          }),
        );
      } catch (error) {
        failCliValidation(error);
      }
    }
    try {
      if (opts.errors) {
        await reindexFailedNotes();
        return;
      }
      await init(opts.force === true && filePath === undefined);
      const result = await cliIndexer.reindex({ path: filePath, force: opts.force });
      if (filePath) console.log(JSON.stringify(result, null, 2));
      if (result.errors.length > 0) process.exitCode = 1;
      if (pdfCoverage().pdf?.partial?.length)
        process.stderr.write(
          'PDF coverage is partial. See ohs status and retry with ohs reindex --errors.\n',
        );
    } finally {
      await cliIndexer.close();
      closeDb();
    }
  });

program
  .command('status')
  .description('Show indexing status and configuration')
  .option('--recent', 'Include recent activity log')
  .option('--errors', 'Include list of chunks that failed to embed')
  .action(async (opts: { recent?: boolean; errors?: boolean }) => {
    const [, updateInfo] = await Promise.all([init(), fetchUpdateStatus()]);
    const contextLength = await getIndexContextLength();
    const output: Record<string, unknown> = {
      vault: config.vaultPath,
      ...buildStatusPayload({ contextLength, version }),
      ...(updateInfo.state === 'update_available'
        ? {
            latest_version: updateInfo.latestVersion,
            update_command: 'npm install -g obsidian-hybrid-search',
          }
        : updateInfo.state === 'offline'
          ? { version_check: 'offline' }
          : {}),
    };
    if (opts.recent) {
      output.recent_activity = getStats().recentActivity;
    }
    if (opts.errors) {
      output.errors = getFailedChunks();
    }
    console.log(JSON.stringify(output, null, 2));
    reportChunkPolicyNotice(contextLength);
    const failedChunks = Number(output.failed_chunks ?? 0);
    if (!opts.errors && failedChunks > 0) {
      console.warn(
        `⚠️  ${failedChunks} chunk(s) have no embeddings (text search still works). Use --errors to see details.`,
      );
    }
  });

function readRaw(paths: string[]): void {
  const multi = paths.length > 1;
  for (const notePath of paths) {
    const fullPath = path.join(config.vaultPath, notePath);
    if (multi) {
      const header = `── ${notePath} `;
      const line = header + '─'.repeat(Math.max(0, 72 - header.length));
      console.log(`\n${line}\n`);
    }
    if (!existsSync(fullPath)) {
      process.stderr.write(`Note "${notePath}" not found.\n`);
      process.exitCode = 1;
      continue;
    }
    statNoteSource(config.vaultPath, fullPath);
    if (isBook(fullPath))
      throw new Error('Raw document output is disabled. Use search --within instead.');
    if (isPdf(fullPath))
      throw new Error('Binary PDF output is disabled. Use ohs read with --page instead.');
    const raw = readFileSync(fullPath, 'utf-8');
    process.stdout.write(raw);
    if (!raw.endsWith('\n')) process.stdout.write('\n');
  }
}

program
  .command('read <paths...>')
  .description('Read note(s) by vault-relative path and print enriched content')
  .option('--snippet-length <n>', 'Max characters of content per note')
  .option('--page <n>', 'Physical PDF page, starting at 1 (default 1)')
  .option('--no-related', 'Skip links and backlinks lookup')
  .option('--json', 'Output as JSON')
  .option('--raw', 'Output raw file content from vault (with frontmatter, no DB lookup)')
  .action(
    async (
      paths: string[],
      opts: {
        page?: string;
        snippetLength?: string;
        related: boolean;
        json?: boolean;
        raw?: boolean;
      },
    ) => {
      if (opts.raw) {
        readRaw(paths);
        return;
      }

      let snippetLength: number | undefined;
      try {
        snippetLength =
          opts.snippetLength !== undefined
            ? parseCliIntegerOption('--snippet-length', opts.snippetLength, { min: 0 })
            : undefined;
      } catch (err) {
        failCliValidation(err);
      }

      await init();

      const results = await readDocuments(paths, {
        page:
          opts.page === undefined
            ? undefined
            : parseCliIntegerOption('--page', opts.page, { min: 1 }),
        snippetLength,
        related: opts.related,
      });

      if (opts.json) {
        console.log(JSON.stringify(results, null, 2));
        return;
      }

      const multi = results.length > 1;
      for (const r of results) {
        if (multi) {
          const header = `── ${r.path} `;
          const line = header + '─'.repeat(Math.max(0, 72 - header.length));
          console.log(`\n${line}\n`);
        }
        if (!r.found) {
          console.log(multi ? 'Not found.' : `Note "${r.path}" not found.`);
          if (r.suggestions.length > 0) {
            console.log('Did you mean:');
            for (const s of r.suggestions) {
              console.log(`  · ${s}`);
            }
          }
          continue;
        }
        process.stdout.write(r.content);
        if (!r.content.endsWith('\n')) process.stdout.write('\n');
      }
    },
  );

const serveCommand = program
  .command('serve')
  .description('Start a persistent search server')
  .option('--stdio', 'Use Obsidian plugin JSON-lines IPC over stdin/stdout')
  .option('--http', 'Use MCP Streamable HTTP transport (default)')
  .option('--host <host>', 'Host for HTTP MCP server', '127.0.0.1')
  .option('--port <port>', 'Port for HTTP MCP server', '3939')
  .option(
    '--allowed-host <host>',
    'Additional allowed HTTP Host header for MCP clients; repeat for multiple hosts',
    collectOption,
    [],
  )
  .option('--allow-any-host', 'Allow any HTTP Host header by disabling DNS rebinding protection')
  .option('--foreground', 'Run HTTP MCP server in the foreground')
  .action(async (opts: ServeOpts) => {
    const explicitHttp = serveCommand.getOptionValueSource('http') === 'cli';
    const explicitHost = serveCommand.getOptionValueSource('host') === 'cli';
    const explicitPort = serveCommand.getOptionValueSource('port') === 'cli';
    const explicitAllowedHost = serveCommand.getOptionValueSource('allowedHost') === 'cli';
    const explicitAllowAnyHost = serveCommand.getOptionValueSource('allowAnyHost') === 'cli';
    if (
      opts.stdio &&
      (explicitHttp ||
        opts.foreground ||
        explicitHost ||
        explicitPort ||
        explicitAllowedHost ||
        explicitAllowAnyHost)
    ) {
      console.error(
        'Error: --stdio is mutually exclusive with --http, --foreground, --host, --port, --allowed-host, and --allow-any-host',
      );
      process.exit(1);
    }

    discoverConfig(program.opts<{ db?: string }>().db);

    if (opts.stdio) {
      await init();

      cliIndexer.start();

      process.stdout.write(JSON.stringify({ ready: true }) + '\n');

      const { createInterface } = await import('node:readline');
      const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

      let closing = false;
      const cleanup = () => {
        if (closing) return;
        closing = true;
        void cliIndexer.close().finally(() => {
          closeDb();
          process.exit(0);
        });
      };
      process.on('SIGTERM', cleanup);
      process.on('SIGINT', cleanup);

      rl.on('close', cleanup);
      rl.on('end', cleanup);

      for await (const line of rl) {
        // Fire-and-forget: process each request concurrently so that a slow in-flight
        // search (e.g. embedding API call) does not block reading and starting the next
        // one.  Responses carry their own `id` field so the plugin dispatches them
        // correctly regardless of arrival order.
        void handleStdioLine(
          line,
          (query, options) =>
            search(query, {
              ...options,
              pdf: options?.pdf === true,
              documents: options?.documents === true,
            }),
          (s) => process.stdout.write(s + '\n'),
          async () => {
            const contextLength = await getIndexContextLength();
            reportChunkPolicyNotice(contextLength);
            return buildStatusPayload({ contextLength, version });
          },
        );
      }
      return;
    }

    let port: number;
    try {
      port = parseCliIntegerOption('--port', opts.port, { min: 1, max: 65535 });
    } catch {
      failCliValidation(new Error('--port must be an integer between 1 and 65535'));
    }

    try {
      const allowedHosts = normalizeCliAllowedHosts([
        ...parseAllowedHostsEnv(process.env.OBSIDIAN_MCP_ALLOWED_HOSTS),
        ...(opts.allowedHost ?? []),
      ]);
      if (opts.foreground) {
        await runHttpMcpServerCli({
          host: opts.host,
          port,
          allowedHosts,
          allowAnyHost: opts.allowAnyHost === true,
        });
        return;
      }

      const result = await ensureMcpServer({
        host: opts.host,
        port,
        allowedHosts,
        allowAnyHost: opts.allowAnyHost === true,
      });
      console.log(formatMcpInfo(result.state, result.started));
    } catch (err) {
      console.error('Error:', err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

function validateServeManagementOptions(commandName: 'status' | 'stop'): void {
  const explicitStdio = serveCommand.getOptionValueSource('stdio') === 'cli';
  const explicitHttp = serveCommand.getOptionValueSource('http') === 'cli';
  const explicitHost = serveCommand.getOptionValueSource('host') === 'cli';
  const explicitPort = serveCommand.getOptionValueSource('port') === 'cli';
  const explicitForeground = serveCommand.getOptionValueSource('foreground') === 'cli';
  const explicitAllowedHost = serveCommand.getOptionValueSource('allowedHost') === 'cli';
  const explicitAllowAnyHost = serveCommand.getOptionValueSource('allowAnyHost') === 'cli';
  if (
    explicitStdio ||
    explicitHttp ||
    explicitForeground ||
    explicitHost ||
    explicitPort ||
    explicitAllowedHost ||
    explicitAllowAnyHost
  ) {
    console.error(
      `Error: serve ${commandName} cannot be combined with --stdio, --http, --foreground, --host, --port, --allowed-host, or --allow-any-host`,
    );
    process.exit(1);
  }
}

serveCommand
  .command('status')
  .description('Show HTTP MCP server status')
  .action(async () => {
    validateServeManagementOptions('status');
    const state = await getMcpStatus();
    if (state === null) {
      console.log('Obsidian Hybrid Search MCP server is not running');
      return;
    }
    console.log(formatMcpInfo(state, false));
  });

serveCommand
  .command('stop')
  .description('Stop the HTTP MCP server')
  .action(async () => {
    validateServeManagementOptions('stop');
    if (await stopMcpServer()) {
      console.log('Obsidian Hybrid Search MCP server stopped');
      return;
    }
    console.log('Obsidian Hybrid Search MCP server is not running');
  });

program.parseAsync(process.argv).catch((err) => {
  console.error('Error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
