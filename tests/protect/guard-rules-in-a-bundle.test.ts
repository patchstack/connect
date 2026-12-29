import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import webpack from 'webpack';

// A serverless function build (esbuild into one CommonJS file, as a function bundler does) leaves no rules
// file beside the output and no `import.meta.url`: the ESM guards' fallback rules are inlined in the bundle.

const TEMPLATES = new URL('../../src/protect/templates/', import.meta.url);
const RULES = readFileSync(new URL('rules.json', TEMPLATES), 'utf8');
/** Loads the bundled guard and makes it build its protection, which is when it hands over its rules. */
const RUNNER = [
  'const api = require("./guard.cjs");',
  '(async () => {',
  '  if (typeof api.getProtection === "function") await api.getProtection();',
  '  else if (typeof api.patchstackFastify === "function") { const hooks = []; await api.patchstackFastify({ addHook: (_e, h) => hooks.push(h) }); for (const h of hooks) { try { await h({ method: "GET", url: "/", headers: {} }, { code() {}, header() {}, send() {} }); } catch {} } }',
  '  else { try { await api.patchstackMiddleware({ method: "GET", url: "/", headers: {} }, { setHeader() {} }, () => {}); } catch {} await new Promise((r) => setTimeout(r, 20)); }',
  '})();',
  '',
].join('\n');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('an ESM guard bundled into a CommonJS function', () => {
  for (const name of ['express-guard.js', 'generic-guard.js', 'fastify-plugin.js']) {
    it(`${name}: carries its fallback rules in the bundle`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'ps-bundled-rules-'));
      dirs.push(dir);
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
      writeFileSync(join(dir, 'src', 'stub.js'), [
        'export const createProtection = async (options) => { console.log("rules:" + JSON.stringify(options.rules?.firewall?.length ?? null)); return {}; };',
        'export const sentinelAnswer = async () => null;',
        "export const VERIFY_HEADER = 'x-patchstack-verify';",
        'export const startGuardProbeRules = () => false;',
        '',
      ].join('\n'));
      writeFileSync(join(dir, 'src', 'guard.js'), readFileSync(new URL(name, TEMPLATES), 'utf8').replace('"@patchstack/connect/protect"', '"./stub.js"'));
      writeFileSync(join(dir, 'src', 'rules.json'), RULES);
      mkdirSync(join(dir, 'out'));
      await build({ entryPoints: [join(dir, 'src', 'guard.js')], bundle: true, platform: 'node', format: 'cjs', outfile: join(dir, 'out', 'guard.cjs'), logLevel: 'silent' });
      writeFileSync(join(dir, 'out', 'run.cjs'), RUNNER);
      // The bundle runs where the source is gone, as it does in the function.
      rmSync(join(dir, 'src'), { recursive: true });
      const run = spawnSync(process.execPath, [join(dir, 'out', 'run.cjs')], { encoding: 'utf8', env: { PATH: process.env.PATH, PATCHSTACK_SITE_UUID: '' } });
      expect(run.stderr).not.toContain('was not read');
      expect(run.stdout).toContain(`rules:${JSON.parse(RULES).firewall.length}`);
    });
  }

  it('a webpack build of a "type": "module" project keeps the copy webpack writes beside the bundle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ps-webpack-rules-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(dir, 'src', 'stub.js'), [
      'export const createProtection = async (options) => { console.log("rules:" + JSON.stringify(options.rules?.firewall?.length ?? null)); return {}; };',
      'export const sentinelAnswer = async () => null;',
      "export const VERIFY_HEADER = 'x-patchstack-verify';",
      'export const startGuardProbeRules = () => false;',
      '',
    ].join('\n'));
    writeFileSync(join(dir, 'src', 'guard.js'), readFileSync(new URL('express-guard.js', TEMPLATES), 'utf8').replace('"@patchstack/connect/protect"', '"./stub.js"'));
    writeFileSync(join(dir, 'src', 'rules.json'), RULES);
    await new Promise<void>((resolve, reject) => {
      webpack({
        mode: 'production',
        target: 'node',
        context: dir,
        entry: join(dir, 'src', 'guard.js'),
        output: { path: join(dir, 'out'), filename: 'guard.cjs', library: { type: 'commonjs2' } },
        optimization: { minimize: false },
      }, (err, stats) => (err || stats?.hasErrors() ? reject(err ?? new Error(stats?.toString())) : resolve()));
    });
    writeFileSync(join(dir, 'out', 'package.json'), JSON.stringify({ type: 'commonjs' }));
    writeFileSync(join(dir, 'out', 'run.cjs'), RUNNER);
    rmSync(join(dir, 'src'), { recursive: true });
    const run = spawnSync(process.execPath, [join(dir, 'out', 'run.cjs')], { encoding: 'utf8', env: { PATH: process.env.PATH, PATCHSTACK_SITE_UUID: '' } });
    expect(run.stderr).not.toContain('was not read');
    expect(run.stdout).toContain(`rules:${JSON.parse(RULES).firewall.length}`);
  }, 60_000);
});
