import { isPdf } from '../content/pdf.js';
import {
  formatValidationError,
  parseStringArrayParam,
  StdioRequestSchema,
  StdioStatusRequestSchema,
  type SearchOptionsBoundary,
} from '../contracts/boundary-validation.js';
import { isBook } from '../contracts/documents.js';
import type { SearchOptions, SearchResult } from '../search/searcher.js';

export type SearchFunction = (query: string, options?: SearchOptions) => Promise<SearchResult[]>;
export type StatusFunction = () => Promise<Record<string, unknown>> | Record<string, unknown>;

export interface StdioResponse {
  id: string;
  results?: SearchResult[];
  status?: Record<string, unknown>;
  error?: string;
}

/**
 * Process a single newline-delimited JSON request for the stdio IPC server.
 * Exported for unit testing — called by `ohs serve --stdio` in a loop.
 *
 * Protocol:
 *   Request:  {"id":"1","query":"zettelkasten","options":{...}}
 *   Response: {"id":"1","results":[...]}
 *   Request:  {"id":"2","action":"status"}
 *   Response: {"id":"2","status":{...}}
 *   Error:    {"id":"1","error":"message"}
 */
export async function handleStdioLine(
  line: string,
  searchFn: SearchFunction,
  writeLine: (s: string) => void,
  statusFn?: StatusFunction,
): Promise<void> {
  const trimmed = line.trim();
  if (!trimmed) return;

  let id = 'unknown';
  try {
    const raw: unknown = JSON.parse(trimmed);
    if (isRecord(raw) && typeof raw.id === 'string') {
      id = raw.id;
    }

    if (isRecord(raw) && Object.hasOwn(raw, 'action')) {
      if (typeof raw.action !== 'string') {
        writeLine(JSON.stringify({ id, error: 'Invalid stdio request: action must be a string' }));
        return;
      }
      if (raw.action !== 'search' && raw.action !== 'within' && raw.action !== 'status') {
        writeLine(JSON.stringify({ id, error: `unknown action: ${raw.action}` }));
        return;
      }
      if (raw.action === 'status') {
        const parsed = StdioStatusRequestSchema.safeParse(raw);
        if (!parsed.success) {
          writeLine(
            JSON.stringify({ id, error: formatValidationError('stdio request', parsed.error) }),
          );
          return;
        }
        if (!statusFn) {
          writeLine(JSON.stringify({ id, error: 'status is not available on this server' }));
          return;
        }
        writeLine(JSON.stringify({ id, status: await statusFn() }));
        return;
      }
    }

    const parsed = StdioRequestSchema.safeParse(raw);
    if (!parsed.success) {
      writeLine(
        JSON.stringify({ id, error: formatValidationError('stdio request', parsed.error) }),
      );
      return;
    }

    const req = parsed.data;
    const options = normalizeSearchOptions(req.options);
    if (isRecord(raw) && raw.action === 'within' && !options.within)
      throw new Error('Missing document path');
    const results = await searchFn(req.query, options);
    writeLine(
      JSON.stringify({
        id,
        results: results.filter(
          (r) =>
            (req.options?.pdf || !isPdf(r.path)) && (req.options?.documents || !isBook(r.path)),
        ),
      }),
    );
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    writeLine(JSON.stringify({ id, error }));
  }
}

function normalizeSearchOptions(rawOptions: SearchOptionsBoundary | undefined): SearchOptions {
  if (rawOptions === undefined) {
    return {};
  }

  const options: SearchOptions = {};
  if (rawOptions.documents !== undefined) options.documents = rawOptions.documents;
  if (rawOptions.occurrences !== undefined) options.occurrences = rawOptions.occurrences;
  if (rawOptions.window !== undefined) options.window = rawOptions.window;
  if (rawOptions.offset !== undefined) options.offset = rawOptions.offset;
  if (rawOptions.ext !== undefined) options.ext = rawOptions.ext;
  if (rawOptions.within !== undefined) options.within = rawOptions.within;
  if (rawOptions.pdf !== undefined) options.pdf = rawOptions.pdf;
  if (rawOptions.mode !== undefined) options.mode = rawOptions.mode;
  if (rawOptions.limit !== undefined) options.limit = rawOptions.limit;
  if (rawOptions.threshold !== undefined) options.threshold = rawOptions.threshold;
  if (rawOptions.related !== undefined) options.related = rawOptions.related;
  if (rawOptions.depth !== undefined) options.depth = rawOptions.depth;
  if (rawOptions.direction !== undefined) options.direction = rawOptions.direction;
  if (rawOptions.linkType !== undefined) options.linkType = rawOptions.linkType;
  if (rawOptions.snippetLength !== undefined) options.snippetLength = rawOptions.snippetLength;
  if (rawOptions.notePath !== undefined) options.notePath = rawOptions.notePath;
  if (rawOptions.rerank !== undefined) options.rerank = rawOptions.rerank;
  if (rawOptions.queries !== undefined) options.queries = rawOptions.queries;
  if (rawOptions.anchors !== undefined) options.anchors = rawOptions.anchors;

  const scope = parseStringArrayParam('scope', rawOptions.scope);
  if (scope !== undefined) options.scope = scope;
  const tag = parseStringArrayParam('tag', rawOptions.tag);
  if (tag !== undefined) options.tag = tag;
  const frontmatter = parseStringArrayParam('frontmatter', rawOptions.frontmatter);
  if (frontmatter !== undefined) options.frontmatter = frontmatter;

  return options;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
