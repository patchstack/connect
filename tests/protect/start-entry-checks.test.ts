import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeChecks } from '../../src/protect/install/probes.js';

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

describe('a bundled entry built before the probe step was wired', () => {
  const ESBUILD = 'esbuild server.js --bundle --platform=node --outfile=dist/server.js';
  const ENTRY_LINE = (dir: string) => probeChecks(dir, true).find((c) => c.label.startsWith("the start script's entry"));

  it('is a note to rebuild where the build script instruments before it bundles', () => {
    const dir = project({ build: `patchstack-connect probes restore --best-effort && patchstack-connect probes instrument --best-effort && ${ESBUILD}`, start: 'node dist/server.js' });
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'dist', 'server.js'), ENTRY);
    const line = ENTRY_LINE(dir);
    expect(line).toMatchObject({ ok: false, optional: true });
    expect(line?.deploy).toBeUndefined();
    expect(line?.hint).toContain('rebuild to confirm');
  });

  it('is a note to rebuild where the bundle is older than package.json', () => {
    const dir = project({ build: ESBUILD, start: 'node dist/server.js' });
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'dist', 'server.js'), ENTRY);
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(dir, 'dist', 'server.js'), old, old);
    expect(ENTRY_LINE(dir)).toMatchObject({ ok: false, optional: true });
    // Built after it, the bundle is current: a deploy line.
    const now = new Date(Date.now() + 60_000);
    utimesSync(join(dir, 'dist', 'server.js'), now, now);
    expect(ENTRY_LINE(dir)).toMatchObject({ ok: false, deploy: true });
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

  it('says nothing where node_modules carries the probes, or where Node starts the app', () => {
    expect(gap(guarded('bun server.js'), true)).toBeUndefined();
    expect(gap(guarded('node server.js'), false)).toBeUndefined();
    expect(gap(guarded('bun run start:node'), false)).toBeUndefined();
  });
});
