import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADVISORY_PACKAGES, RETURN_PROBE_PACKAGES } from '../../src/probes/advisory-packages.js';
import { EDGE_FRAMEWORK_PROFILES, fileFilter, PROBE_PROFILES } from '../../src/probes/include.js';
import { repoRoot, scratchDir } from './helpers.js';
// @ts-expect-error a script without types
import { FRAMEWORK_COVERED, namedPackages } from '../../scripts/emit-advisory-packages.mjs';

// The advisory list is generated from the packages the probe rules name, so an edge build's default set
// never falls behind the rules.
describe('the advisory package list', () => {
  it('is up to date with the packages the rules name', () => {
    const output = execFileSync(process.execPath, ['scripts/emit-advisory-packages.mjs', '--check'], { cwd: repoRoot, encoding: 'utf8' });
    expect(output).toContain('up to date');
    for (const { name, from } of namedPackages() as Array<{ name: string; from: string }>) {
      expect({ name, from, listed: ADVISORY_PACKAGES.includes(name) || FRAMEWORK_COVERED.includes(name) }).toEqual({ name, from, listed: true });
    }
  });

  it('has the decoder, server and parser packages whose rules ship', () => {
    expect(ADVISORY_PACKAGES).toEqual(expect.arrayContaining(['seroval', 'srvx', 'zod', 'flatted', 'css-what', 'source-map-js', 'brace-expansion']));
    expect([...ADVISORY_PACKAGES]).toEqual([...ADVISORY_PACKAGES].sort());
    // The packages with return probes stay an explicit list, inside this one.
    for (const name of RETURN_PROBE_PACKAGES) expect(ADVISORY_PACKAGES).toContain(name);
  });

  it('leaves out only packages a framework profile covers', () => {
    const frameworks = [...Object.entries(PROBE_PROFILES).filter(([name]) => name !== 'advisories').flatMap(([, entries]) => entries), ...EDGE_FRAMEWORK_PROFILES];
    const covered = fileFilter(frameworks);
    // A file where each framework's request handling lives.
    const files: Record<string, string> = {
      next: 'dist/server/base-server.js', express: 'lib/router/index.js', fastify: 'fastify.js', astro: 'dist/core/app/index.js',
      '@sveltejs/kit': 'src/runtime/server/index.js', 'react-router': 'dist/index.js', nitropack: 'dist/runtime/app.mjs', nitro: 'dist/runtime/app.mjs',
      nuxt: 'dist/app/index.js', hono: 'dist/index.js', h3: 'dist/index.mjs', '@tanstack/start-server-core': 'dist/esm/index.js',
    };
    expect(Object.keys(files).sort()).toEqual([...(FRAMEWORK_COVERED as string[])].sort());
    for (const name of FRAMEWORK_COVERED as string[]) expect({ name, covered: covered(name, files[name]!) }).toEqual({ name, covered: true });
  });

  /** A copy of what the script reads, to change without touching the repository. */
  function copy(dir: string): string {
    for (const part of ['scripts', 'src/probes']) mkdirSync(join(dir, part), { recursive: true });
    for (const file of ['scripts/emit-advisory-packages.mjs', 'scripts/probe-rule-packages.json', 'src/probes/advisory-packages.generated.ts']) {
      cpSync(join(repoRoot, file), join(dir, file));
    }
    return join(dir, 'scripts/probe-rule-packages.json');
  }

  /** Adds names to the copied list as a hand edit would, without regenerating. */
  function name(list: string, ...names: string[]): void {
    const data = JSON.parse(readFileSync(list, 'utf8'));
    data.packages.push(...names);
    writeFileSync(list, JSON.stringify(data, null, 2) + '\n');
  }

  it('keeps a legacy name with capitals, refuses what is not a name, and takes CRLF', () => {
    const { dir, remove } = scratchDir('advisory-list-names');
    try {
      const list = copy(dir);
      const check = () => spawnSync(process.execPath, [join(dir, 'scripts', 'emit-advisory-packages.mjs'), '--check'], { encoding: 'utf8' });
      // A checkout with CRLF line endings is up to date as written.
      const generated = join(dir, 'src/probes/advisory-packages.generated.ts');
      writeFileSync(generated, readFileSync(generated, 'utf8').replace(/\n/g, '\r\n'));
      expect(check().status, check().stderr).toBe(0);
      name(list, 'JSONStream');
      const stale = check();
      expect(stale.status).toBe(1);
      expect(stale.stderr).toContain('JSONStream (named in scripts/probe-rule-packages.json) is not in ADVISORY_PACKAGES');
      name(list, 'not a name');
      const bad = check();
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain('"not a name" (named in scripts/probe-rule-packages.json) is not a package name');
      // A rule bundle's name that does not fit is refused too.
      writeFileSync(join(dir, 'bundle.json'), JSON.stringify({ probes: [{ id: 'r', probe: { package: '../x', function: 'parse' } }] }));
      const rules = spawnSync(process.execPath, [join(dir, 'scripts', 'emit-advisory-packages.mjs'), '--rules', join(dir, 'bundle.json')], { encoding: 'utf8' });
      expect(rules.status).toBe(1);
      expect(rules.stderr).toContain('"../x"');
    } finally {
      remove();
    }
  });

  it('fails the check when the list names a package the generated file lacks', () => {
    const { dir, remove } = scratchDir('advisory-list-check');
    try {
      const list = copy(dir);
      const script = join(dir, 'scripts', 'emit-advisory-packages.mjs');
      const check = () => spawnSync(process.execPath, [script, '--check'], { encoding: 'utf8' });
      expect(check().status).toBe(0);
      name(list, 'new-decoder');
      const stale = check();
      expect(stale.status).toBe(1);
      expect(stale.stderr).toContain('new-decoder (named in scripts/probe-rule-packages.json) is not in ADVISORY_PACKAGES');
      expect(spawnSync(process.execPath, [script], { encoding: 'utf8' }).status).toBe(0);
      expect(check().status).toBe(0);
      // A rule bundle at release time adds what its probe rules name.
      writeFileSync(join(dir, 'bundle.json'), JSON.stringify({ probes: [{ id: 'r', probe: { package: 'other-parser', function: 'parse' } }] }));
      expect(spawnSync(process.execPath, [script, '--rules', join(dir, 'bundle.json')], { encoding: 'utf8' }).status).toBe(0);
      expect(check().status).toBe(0);
      expect(readFileSync(join(dir, 'src/probes/advisory-packages.generated.ts'), 'utf8')).toContain("'other-parser',");
    } finally {
      remove();
    }
  });
});
