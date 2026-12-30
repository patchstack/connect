export interface EntryFile {
  file: string;
  size: number;
  text: string;
  /** The start entry itself, not a file it loads. */
  entry: boolean;
}
export function entryFiles(fs: typeof import('node:fs'), path: typeof import('node:path'), entry: string): Generator<EntryFile>;
