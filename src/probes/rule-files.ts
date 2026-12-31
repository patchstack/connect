// The packages the probe rules an app's guard holds target (`probe.package`): from its bundled rules (the
// `rules.json` in a `patchstack` folder, `patchstack.rules.json`) and the rules it cached from Patchstack
// (`.patchstack/patchstack-rules.json`). `probes instrument` adds them to what it instruments, so a rule
// shipped or fetched for a package outside the include list still finds probes where nothing else can add
// them at runtime (a Worker, a bundle). Read when it runs, so rules added since `protect` are covered.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SKIP = new Set(['node_modules', '.git', '.next', '.nuxt', '.output', '.svelte-kit', '.vercel', '.netlify', '.turbo', 'coverage', 'dist', 'build']);
/** Where `protect` puts a guard's rules file. */
export const RULES_FILES = [
  'patchstack.rules.json', 'src/patchstack.rules.json',
  'patchstack/rules.json', 'src/patchstack/rules.json', 'server/patchstack/rules.json', 'server/middleware/patchstack.rules.json', 'src/integrations/patchstack/rules.json',
];
/** With the guard's cache: read before the walk, so a large tree cannot hide them. */
const KNOWN = ['.patchstack/patchstack-rules.json', ...RULES_FILES];
const MAX_DEPTH = 5;
const MAX_ENTRIES = 20_000;
const MAX_BYTES = 16 * 1024 * 1024;
const PACKAGE_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

function rulesFile(dir: string, name: string): boolean {
  return name === 'patchstack.rules.json' || (name === 'rules.json' && /(?:^|[\\/])patchstack$/.test(dir)) || (name === 'patchstack-rules.json' && /(?:^|[\\/])\.patchstack$/.test(dir));
}

/** Every `probe.package` in a parsed rules file or cache envelope, wherever the rules sit in it. */
function packagesIn(value: unknown, out: Set<string>): void {
  const stack: unknown[] = [value];
  let seen = 0;
  while (stack.length > 0 && seen++ < 200_000) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      stack.push(...node);
    } else if (node !== null && typeof node === 'object') {
      const probe = (node as { probe?: unknown }).probe;
      const name = probe !== null && typeof probe === 'object' ? (probe as { package?: unknown }).package : undefined;
      if (typeof name === 'string' && PACKAGE_NAME.test(name)) out.add(name);
      stack.push(...Object.values(node));
    }
  }
}

/** The package names the probe rules under these application folders target, sorted. */
export function ruleProbePackages(dirs: readonly string[], maxEntries = MAX_ENTRIES): string[] {
  const out = new Set<string>();
  const read = (full: string): void => {
    try {
      if (statSync(full).size <= MAX_BYTES) packagesIn(JSON.parse(readFileSync(full, 'utf8')) as unknown, out);
    } catch {
      // Missing, or not readable as JSON: nothing from it.
    }
  };
  for (const dir of new Set(dirs)) for (const rel of KNOWN) read(join(dir, rel));
  let entries = 0;
  const visit = (dir: string, depth: number): void => {
    let listing;
    try {
      listing = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of listing) {
      if (++entries > maxEntries) return;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH && !SKIP.has(entry.name)) visit(full, depth + 1);
      } else if (entry.isFile() && rulesFile(dir, entry.name)) {
        read(full);
      }
    }
  };
  for (const dir of new Set(dirs)) visit(dir, 0);
  return [...out].sort();
}
