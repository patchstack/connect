import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { scratchDir } from './helpers.js';

// Whether the Next.js wrapper gives the browser build the originals of instrumented dependencies. In a
// production build inside a workspace, and in `next dev`, it does whatever the journal says, so the
// journal is never read there: here reading it fails the test.
vi.mock('../../src/probes/disk.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/probes/disk.js')>();
  return { ...actual, instrumentedOnDisk: vi.fn(() => { throw new Error('the journal was read'); }) };
});

const { instrumentedOnDisk } = await import('../../src/probes/disk.js');
const { withPatchstackProbes } = await import('../../src/probes/webpack.js');

type Rule = { condition: unknown; loaders: Array<{ options: unknown }> };
const BROWSER = JSON.stringify({ all: ['foreign', 'browser'] });

function write(files: Record<string, string>, dir: string): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

const browserRule = (config: any): Rule | undefined =>
  ((config.turbopack?.rules?.['*.js'] ?? []) as Rule[]).find((rule) => JSON.stringify(rule.condition) === BROWSER);

const clientRules = (config: any, context: string): unknown[] => {
  const added: unknown[] = [];
  const out = config.webpack({ plugins: [] }, { isServer: false });
  for (const plugin of out.plugins) plugin.apply({ options: { module: { rules: added }, target: 'web', context }, webpack: {}, hooks: { thisCompilation: { tap() {} } } });
  return added;
};

const saved = { cwd: process.cwd(), env: { ...process.env } };
afterEach(() => {
  process.chdir(saved.cwd);
  for (const key of ['NODE_ENV', 'NEXT_PHASE', 'PATCHSTACK_PROBES']) {
    if (saved.env[key] === undefined) delete process.env[key];
    else process.env[key] = saved.env[key];
  }
  vi.mocked(instrumentedOnDisk).mockClear();
});

describe('the browser originals decision', () => {
  for (const layout of [
    { name: 'a member of a workspace', files: { 'package.json': JSON.stringify({ private: true, workspaces: ['apps/*'] }), 'apps/web/package.json': '{"name":"web"}' }, app: 'apps/web' },
    { name: 'a pnpm workspace member', files: { 'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n", 'package.json': '{"private":true}', 'apps/web/package.json': '{"name":"web"}' }, app: 'apps/web' },
    { name: 'the root of a workspace', files: { 'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }) }, app: '.' },
  ]) {
    for (const off of [false, true]) {
      it(`installs the loader in a production build of ${layout.name} without reading the journal${off ? ', probes off' : ''}`, () => {
        const { dir, remove } = scratchDir('decision');
        try {
          write(layout.files, dir);
          const app = join(dir, layout.app);
          process.chdir(app);
          process.env.NODE_ENV = 'production';
          if (off) process.env.PATCHSTACK_PROBES = 'off';
          // A function of the phase, and an object config loaded by `next build`.
          const fromPhase = withPatchstackProbes(() => ({}), { turbopack: true })('phase-production-build');
          process.env.NEXT_PHASE = 'phase-production-build';
          const fromObject = withPatchstackProbes({}, { turbopack: true });
          for (const config of [fromPhase, fromObject]) {
            expect(browserRule(config)?.loaders[0]!.options).toEqual({ target: 'browser', originals: true });
            expect(JSON.stringify(clientRules(config, app))).toContain('"originals":true');
          }
          expect(instrumentedOnDisk).not.toHaveBeenCalled();
        } finally {
          remove();
        }
      });
    }
  }

  it('installs it in `next dev` without reading the journal', () => {
    const { dir, remove } = scratchDir('decision-dev');
    try {
      write({ 'package.json': '{"name":"web"}' }, dir);
      process.chdir(dir);
      process.env.NODE_ENV = 'development';
      const config = withPatchstackProbes(() => ({}), { turbopack: true })('phase-development-server');
      expect(browserRule(config)).toBeDefined();
      expect(instrumentedOnDisk).not.toHaveBeenCalled();
    } finally {
      remove();
    }
  });

  it('outside a workspace a production build still asks the journal, as nothing else changes its node_modules', () => {
    const { dir, remove } = scratchDir('decision-single');
    try {
      write({ 'package.json': '{"name":"web"}' }, dir);
      process.chdir(dir);
      process.env.NODE_ENV = 'production';
      vi.mocked(instrumentedOnDisk).mockReturnValueOnce(false);
      expect(browserRule(withPatchstackProbes(() => ({}), { turbopack: true })('phase-production-build'))).toBeUndefined();
      expect(instrumentedOnDisk).toHaveBeenCalledTimes(1);
      vi.mocked(instrumentedOnDisk).mockReturnValueOnce(true);
      expect(browserRule(withPatchstackProbes(() => ({}), { turbopack: true })('phase-production-build'))).toBeDefined();
    } finally {
      remove();
    }
  });
});
