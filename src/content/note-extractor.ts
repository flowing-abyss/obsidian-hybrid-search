import matter from 'gray-matter';

export function extractMarkdownNote(raw: string, fallbackTitle: string) {
  const { frontmatter, content, frontmatterRaw } = parseFrontmatter(raw);
  const title = frontmatter.title == null ? fallbackTitle : String(frontmatter.title);
  const tags = extractNoteTags(content, frontmatter);
  const aliases = parseAliasField(frontmatter.aliases as unknown);

  return { frontmatter, content, frontmatterRaw, title, tags, aliases };
}

type ParsedFrontmatter = {
  frontmatter: Record<string, unknown>;
  content: string;
  frontmatterRaw: string;
};

const FRONTMATTER_BLOCK = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * Split and parse frontmatter. Strict YAML is tried first (gray-matter); when it
 * throws, for example on an unquoted value containing ": ", the note is still
 * indexed: the body is kept and the frontmatter is read leniently line by line.
 */
function parseFrontmatter(raw: string): ParsedFrontmatter {
  try {
    // Its content cache drops the non-enumerable `matter` property on repeated reads.
    const parsed = matter(raw, {});
    return {
      frontmatter: parsed.data as Record<string, unknown>,
      content: parsed.content,
      frontmatterRaw: parsed.matter ?? '',
    };
  } catch {
    const block = FRONTMATTER_BLOCK.exec(raw);
    if (!block) return { frontmatter: {}, content: raw, frontmatterRaw: '' };
    const body = block[1] ?? '';
    return {
      frontmatter: parseLenientFrontmatter(body),
      content: raw.slice(block[0].length),
      frontmatterRaw: '\n' + body,
    };
  }
}

/** Best-effort reader for top-level `key: value` pairs and `- item` lists. */
export function parseLenientFrontmatter(body: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  let listKey: string | null = null;
  for (const line of body.split(/\r?\n/)) {
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && listKey) {
      const list = result[listKey];
      if (Array.isArray(list)) list.push(unquote(item[1]!));
      continue;
    }
    const pair = /^([^\s:#][^:]*?):(?:\s+(.*)|\s*)$/.exec(line);
    if (!pair) {
      listKey = null;
      continue;
    }
    const key = pair[1]!.trim();
    const value = (pair[2] ?? '').trim();
    if (value === '') {
      result[key] = [];
      listKey = key;
    } else {
      result[key] = parseInlineList(value) ?? unquote(value);
      listKey = null;
    }
  }
  for (const [key, value] of Object.entries(result)) {
    if (Array.isArray(value) && value.length === 0) result[key] = null;
  }
  return result;
}

function parseInlineList(value: string): string[] | null {
  if (!value.startsWith('[') || !value.endsWith(']')) return null;
  return value
    .slice(1, -1)
    .split(',')
    .map((part) => unquote(part.trim()))
    .filter((part) => part.length > 0);
}

function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' || first === "'") && first === last) {
      const inner = value.slice(1, -1);
      return first === "'" ? inner.replace(/''/g, "'") : inner.replace(/\\"/g, '"');
    }
  }
  return value;
}

export function extractNoteTags(content: string, frontmatter: Record<string, unknown>): string[] {
  const frontmatterTags: string[] = Array.isArray(frontmatter.tags)
    ? frontmatter.tags.map(String)
    : typeof frontmatter.tags === 'string'
      ? frontmatter.tags.split(',').map((t: string) => t.trim())
      : [];
  const inlineTags = parseInlineTags(content);
  return [...new Set([...frontmatterTags, ...inlineTags])];
}

/**
 * Parse the `aliases` field from gray-matter frontmatter.
 * Handles three formats emitted by Obsidian:
 *   1. YAML list  → gray-matter produces a JS array
 *   2. JSON-stringified array → gray-matter produces a string like '["a","b"]'
 *   3. Plain string → single alias
 */
export function parseAliasField(raw: unknown): string[] {
  const nonempty = (s: string) => s.trim().length > 0;
  if (Array.isArray(raw)) return raw.map(String).filter(nonempty);
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const trimmed = raw.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed.map(String).filter(nonempty);
  } catch {
    // not valid JSON — treat as a single alias
  }
  return [trimmed];
}

/**
 * Extract inline tags from note body: #tag, #tag/subtag
 * Matches # preceded by start-of-string or whitespace, followed by
 * a Unicode letter/underscore, then letters, marks, digits, underscores, hyphens, or slashes.
 */
export function parseInlineTags(content: string): string[] {
  const seen = new Set<string>();
  // Strip code blocks to avoid matching # inside them
  const stripped = content.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '');
  for (const match of stripped.matchAll(/(?:^|[\s,;(])#([\p{L}_][\p{L}\p{M}\p{Nd}_\-/]*)/gmu)) {
    seen.add(match[1]!);
  }
  return [...seen];
}

export function parseWikilinks(content: string): string[] {
  const seen = new Set<string>();
  let index = 0;
  while (index < content.length) {
    const start = content.indexOf('[[', index);
    if (start === -1) break;
    const end = content.indexOf(']]', start + 2);
    if (end === -1) break;

    const inner = content.slice(start + 2, end);
    const pipeIndex = inner.indexOf('|');
    const headingIndex = inner.indexOf('#');
    const targetEnd = minPositiveIndex(pipeIndex, headingIndex, inner.length);
    // Inside Markdown tables Obsidian escapes the alias pipe as `\|`; drop that
    // escape so `[[Note\|Alias]]` resolves to `Note`, not `Note\`.
    const target = inner.slice(0, targetEnd).replace(/\\+$/, '').trim();
    if (target) seen.add(target);
    index = end + 2;
  }
  return [...seen];
}

function minPositiveIndex(first: number, second: number, fallback: number): number {
  const indexes = [first, second].filter((candidate) => candidate >= 0);
  return indexes.length > 0 ? Math.min(...indexes) : fallback;
}
