import { describe, it, expect } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { instrumentOnDisk } from '../../src/probes/disk.js';
import { ruleProbePackages } from '../../src/probes/rule-files.js';
import { scratchDir } from './helpers.js';

// `probes instrument` adds the packages the app's probe rules target to what it instruments, whatever the
// include says: a Worker's include (`profile:advisories,profile:hono`) would otherwise leave a bundled rule
// on a package outside it with no probe to act on, and nothing at runtime adds one there.

function pkg(dir: string, name: string): string {
  const folder = join(dir, 'node_modules', name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js' }));
  writeFileSync(join(folder, 'index.js'), "'use strict';\nfunction run(text) {\n  return String(text).trim();\n}\nmodule.exports = run;\n");
  return join(folder, 'index.js');
}

const RULE = { id: 'synthetic-probe-1', probe: { package: 'escape-html', export: 'default' }, action: 'block' };

function app(label: string): { dir: string; remove: () => void; target: string; other: string } {
  const scratch = scratchDir(label);
  writeFileSync(join(scratch.dir, 'package.json'), JSON.stringify({ name: 'worker', private: true, dependencies: { hono: '4', 'escape-html': '1', 'tiny-dep': '1' } }));
  const target = pkg(scratch.dir, 'escape-html');
  const other = pkg(scratch.dir, 'tiny-dep');
  pkg(scratch.dir, 'hono');
  return { ...scratch, target, other };
}

describe('probes instrument and the packages probe rules target', () => {
  it('instruments a package a bundled rule targets, outside the include list', () => {
    const { dir, remove, target, other } = app('rule-bundled');
    try {
      mkdirSync(join(dir, 'src', 'patchstack'), { recursive: true });
      writeFileSync(join(dir, 'src', 'patchstack', 'rules.json'), JSON.stringify({ firewall: [], probes: [RULE] }));
      expect(ruleProbePackages([dir])).toEqual(['escape-html']);
      instrumentOnDisk(dir, { include: ['profile:advisories', 'profile:hono'] });
      expect(readFileSync(target, 'utf8')).toContain('__patchstack_probes');
      expect(readFileSync(other, 'utf8')).not.toContain('__patchstack_probes');
    } finally {
      remove();
    }
  });

  it('reads the rules the guard cached from Patchstack too, and keeps the excludes', () => {
    const { dir, remove, target } = app('rule-cached');
    try {
      mkdirSync(join(dir, '.patchstack'), { recursive: true });
      writeFileSync(join(dir, '.patchstack', 'patchstack-rules.json'), JSON.stringify({ etag: 'x', bundle: { probes: [RULE] } }));
      expect(ruleProbePackages([dir])).toEqual(['escape-html']);
      instrumentOnDisk(dir, { include: ['profile:hono'], exclude: ['escape-html'] });
      expect(readFileSync(target, 'utf8')).not.toContain('__patchstack_probes');
      instrumentOnDisk(dir, { include: ['profile:hono'] });
      expect(readFileSync(target, 'utf8')).toContain('__patchstack_probes');
    } finally {
      remove();
    }
  });

  it('finds nothing in rules files without probe rules, or in other JSON', () => {
    const { dir, remove } = app('rule-none');
    try {
      mkdirSync(join(dir, 'patchstack'), { recursive: true });
      writeFileSync(join(dir, 'patchstack', 'rules.json'), JSON.stringify({ firewall: [{ id: 'f' }] }));
      writeFileSync(join(dir, 'other.json'), JSON.stringify({ probes: [RULE] }));
      expect(ruleProbePackages([dir])).toEqual([]);
    } finally {
      remove();
    }
  });

  it('instruments a framework package a rule targets under the default include', () => {
    const { dir, remove } = app('rule-framework');
    try {
      const reactDom = pkg(dir, 'react-dom');
      const react = pkg(dir, 'react');
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'web', private: true, dependencies: { react: '1', 'react-dom': '1', 'tiny-dep': '1' } }));
      mkdirSync(join(dir, 'patchstack'), { recursive: true });
      writeFileSync(join(dir, 'patchstack', 'rules.json'), JSON.stringify({ probes: [{ ...RULE, probe: { package: 'react-dom' } }] }));
      instrumentOnDisk(dir, {});
      expect(readFileSync(reactDom, 'utf8')).toContain('__patchstack_probes');
      // Framework internals no rule names stay as they were.
      expect(readFileSync(react, 'utf8')).not.toContain('__patchstack_probes');
    } finally {
      remove();
    }
  });

  it('reads the rules files at the places protect writes them before walking, so a large tree cannot hide them', () => {
    const { dir, remove } = app('rule-known');
    try {
      mkdirSync(join(dir, 'server', 'patchstack'), { recursive: true });
      writeFileSync(join(dir, 'server', 'patchstack', 'rules.json'), JSON.stringify({ probes: [RULE] }));
      mkdirSync(join(dir, 'deep', 'patchstack'), { recursive: true });
      writeFileSync(join(dir, 'deep', 'patchstack', 'rules.json'), JSON.stringify({ probes: [{ ...RULE, probe: { package: 'tiny-dep' } }] }));
      // A walk that stops at once still has the known places; the walk finds the rest.
      expect(ruleProbePackages([dir], 0)).toEqual(['escape-html']);
      expect(ruleProbePackages([dir])).toEqual(['escape-html', 'tiny-dep']);
      // Build output is not walked: a compiled copy is the same rules, or stale ones.
      mkdirSync(join(dir, 'dist', 'patchstack'), { recursive: true });
      writeFileSync(join(dir, 'dist', 'patchstack', 'rules.json'), JSON.stringify({ probes: [{ ...RULE, probe: { package: 'stale-one' } }] }));
      expect(ruleProbePackages([dir])).toEqual(['escape-html', 'tiny-dep']);
    } finally {
      remove();
    }
  });
});
