import { describe, it, expect } from 'vitest';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { patchstackProbesNitro, type NitroProbeOptions } from '../../src/probes/nitro.js';
import { scratchDir } from './helpers.js';

// A package Nitro bundles and one it copies beside the output (a traced dependency) get the same probes
// from the same module options.

const LIB = [
  'export function parse(s) { const parts = String(s).split("&"); if (parts.length > 9) return []; return parts; }',
  'export function pick(o, k) { if (!o) return undefined; return o[k]; }',
  'export function same(x) { return x; }',
  'export function merge(a, b) { for (const k of Object.keys(b)) a[k] = b[k]; return a; }',
  '',
].join('\n');

const REGISTRATION = /__patchstack_probes\.r\("([^"]+)",(\d+),"([^"]+)",(\d+)(?:,(\[[^\]]*\]),"([0-9a-f]+)")?\)/g;

/** Each module the code registers: key, probe count, package file and flags, then names and fingerprints. */
function registrations(code: string, map?: { modules: Record<string, { names: string[]; fingerprints: string }> }): unknown[] {
  return [...code.matchAll(REGISTRATION)].map(([, key, count, prefix, flags, names, fingerprints]) => {
    const entry = map?.modules[key!];
    return { key, count: Number(count), prefix, flags: Number(flags), names: names ? JSON.parse(names) : entry?.names, fingerprints: fingerprints ?? entry?.fingerprints };
  });
}

async function compare(options: NitroProbeOptions): Promise<void> {
  const { dir, remove } = scratchDir('nitro-traced');
  try {
    const pkg = join(dir, 'node_modules', 'lib');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', type: 'module', main: 'index.js' }));
    writeFileSync(join(pkg, 'index.js'), LIB);
    writeFileSync(join(dir, 'entry.mjs'), "import { parse, pick, same, merge } from './node_modules/lib/index.js';\nconsole.log(parse, pick, same, merge);\n");
    const serverDir = join(dir, '.output', 'server');
    cpSync(pkg, join(serverDir, 'node_modules', 'lib'), { recursive: true });

    const hooks: Record<string, (...args: any[]) => unknown> = {};
    const nitro = { options: { node: true, output: { serverDir } }, hooks: { hook: (name: string, fn: (...args: any[]) => unknown) => (hooks[name] = fn) } };
    patchstackProbesNitro({ ...options, requestSeam: false }).setup(nitro);

    // Bundled: through the plugin Nitro's Rollup build gets.
    const config: { plugins?: unknown[] } = {};
    hooks['rollup:before']!(nitro, config);
    const { rollup } = await import('rollup');
    const bundle = await rollup({ input: join(dir, 'entry.mjs'), plugins: config.plugins as never, logLevel: 'silent' });
    await bundle.write({ dir: join(dir, 'bundled'), format: 'es' });
    await bundle.close();
    const map = JSON.parse(readFileSync(join(dir, 'bundled', 'patchstack-probes.json'), 'utf8'));
    const bundled = registrations(readFileSync(join(dir, 'bundled', 'entry.js'), 'utf8'), map);

    // External: the copy beside the output, instrumented once the build is written.
    const log = console.log;
    console.log = () => {};
    try {
      // The hook may wait for the advisory list before it instruments.
      await hooks.compiled!(nitro);
    } finally {
      console.log = log;
    }
    const file = join(serverDir, 'node_modules', 'lib', 'index.js');
    const external = registrations(readFileSync(file, 'utf8'));

    expect(bundled).toHaveLength(1);
    expect(bundled[0]).toMatchObject({ prefix: 'lib@1.0.0:index.js:', names: expect.arrayContaining(['parse']) });
    expect(external).toEqual(bundled);
  } finally {
    remove();
  }
}

describe("Nitro's traced dependencies", () => {
  it('get the probes the bundled copy gets, with return probes, patch sites and trivial functions as configured', async () => {
    await compare({ include: ['lib'], returnProbes: ['lib'], patchSites: ['lib'], trivialFunctions: true });
    await compare({ include: ['lib'], returnProbes: false, patchSites: false, trivialFunctions: false });
  }, 60_000);
});
