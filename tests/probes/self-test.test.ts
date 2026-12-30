import { describe, it, expect, afterEach } from 'vitest';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileFilter, PROBE_CANARY } from '../../src/probes/include.js';
import { instrumentOnDisk, readInventory, DISK_JOURNAL_DIR } from '../../src/probes/disk.js';
import { canaryFunction, probeSelfTest, recordSelfTest, recordedSelfTest } from '../../src/protect/probes/self-test.js';
import { checkStaleness, startStalenessCheck } from '../../src/protect/probes/staleness.js';
import { probeCoverage } from '../../src/protect/probes/link-table.js';
import { formatRuntimeCheck, probeProof, selfTestFailsStrict } from '../../src/protect/install/runtime/check.js';
import { repoRoot, resetProbeGlobals, scratchDir } from './helpers.js';
import '../../src/protect/probes/runtime.js';

const LIB = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';

/** An app with Connect's canary installed where the package puts it, and one dependency. */
function app(dir: string, deps: Record<string, string> = { lib: '1.0.0' }): string {
  const connect = join(dir, 'node_modules', '@patchstack', 'connect');
  mkdirSync(join(connect, 'dist'), { recursive: true });
  writeFileSync(join(connect, 'package.json'), JSON.stringify({ name: '@patchstack/connect', version: '9.9.9' }));
  cpSync(join(repoRoot, 'src', 'protect', 'probe-canary.cjs'), join(connect, 'dist', 'probe-canary.cjs'));
  for (const [name, version] of Object.entries(deps)) pkg(dir, name, version);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, dependencies: { '@patchstack/connect': '*', ...deps } }));
  return join(connect, 'dist', 'probe-canary.cjs');
}

function pkg(dir: string, name: string, version: string): void {
  mkdirSync(join(dir, 'node_modules', name), { recursive: true });
  writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version, main: 'index.js' }));
  writeFileSync(join(dir, 'node_modules', name, 'index.js'), LIB);
}

afterEach(() => resetProbeGlobals());

describe('the probe canary', () => {
  it('is the one file of Connect every include setting instruments', () => {
    for (const filter of [fileFilter(undefined), fileFilter('*'), fileFilter(['qs']), fileFilter(undefined, ['@patchstack/connect'])]) {
      expect(filter(PROBE_CANARY.name, PROBE_CANARY.rel)).toBe(true);
      expect(filter('@patchstack/connect', 'dist/protect.js')).toBe(false);
      expect(filter('@patchstack/connect', 'dist/probe-canary.js')).toBe(false);
    }
  });

  it('is what the guard calls, and as loaded from source carries no probe', () => {
    const fn = canaryFunction()!;
    expect(fn('abc')).toBe('cba');
    expect(probeSelfTest(fn)).toBe('not_instrumented');
  });

  it('is not imported by anything a browser bundle starts from', () => {
    // Only the Node guard reaches it: the edge build carries it inline, and nothing on the client side
    // (`@patchstack/connect` itself, the browser entries) imports the protect runtime.
    for (const entry of ['src/index.ts', 'src/protect/edge-entry.js']) {
      let text = '';
      try {
        text = readFileSync(join(repoRoot, entry), 'utf8');
      } catch {
        continue;
      }
      expect(text).not.toContain('probe-canary');
    }
    const exports = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).exports;
    expect(exports['./probe-canary']).toBe('./dist/probe-canary.cjs');
  });
});

