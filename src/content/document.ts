import { chunkNote } from './chunker.js';
import { mapContentRange, type ContentProjection, type SourcePart } from './content-ignore.js';
import { extractMarkdownReferences } from './markdown-references.js';
import { extractMarkdownNote, extractNoteTags, parseWikilinks } from './note-extractor.js';

/** Offsets address the searchable projection. Only the extractor assigns source coordinates. */
interface DocumentSegment {
  start: number;
  end: number;
  headings?: string[];
  page?: number;
  region?: readonly [number, number, number, number];
}

export interface PdfMark {
  start: number;
  end: number;
  id?: string;
}
export interface PdfSpan {
  marks?: PdfMark[];
  start: number;
  end: number;
  ocr: boolean;
  unreadable?: boolean;
  parts?: SourcePart[];
}

export interface ExtractedDocument {
  pdf?: PdfSpan[];
  title: string;
  text: string;
  segments: DocumentSegment[];
  tags?: string[];
  aliases?: string[];
  frontmatter?: Record<string, unknown>;
  frontmatterRaw?: string;
  targets?: DocumentTargets;
  bodyStart?: number;
  projection?: ContentProjection;
}

export interface DocumentSource {
  path: string;
  version: string;
  mtime: number;
  extract(signal: AbortSignal): ExtractedDocument | Promise<ExtractedDocument>;
}

export async function markdownDocument(
  raw: string,
  fallbackTitle: string,
  budget: number,
  project?: (body: string) => Promise<ContentProjection>,
): Promise<ExtractedDocument> {
  let parsed;
  try {
    parsed = extractMarkdownNote(raw, fallbackTitle);
  } catch {
    // YAML errors may quote body lines before the content filter has run.
    throw new Error('Invalid Markdown frontmatter. Check the YAML syntax and closing delimiter.');
  }
  const { content, frontmatter, frontmatterRaw, title, aliases } = parsed;
  const projection = project ? await project(content) : { text: content, segments: null };
  const { text } = projection;
  return {
    title,
    text,
    aliases,
    frontmatter,
    frontmatterRaw,
    targets: markdownTargets(text, frontmatterRaw),
    bodyStart: raw.length - content.length,
    projection,
    tags: projection.segments ? extractNoteTags(text, frontmatter) : parsed.tags,
    segments: chunkNote(text, budget).map((c) => ({
      start: c.charStart,
      end: c.charEnd,
      headings: c.headingChain,
    })),
  };
}

export function projectionParts(projection?: ContentProjection): SourcePart[] | undefined {
  return projection?.segments?.map((s) => s.separator ?? [s.sourceStart, s.sourceEnd]);
}

/** A retry can split a segment but never crosses a page boundary. */
export function sourceLocation(doc: ExtractedDocument, start: number, end: number) {
  if (doc.projection) return mapContentRange(doc.projection, start, end);
  const segment = doc.segments.find((s) => s.start <= start && s.end >= end);
  if (!segment) throw new Error('Fragment is outside the extracted document');
  return { page: segment.page, region: segment.region };
}

export function markdownTargets(content: string, frontmatterRaw = '') {
  const refs = extractMarkdownReferences(content);
  return {
    wiki: parseWikilinks(frontmatterRaw + '\n' + content),
    local: refs.localDestinations.map((d) => d.destination),
    urls: refs.urls,
  };
}
export type DocumentTargets = ReturnType<typeof markdownTargets>;
