import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runVerify } from '../../src/protect/install/index.js';
import { supabaseFunctionDirs } from '../../src/protect/install/supabase.js';

// Supabase edge functions run on the Supabase Edge Runtime from their own imports: nothing `protect` adds
// to the build reaches them, and `protect` and `protect --check` say so for each function folder.

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const bin = join(root, 'dist', 'cli.js');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-supabase-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const CLIENT_WITH_FUNCTIONS = {
  'package.json': JSON.stringify({ name: 'shop', private: true, type: 'module', scripts: { dev: 'vite', build: 'vite build' }, dependencies: { react: '^18.3.0', '@supabase/supabase-js': '^2.45.0' }, devDependencies: { vite: '^5.4.0' } }),
  'vite.config.ts': "import { defineConfig } from 'vite';\nexport default defineConfig({});\n",
  'index.html': '<script type="module" src="/src/main.tsx"></script>\n',
  'src/main.tsx': 'document.title = "shop";\n',
  'supabase/functions/hello/index.ts': 'Deno.serve(() => new Response("hello"));\n',
  'supabase/functions/checkout/index.ts': 'Deno.serve(async (req) => new Response(await req.text()));\n',
  'supabase/functions/_shared/cors.ts': 'export const cors = {};\n',
};

function cli(dir: string, args: string[]) {
  return spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, PATCHSTACK_TELEMETRY: 'off' } });
}

describe('Supabase edge functions', () => {
  it('lists each function folder, leaving out _shared', () => {
    expect(supabaseFunctionDirs(project(CLIENT_WITH_FUNCTIONS))).toEqual(['supabase/functions/checkout', 'supabase/functions/hello']);
  });

  it('get a line each in the --check report', () => {
    const dir = project(CLIENT_WITH_FUNCTIONS);
    const labels = runVerify(dir).checks.filter((check) => check.group === 'probes').map((check) => check.label);
    expect(labels).toEqual([
      'supabase/functions/checkout: not covered by dormant probes or the request guard (Supabase Edge Runtime)',
      'supabase/functions/hello: not covered by dormant probes or the request guard (Supabase Edge Runtime)',
    ]);
  });

  it.skipIf(!existsSync(bin))('are named by protect and by protect --check', () => {
    const dir = project(CLIENT_WITH_FUNCTIONS);
    const protect = cli(dir, ['protect']);
    expect(protect.stdout).toContain('Supabase functions in supabase/functions/* are not covered by dormant probes or the request guard: supabase/functions/checkout, supabase/functions/hello');
    expect(protect.stdout).toContain('to do by hand: Connect has no request guard or dormant probes for the Supabase Edge Runtime');
    const check = cli(dir, ['protect', '--check']);
    expect(check.stdout).toContain('  ! supabase/functions/hello: not covered by dormant probes or the request guard (Supabase Edge Runtime) — Connect has no request guard');
    expect(check.status).toBe(0);
  });

  it('leave a project without them as it was', () => {
    const { 'supabase/functions/hello/index.ts': _h, 'supabase/functions/checkout/index.ts': _c, 'supabase/functions/_shared/cors.ts': _s, ...rest } = CLIENT_WITH_FUNCTIONS;
    const dir = project(rest);
    expect(runVerify(dir).checks.some((check) => check.label.includes('supabase'))).toBe(false);
  });
});

describe('a builder platform\'s Deno functions folder', () => {
  const DENO_FUNCTIONS_CLIENT = {
    ...Object.fromEntries(Object.entries(CLIENT_WITH_FUNCTIONS).filter(([name]) => !name.startsWith('supabase/'))),
    'base44/functions/greet/entry.ts': 'Deno.serve(async (req) => new Response(await req.text()));\n',
  };

  it.skipIf(!existsSync(bin))('are named by protect and --check, and no guard files are written for them', () => {
    const dir = project(DENO_FUNCTIONS_CLIENT);
    const protect = cli(dir, ['protect']);
    expect(protect.stdout).toContain('Platform function folders are not covered by dormant probes or the request guard: base44/functions/greet');
    expect(existsSync(join(dir, 'src/patchstack'))).toBe(false);
    const check = cli(dir, ['protect', '--check']);
    expect(check.stdout).toContain('  ! base44/functions/greet: not covered by dormant probes or the request guard (platform function folder, deployed on Deno)');
    expect(check.status).toBe(0);
  });
});
