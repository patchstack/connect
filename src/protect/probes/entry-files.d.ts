export interface EntryFile {
  file: string;
  size: number;
  text: string;
  /** The start entry itself, not a file it loads. */
  entry: boolean;
}
export function entryFiles(fs: typeof import('node:fs'), path: typeof import('node:path'), entry: string, nodeEnv?: string): Generator<EntryFile>;
export const MAX_FILES: number;
export const BUNDLER_RUNTIME: RegExp;
export const LONG_LINE: RegExp;
export function dependencyImports(path: typeof import('node:path'), isBuiltin: (specifier: string) => boolean, root: string, manifest: Record<string, unknown> | null): { add(part: EntryFile): void; external(): boolean; written(): boolean; unseen(): boolean };
export const FRAMEWORK_PACKAGES: string[];
export function notedPackages(text: string): string[];
export function narrowedBuild(fs: typeof import('node:fs'), path: typeof import('node:path'), file: string): boolean;
export function narrowStep(manifest: Record<string, unknown> | null): boolean;
