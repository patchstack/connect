import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeChecks } from '../../src/protect/install/probes.js';
import { entryBundle } from '../../src/probes/verify.js';

// `protect --check` on what the start command runs: a bundled server entry whose dependencies carry no
// probes, and a start command under Bun or Deno, where the guard's load-time hooks do not run. Both are
// deploy lines, which `--strict` fails.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(scripts: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-start-entry-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', type: 'module', dependencies: { astro: '7.0.0', '@astrojs/node': '11.0.0' }, scripts }));
  return dir;
}

const STEP = 'patchstack-connect probes restore --best-effort && astro build && patchstack-connect probes instrument --include "*,profile:advisories,profile:astro" --best-effort';
const ENTRY = ['// node_modules/astro/dist/core/routing/match.js', 'function match() {}', '// node_modules/@astrojs/node/dist/serve-app.js', 'function serve() {}', 'export { match, serve };', ''].join('\n');

describe('the start script\'s bundled entry in protect --check', () => {
  it('is a deploy line where the built entry bundles dependencies without probes, and passes once they are there', () => {
    const dir = project({ build: STEP, start: 'node ./dist/server/entry.mjs' });
    // Not built yet: nothing to say.
    expect(probeChecks(dir, true).some((c) => c.label.startsWith("the start script's entry"))).toBe(false);
    mkdirSync(join(dir, 'dist', 'server'), { recursive: true });
    writeFileSync(join(dir, 'dist', 'server', 'entry.mjs'), ENTRY);
    const failing = probeChecks(dir, true).find((c) => c.label.startsWith("the start script's entry"));
    expect(failing).toMatchObject({ label: "the start script's entry dist/server/entry.mjs carries probes for what it bundles", ok: false, deploy: true });
    expect(failing?.hint).toContain('@astrojs/node, astro');
    writeFileSync(join(dir, 'dist', 'server', 'entry.mjs'), `${ENTRY}__patchstack_probes.r("k", 1, "astro@7.0.0:dist/core/routing/match.js:");\n`);
    expect(probeChecks(dir, true).find((c) => c.label.startsWith("the start script's entry"))).toMatchObject({ ok: true });
  });
});

describe('a bundled entry and when it was built', () => {
  const ESBUILD = 'esbuild server.js --bundle --platform=node --outfile=dist/server.js';
  const ENTRY_LINE = (dir: string) => probeChecks(dir, true).find((c) => c.label.startsWith("the start script's entry"));
  const built = (scripts: Record<string, string>, entry = ENTRY) => {
    const dir = project(scripts);
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'dist', 'server.js'), entry);
    return dir;
  };

  it('fails a bundle built after the wiring without probes, though the build script instruments before it bundles', () => {
    const dir = built({ build: `patchstack-connect probes restore --best-effort && patchstack-connect probes instrument --best-effort && ${ESBUILD}`, start: 'node dist/server.js' });
    const now = new Date(Date.now() + 60_000);
    utimesSync(join(dir, 'dist', 'server.js'), now, now);
    const line = ENTRY_LINE(dir);
    expect(line).toMatchObject({ ok: false, deploy: true });
    expect(line?.hint).not.toContain('rebuild');
  });

  it('fails a bundle older than package.json too, with a note to rebuild', () => {
    const dir = built({ build: ESBUILD, start: 'node dist/server.js' });
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(dir, 'dist', 'server.js'), old, old);
    const line = ENTRY_LINE(dir);
    expect(line).toMatchObject({ ok: false, deploy: true });
    expect(line?.hint).toContain('rebuild and check again');
  });

  it('cannot pass a compiled executable the start script runs, which carries the app inside', () => {
    const dir = project({ build: 'bun build --compile --outfile server src/index.ts', start: './server' });
    writeFileSync(join(dir, 'server'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]));
    expect(ENTRY_LINE(dir)).toMatchObject({ label: "the start script's entry server carries probes for what it bundles", ok: false, deploy: true, unverifiable: true });
    expect(entryBundle(dir)).toEqual({ file: 'server', packages: [], instrumented: false, unreadable: true });
    // A start script that names a command, or a script file, is not one.
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', scripts: { start: './run.sh' } }));
    writeFileSync(join(dir, 'run.sh'), 'node server.js\n');
    expect(entryBundle(dir)).toBeNull();
  });

  it('cannot pass a bundle with no notes to read and no probes, and reads the file behind an environment prefix', () => {
    const minified = `${'var a=1;'.repeat(400)}\nmodule.exports=a;\n`;
    const dir = built({ build: 'webpack --mode production --target node', start: 'NODE_ENV=production node dist/server.js' }, minified);
    expect(ENTRY_LINE(dir)).toMatchObject({ ok: false, deploy: true, unverifiable: true });
    writeFileSync(join(dir, 'dist', 'server.js'), `${minified}__patchstack_probes.r("k", 1, "lodash@4.17.21:lodash.js:");\n`);
    expect(ENTRY_LINE(dir)).toMatchObject({ ok: true });
    // A plain server file that is not a bundle says nothing here.
    writeFileSync(join(dir, 'dist', 'server.js'), "const express = require('express');\nexpress().listen(3000);\n");
    expect(ENTRY_LINE(dir)).toBeUndefined();
  });
});

