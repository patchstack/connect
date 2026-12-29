import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deployPaths } from '../../src/protect/install/deploy-paths.js';
import { wireInstrumentScript, wranglerWorker } from '../../src/protect/install/probes.js';

// Where the probe step cannot be placed so that a browser build beside it reads the original files, it is
// left to the app; a hosting config that cannot be shown to run the step is named.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function app(scripts: Record<string, string>, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-placement-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', scripts, dependencies: { express: '5' } }, null, 2));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const WIRED = 'patchstack-connect probes restore --best-effort && tsc && patchstack-connect probes instrument --best-effort';

describe('placing the probe step beside a browser build', () => {
  it('is no Worker build where the build reaches a client bundler through the package scripts it runs', () => {
    const files = { 'wrangler.toml': 'name = "w"\nmain = "src/index.ts"\n[build]\ncommand = "npm run build"\n' };
    expect(wranglerWorker(app({ build: 'npm run build:client', 'build:client': 'vite build --outDir public' }, files), 'generic')).toBe(false);
    // Through wrangler's own build command too.
    expect(wranglerWorker(app({ 'build:client': 'vite build --outDir public' }, { 'wrangler.toml': 'name = "w"\n[build]\ncommand = "npm run build:client"\n' }), 'generic')).toBe(false);
    // A Worker with no client build still is one.
    expect(wranglerWorker(app({ build: 'tsc' }, files), 'generic')).toBe(true);
  });

  it('leaves a build script alone where the server bundle shares a step with other commands', () => {
    const build = 'esbuild server.js --bundle --platform=node --outfile=dist/s.cjs; esbuild client/main.js --bundle --outdir=public';
    const dir = app({ build });
    const wiring = wireInstrumentScript(dir, null);
    expect(wiring.changed).toEqual([]);
    expect(wiring.manual?.[0]).toMatch(/runs other commands too/);
    expect((JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { scripts: { build: string } }).scripts.build).toBe(build);
  });
});

describe('hosting configs that cannot be shown to run the step', () => {
  it.each([
    ['render.yaml', 'services:\n  - type: web\n    buildCommand: npm ci\n', 'only installs'],
    ['railway.json', '{"build":{"buildCommand":"npm ci --omit=dev"}}', 'only installs'],
    ['netlify.toml', '[build]\ncommand = "npm run build"\n[context.production]\ncommand = "tsc"\n', 'runs the build tool directly'],
    ['render.yaml', 'services:\n  - type: web\n    buildCommand: |\n      npm ci\n      npm run build\n', 'spans several lines'],
    ['netlify.toml', '[build]\ncommand = """\nnpm ci\nnpm run build\n"""\n', 'spans several lines'],
  ])('%s: %s', (file, text, problem) => {
    expect(deployPaths(app({ build: WIRED }, { [file]: text }), 'build').some((one) => one.problem?.includes(problem))).toBe(true);
  });

  it('reads the scripts Vercel and Heroku run in place of the build script', () => {
    const skips = deployPaths(app({ build: WIRED, 'vercel-build': 'tsc', 'heroku-postbuild': 'npm run build' }), 'build');
    expect(skips).toEqual([
      { file: 'package.json', command: 'vercel-build: tsc', problem: expect.stringContaining('never runs the `build` script') },
      { file: 'package.json', command: 'heroku-postbuild: npm run build', problem: null },
    ]);
  });

  it('still passes a hosting command that runs the build script', () => {
    for (const [file, text] of [
      ['render.yaml', 'services:\n  - type: web\n    buildCommand: npm ci && npm run build\n'],
      ['netlify.toml', '[build]\ncommand = "npm run build"\n[context.production]\ncommand = "npm run build"\n'],
    ] as const) {
      expect(deployPaths(app({ build: WIRED }, { [file]: text }), 'build').every((one) => one.problem === null)).toBe(true);
    }
  });
});