describe('the probe self-test', () => {
  it('is working once `probes instrument` gave the canary a probe, and the call returns what it would', () => {
    const { dir, remove } = scratchDir('self-test');
    try {
      const file = app(dir);
      expect(instrumentOnDisk(dir).failed).toEqual([]);
      const source = readFileSync(file, 'utf8');
      expect(source).toContain('@patchstack/connect@9.9.9:dist/probe-canary.cjs:');
      const fn = createRequire(file)(file).patchstackProbeCanary;
      expect(probeSelfTest(fn)).toBe('working');
      expect(fn('abc')).toBe('cba');
      // The probe is dormant again after the call.
      const flag = /typeof (\$ps\w+)/.exec(source)![1]!;
      expect(typeof (globalThis as Record<string, unknown>)[flag]).not.toBe('function');
    } finally {
      remove();
    }
  });

  it('is working where a minifier quoted the probe\'s "function" with backticks', () => {
    const { dir, remove } = scratchDir('self-test-backtick');
    try {
      const file = app(dir);
      instrumentOnDisk(dir);
      const quoted = readFileSync(file, 'utf8').replace(/(["'])function\1/g, '`function`');
      expect(quoted).toMatch(/typeof \$ps\w+\s*===?\s*`function`/);
      writeFileSync(file, quoted);
      expect(probeSelfTest(createRequire(file)(file).patchstackProbeCanary)).toBe('working');
    } finally {
      remove();
    }
  });

  it('counts as no instrumented code on its own', async () => {
    const { instrumentedCodeRegistered } = await import('../../src/protect/probes/core.js');
    const { dir, remove } = scratchDir('self-test-alone');
    try {
      const file = app(dir, {});
      instrumentOnDisk(dir);
      createRequire(file)(file);
      expect(instrumentedCodeRegistered()).toBe(false);
    } finally {
      remove();
    }
  });

  it('is hooks_missing where the canary carries a probe but no probe global was set up', () => {
    const { dir, remove } = scratchDir('self-test-hooks');
    try {
      const file = app(dir);
      instrumentOnDisk(dir);
      const fn = createRequire(file)(file).patchstackProbeCanary;
      resetProbeGlobals();
      expect(probeSelfTest(fn)).toBe('hooks_missing');
    } finally {
      remove();
    }
  });

  it('is recorded once per process, and sent with the probe coverage', () => {
    expect(recordedSelfTest()).toBeNull();
    expect(probeCoverage()).toBe('modules=0;reason=no-instrumented-code');
    expect(recordSelfTest('not_instrumented')).toBe(true);
    expect(recordSelfTest('working')).toBe(false);
    expect(recordedSelfTest()).toBe('not_instrumented');
    expect(probeCoverage()).toBe('modules=0;reason=no-instrumented-code;selftest=not_instrumented');
  });

  it('adds selftest and stale after the counts, before site, where code is instrumented', async () => {
    const { dir, remove } = scratchDir('self-test-coverage');
    try {
      const file = app(dir);
      instrumentOnDisk(dir);
      const fn = createRequire(file)(file).patchstackProbeCanary;
      recordSelfTest(probeSelfTest(fn));
      createRequire(file)(join(dir, 'node_modules', 'lib', 'index.js'));
      pkg(dir, 'lib', '1.0.1');
      await startStalenessCheck(dir);
      // The canary is no module of the app's: only lib counts.
      expect(probeCoverage({ list: false })).toMatch(/^modules=1;packages=1;digest=[0-9a-f]{8};selftest=working;stale=1;site=none$/);
      expect(probeCoverage()).toMatch(/;list=lib@1\.0\.0$/);
    } finally {
      remove();
    }
  });
});

describe('staleness', () => {
  it('is nothing to report where nothing was instrumented on disk', async () => {
    const { dir, remove } = scratchDir('stale-none');
    try {
      app(dir);
      expect(await checkStaleness(dir)).toBeNull();
    } finally {
      remove();
    }
  });

  it('counts packages reinstalled at another version or removed, and dependencies added since', async () => {
    const { dir, remove } = scratchDir('stale');
    try {
      app(dir, { lib: '1.0.0', other: '2.0.0', gone: '1.0.0' });
      instrumentOnDisk(dir);
      const inventory = readInventory(join(dir, 'node_modules'))!;
      expect(inventory.packages).toMatchObject({ lib: 'lib@1.0.0', other: 'other@2.0.0', '@patchstack/connect': '@patchstack/connect@9.9.9' });
      expect(inventory.everyDependency).toBe(true);
      expect(await checkStaleness(dir)).toMatchObject({ stale: 0, missing: 0 });
      // An install after the build: lib upgraded, gone removed, added new, other untouched.
      pkg(dir, 'lib', '1.1.0');
      const { rmSync } = await import('node:fs');
      rmSync(join(dir, 'node_modules', 'gone'), { recursive: true });
      pkg(dir, 'added', '3.0.0');
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: { lib: '*', other: '*', added: '*' } }));
      const found = (await checkStaleness(join(dir, 'src', 'deep')))!;
      expect(found).toMatchObject({ stale: 2, missing: 1 });
      expect(found.names).toEqual(expect.arrayContaining(['lib@1.1.0', 'gone@1.0.0 (removed)', 'added@3.0.0']));
    } finally {
      remove();
    }
  });

  it('in a workspace, compares the dependencies of the app it instrumented for, not the root\'s', async () => {
    const { dir, remove } = scratchDir('stale-workspace');
    try {
      app(dir, { lib: '1.0.0', esbuild: '0.25.0', webpack: '5.0.0' });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'], dependencies: { esbuild: '*', webpack: '*' } }));
      const api = join(dir, 'packages', 'api');
      mkdirSync(api, { recursive: true });
      writeFileSync(join(api, 'package.json'), JSON.stringify({ name: 'api', dependencies: { '@patchstack/connect': '*', lib: '*' } }));
      instrumentOnDisk(dir, { appDir: [api] });
      // Straight after instrumenting: nothing stale, the root's build tools no dependency of the app.
      expect(await checkStaleness(api)).toMatchObject({ stale: 0, missing: 0 });
      // A dependency added to the app since, installed at the root, is missing.
      pkg(dir, 'added', '3.0.0');
      writeFileSync(join(api, 'package.json'), JSON.stringify({ name: 'api', dependencies: { '@patchstack/connect': '*', lib: '*', added: '*' } }));
      expect(await checkStaleness(api)).toMatchObject({ stale: 0, missing: 1, names: ['added@3.0.0'] });
    } finally {
      remove();
    }
  });

  it('counts no added dependency where the run named its packages', async () => {
    const { dir, remove } = scratchDir('stale-named');
    try {
      app(dir);
      instrumentOnDisk(dir, { include: ['lib'] });
      pkg(dir, 'added', '3.0.0');
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: { lib: '*', added: '*' } }));
      expect(await checkStaleness(dir)).toMatchObject({ stale: 0, missing: 0 });
    } finally {
      remove();
    }
  });
});

