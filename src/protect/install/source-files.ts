// The project's own source files, read once each: what the installer and the probe build steps look through.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from './source-scope.js';

const SOURCE_FILE = /(?<!\.d)\.(?:[cm]?[jt]s)$/;
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.output', '.svelte-kit', 'vendor']);

/**
 * Visits the project's own source files, comments left out, until `visit` returns true. A file that
 * cannot be read is passed as null. Returns true where `visit` did, and null past the first 2000 files.
 */
export function someSourceFile(cwd: string, visit: (path: string, code: string | null) => boolean): boolean | null {
  let seen = 0;
  const walk = (dir: string, depth: number): boolean | null => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = depth < 8 ? walk(full, depth + 1) : false;
        if (found !== false) return found;
      } else if (entry.isFile() && SOURCE_FILE.test(entry.name)) {
        if (++seen > 2000) return null;
        let code: string | null;
        try {
          code = stripComments(readFileSync(full, 'utf8'));
        } catch {
          code = null;
        }
        if (visit(full, code)) return true;
      }
    }
    return false;
  };
  return walk(cwd, 0);
}
