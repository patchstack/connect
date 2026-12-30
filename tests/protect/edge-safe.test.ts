import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The protect runtime is the module an EDGE guard imports (Next edge middleware, Cloudflare Workers,
// Deno, Bun, Supabase Functions). A STATIC top-level import of a Node builtin breaks those runtimes at
// build/load time — a bare `fs` specifier (what the bundler emits from `node:fs`) doesn't resolve at
// all — taking the whole guard down. Node-only capabilities (disk rule cache, .patchstackrc.json,
// node:http egress patching, DNS screening) must therefore be loaded with a DYNAMIC `await import(…)`
// so they're absent-but-harmless off Node. This test pins that invariant.

const PROTECT_DIR = fileURLToPath(new URL('../../src/protect/', import.meta.url));

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'templates' || e.name === 'install') continue; // scaffolded/CLI-side, not the runtime graph
    const full = join(dir, e.name);
    if (e.isDirectory()) sourceFiles(full, out);
    else if (/\.(js|ts)$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

// `import … from 'node:x'` / `'fs'` / `require('node:x')` at module scope. Dynamic `await import(…)` is fine.
const STATIC_NODE_IMPORT =
  /^\s*(?:import\s[^;]*?\sfrom\s*|import\s*)['"](?:node:[a-z_/]+|fs|path|os|crypto|dns|net|http|https|child_process|worker_threads)['"]/m;

// Modules outside src/protect/ that the runtime graph nevertheless imports, and which therefore
// have to obey the same rule. pulse-client.js imports pulse-token for the rules credential.
const IMPORTED_FROM_OUTSIDE = [fileURLToPath(new URL('../../src/pulse-token.ts', import.meta.url))];

describe('protect runtime stays edge-safe', () => {
  const files = [...sourceFiles(PROTECT_DIR), ...IMPORTED_FROM_OUTSIDE.filter((f) => existsSync(f))];

  it('has source files to check', () => {
    expect(files.length).toBeGreaterThan(5);
  });

  it('never statically imports a Node builtin in the runtime graph', () => {
    const offenders = files.filter((f) => STATIC_NODE_IMPORT.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => f.replace(PROTECT_DIR, ''))).toEqual([]);
  });

  it('reads process.versions only through globalThis', () => {
    // Next.js fails a build that has a bare `process.versions` in a module its Edge bundle includes;
    // `globalThis.process?.versions` is not flagged and is undefined there.
    const BARE = /(?<![.\w$])process\.versions\b/;
    const offenders = files.filter((f) => BARE.test(readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')));
    expect(offenders.map((f) => f.replace(PROTECT_DIR, ''))).toEqual([]);
  });

  // Next's edge build fails on a direct reference to a Node-only global such as `process.nextTick`; the
  // runtime reads those through `globalThis.process`.
  it('never names a Node-only process API directly in the runtime graph', () => {
    const offenders = files.filter((file) => /(?<![\w.$])process\.(?:nextTick|hrtime|binding|dlopen|cpuUsage|memoryUsage)\b/.test(readFileSync(file, 'utf8').replace(/\/\/[^\n]*/g, '')));
    expect(offenders).toEqual([]);
  });

  it('the built protect bundle has no static Node-builtin import (when dist is fresh)', () => {
    const dist = fileURLToPath(new URL('../../dist/protect.js', import.meta.url));
    // `dist/` is gitignored, so a fresh local checkout has nothing to assert against. CI builds before it
    // tests, which is what makes this run there rather than returning green having checked nothing.
    if (!existsSync(dist)) return;
    // Only assert against a build that reflects the current sources: a STALE dist (left by a build on
    // another branch) would otherwise fail this spuriously. The source-graph assertion above is the
    // real invariant and always runs.
    const distMtime = statSync(dist).mtimeMs;
    const newestSrc = Math.max(...files.map((f) => statSync(f).mtimeMs));
    if (distMtime < newestSrc) return;
    // The guard, the probe runtime it imports when it is used, and the chunks either imports statically.
    const dir = join(dist, '..');
    const graph = new Set(['protect.js', 'protect-probes.js']);
    for (const file of graph) {
      for (const m of readFileSync(join(dir, file), 'utf8').matchAll(/^(?:import|export)\s[^;]*?from\s*"\.\/([^"]+)"/gm)) graph.add(m[1]!);
    }
    for (const file of [...graph].map((f) => join(dir, f))) {
      const built = readFileSync(file, 'utf8');
      // The bundler rewrites `node:fs` → `fs`; either form at top level would break an edge build.
      const bad = built.match(/^import\s[^;]*?\sfrom\s*["'](?:node:)?(?:fs|path|child_process|dns|net|os)["']/gm);
      expect(bad ?? []).toEqual([]);
    }
  });
});