describe('a start command under Bun or Deno in protect --check', () => {
  function guarded(start: string): string {
    const dir = project({ start, postinstall: 'patchstack-connect probes instrument --best-effort' });
    mkdirSync(join(dir, 'patchstack'), { recursive: true });
    writeFileSync(join(dir, 'patchstack', 'guard.js'), 'import { startGuardProbeRules } from "@patchstack/connect/protect";\nstartGuardProbeRules({});\n');
    return dir;
  }
  const gap = (dir: string, instrumented: boolean) => probeChecks(dir, instrumented).find((c) => /^the start command runs (Bun|Deno)/.test(c.label));

  it('is a deploy line where the guard\'s hooks would be the only probes', () => {
    for (const [start, name] of [['bun server.js', 'Bun'], ['bun run server.js', 'Bun'], ['deno run -A server.js', 'Deno']] as const) {
      expect(gap(guarded(start), false)).toMatchObject({ label: `the start command runs ${name}, where the guard's load-time hooks do not run`, ok: false, deploy: true });
    }
  });

  it('is a deploy line for a Cloudflare Worker, and the guard\'s hooks are never the mechanism there', () => {
    const dir = guarded('wrangler dev');
    expect(probeChecks(dir, false).find((c) => /at load time by the guard/.test(c.label))).toBeDefined();
    writeFileSync(join(dir, 'wrangler.jsonc'), JSON.stringify({ name: 'app', main: 'worker/index.ts' }));
    const checks = probeChecks(dir, false);
    expect(checks.find((c) => c.label.startsWith('the app runs on Cloudflare Workers'))).toMatchObject({ label: "the app runs on Cloudflare Workers, where the guard's load-time hooks do not run", ok: false, deploy: true });
    expect(checks.find((c) => /at load time by the guard/.test(c.label))).toBeUndefined();
    expect(probeChecks(dir, true).find((c) => c.label.startsWith('the app runs on Cloudflare Workers'))).toBeUndefined();
  });

  it('is a deploy line where package.json starts Deno itself, skipping the deno.json task\'s step', () => {
    const dir = project({ start: 'deno run -A main.ts' });
    writeFileSync(join(dir, 'deno.json'), JSON.stringify({ nodeModulesDir: 'auto', tasks: { start: 'deno run -A ./node_modules/@patchstack/connect/dist/cli.js probes instrument --best-effort && deno run -A main.ts' } }));
    const skipped = (instrumented: boolean) => probeChecks(dir, instrumented).find((c) => c.label.startsWith('the start script runs the deno.json start task'));
    expect(skipped(false)).toMatchObject({ ok: false, deploy: true });
    expect(skipped(true)).toBeUndefined();
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', scripts: { start: 'deno task start' } }));
    expect(skipped(false)).toBeUndefined();
  });

  it('says nothing where node_modules carries the probes, or where Node starts the app', () => {
    expect(gap(guarded('bun server.js'), true)).toBeUndefined();
    expect(gap(guarded('node server.js'), false)).toBeUndefined();
    expect(gap(guarded('bun run start:node'), false)).toBeUndefined();
  });
});
