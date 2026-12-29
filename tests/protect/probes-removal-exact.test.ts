import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unwireProbes, wireProbes } from '../../src/protect/install/probes.js';

// `--remove-probes` gives back the config as it was: CRLF line endings stay CRLF, and a comment at the end
// of the last import stays on that import's line.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function app(files: Record<string, string>, dependencies: Record<string, string>, scripts: Record<string, string> = { build: 'vite build' }): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-removal-exact-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: { '@patchstack/connect': '*', ...dependencies }, scripts }, null, 2));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

const VITE = "import { defineConfig } from 'vite';\nimport { reactRouter } from '@react-router/dev/vite'; // the framework\n\nexport default defineConfig({\n  plugins: [reactRouter()],\n});\n";

describe('removing what protect added', () => {
  it.each([
    ['a Vite config with a comment after its last import', VITE],
    ['a Vite config with CRLF line endings', VITE.replace(/\n/g, '\r\n')],
  ])('gives back %s as it was', (_name, source) => {
    const dir = app({ 'vite.config.ts': source }, { 'react-router': '7', vite: '6' });
    wireProbes(dir, 'react-router');
    const wired = readFileSync(join(dir, 'vite.config.ts'), 'utf8');
    expect(wired).toContain('patchstackProbes()');
    // The comment stays with the import it explains.
    expect(wired).toContain("from '@react-router/dev/vite'; // the framework");
    if (source.includes('\r\n')) expect(wired.replace(/\r\n/g, '')).not.toContain('\n');
    unwireProbes(dir);
    expect(readFileSync(join(dir, 'vite.config.ts'), 'utf8')).toBe(source);
  });

  it('keeps the CRLF line endings of a wrangler.toml', () => {
    const source = 'name = "app"\r\nmain = "src/index.ts"\r\n\r\n[build]\r\ncommand = "npm run codegen"\r\n';
    const dir = app({ 'wrangler.toml': source }, { hono: '4' }, { deploy: 'wrangler deploy' });
    wireProbes(dir, 'generic');
    const wired = readFileSync(join(dir, 'wrangler.toml'), 'utf8');
    expect(wired).toContain('probes instrument');
    expect(wired.replace(/\r\n/g, '')).not.toContain('\n');
    unwireProbes(dir);
    expect(readFileSync(join(dir, 'wrangler.toml'), 'utf8')).toBe(source);
  });
});
