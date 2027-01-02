export const extensions = [
  'md',
  'pdf',
  'epub',
  'fb2',
  'html',
  'htm',
  'txt',
  'mobi',
  'prc',
  'azw3',
  'docx',
  'doc',
] as const;
export type DocumentExtension = (typeof extensions)[number];
export function extension(file: string): DocumentExtension | undefined {
  const suffix = file.slice(file.lastIndexOf('.') + 1).toLowerCase();
  return file.includes('.') ? extensions.find((value) => value === suffix) : undefined;
}
export function isBook(file: string): boolean {
  const suffix = extension(file);
  return !!suffix && suffix !== 'md' && suffix !== 'pdf';
}
export function isSectioned(file: string) {
  return extension(file) === 'pdf' || isBook(file);
}
export interface PassageTarget {
  section: number;
  source: string;
  heading: string;
  start: number;
  end: number;
  exact: string;
  prefix: string;
  suffix: string;
  kind: 'literal' | 'semantic' | 'annotation';
  version: string;
  annotation?: string;
}
export interface DocumentWindow {
  section: number;
  start: number;
  length: number;
  version: string;
}