describe('a Connect upgrade', () => {
  it('re-instruments every file on the next run, from its original, with the new version', () => {
    const { dir, remove } = scratchDir('connect-upgrade');
    try {
      app(dir);
      const lib = join(dir, 'node_modules', 'lib', 'index.js');
      expect(instrumentOnDisk(dir, { connectVersion: '1.0.0' })).toMatchObject({ instrumented: 2, reinstrumented: [] });
      const current = readFileSync(lib, 'utf8');
      // What an older transform left: still marked, different code.
      const older = current.replace('/*patchstack:instrumented*/', '/*patchstack:instrumented*/ /* older transform */');
      writeFileSync(lib, older);
      // The same version leaves marked files as they are.
      expect(instrumentOnDisk(dir, { connectVersion: '1.0.0' })).toMatchObject({ instrumented: 0, already: 2 });
      expect(readFileSync(lib, 'utf8')).toBe(older);
      // The next version plans them again from the kept originals.
      const upgraded = instrumentOnDisk(dir, { connectVersion: '1.0.1' });
      expect(upgraded).toMatchObject({ instrumented: 1, already: 1, reinstrumented: ['lib'], failed: [] });
      expect(readFileSync(lib, 'utf8')).toBe(current);
      expect(readInventory(join(dir, 'node_modules'))!.connect).toBe('1.0.1');
      expect(instrumentOnDisk(dir, { connectVersion: '1.0.1' })).toMatchObject({ instrumented: 0, already: 2, reinstrumented: [] });
    } finally {
      remove();
    }
  });

  it('re-instruments files an earlier version left without an inventory', () => {
    const { dir, remove } = scratchDir('connect-upgrade-legacy');
    try {
      app(dir);
      const lib = join(dir, 'node_modules', 'lib', 'index.js');
      instrumentOnDisk(dir, { connectVersion: '1.0.0' });
      const current = readFileSync(lib, 'utf8');
      writeFileSync(lib, current.replace('/*patchstack:instrumented*/', '/*patchstack:instrumented*/ /* older */'));
      const { rmSync } = require('node:fs') as typeof import('node:fs');
      rmSync(join(dir, 'node_modules', DISK_JOURNAL_DIR, 'inventory.json'));
      expect(instrumentOnDisk(dir, { connectVersion: '1.0.0' }).reinstrumented).toEqual(['lib']);
      expect(readFileSync(lib, 'utf8')).toBe(current);
    } finally {
      remove();
    }
  });
});

describe('protect --check --runtime', () => {
  const report = (output: string) => formatRuntimeCheck({ outcome: 'proven', listeners: [], output }).join('\n');

  it('prints the self-test and the stale count the started app logged', () => {
    const output = '[patchstack] probe self-test: working (dormant probes in dependency code can fire)\n[patchstack] probes stale: 3 packages changed or added since `probes instrument` ran (a@2.0.0)\n';
    expect(probeProof(output)).toEqual({ selfTest: 'working', stale: 3, preloaded: null });
    expect(report(output)).toContain('probe self-test: working ✓');
    expect(report(output)).toContain('probes stale: 3 packages changed or added since `probes instrument` ran ✗');
    expect(report('[patchstack] probe self-test: not_instrumented (…)')).toContain('probe self-test: not_instrumented ✗');
  });

  it('reads `partial`, where packages loaded before the guard have no probes, as a ✗', () => {
    const output = '[patchstack] probes: 2 packages loaded before the guard (a, b) have no probes; …\n[patchstack] probe self-test: partial (…)\n';
    expect(probeProof(output)).toEqual({ selfTest: 'partial', stale: null, preloaded: 2 });
    expect(report(output)).toContain('probe self-test: partial ✗');
  });

  it('prints neither where the app said nothing about probes', () => {
    expect(probeProof('listening on 3000')).toEqual({ selfTest: null, stale: null, preloaded: null });
    expect(report('listening on 3000')).not.toMatch(/self-test|stale/);
  });

  it('fails --strict on any self-test seen that is not working, and on none where none was seen', () => {
    const line = (result: string) => `listening\n[patchstack] probe self-test: ${result} (note)\n`;
    for (const result of ['partial', 'not_instrumented', 'hooks_missing']) expect(selfTestFailsStrict(line(result))).toBe(true);
    expect(selfTestFailsStrict(line('working'))).toBe(false);
    expect(selfTestFailsStrict('listening on 3000')).toBe(false);
  });
});
