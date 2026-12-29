import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { installTemplate } from '../../src/protect/install/template-upgrade.js';

// The generated guards fetch rules on a timer in every worker. The dependency manifest is reported at install
// and build time, so a refresh does not post it again; and a project holding the template from before that
// change is upgraded in place, like any unmodified generated helper.

const SITE = '11111111-2222-4333-8444-555555555555';
const dirs: string[] = [];
const temporary = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('installer templates', () => {
  const templates = [
    'astro-middleware.ts', 'express-guard.cjs', 'express-guard.js', 'express-guard.ts', 'fastify-plugin.cjs',
    'fastify-plugin.js', 'fastify-plugin.ts', 'fetch-guard.ts', 'generic-guard.cjs', 'generic-guard.js',
    'generic-guard.ts', 'guard.ts', 'next-guard.ts', 'next-middleware.ts', 'nuxt-middleware.ts',
    'react-router-guard.server.ts', 'sveltekit-hooks.ts',
  ];
  const source = (name: string) => readFileSync(new URL(`../../src/protect/templates/${name}`, import.meta.url), 'utf8');
  // The template as last published: this version's changes to it (tests/fixtures/published-templates.diff,
  // `git diff -U0` from the last release to this version) taken back out of the current source.
  const changes = readFileSync(new URL('../fixtures/published-templates.diff', import.meta.url), 'utf8');
  const published = (name: string) => {
    const section = changes.split(/^diff --git /m).find((part) => part.startsWith(`a/src/protect/templates/${name} `));
    if (!section) return source(name);
    const lines = source(name).split('\n');
    const hunks = [...section.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@[^\n]*\n((?:[-+\\][^\n]*\n)*)/gm)];
    // Last hunk first, so the line numbers of the ones before it still hold.
    for (const hunk of hunks.reverse()) {
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      const start = count === 0 ? Number(hunk[1]) : Number(hunk[1]) - 1;
      const removed = hunk[3].split('\n').filter((line) => line.startsWith('-')).map((line) => line.slice(1));
      lines.splice(start, count, ...removed);
    }
    return lines.join('\n');
  };
  // The template as it was before it stopped re-posting the manifest.
  const previous = (text: string) =>
    text
      .replace(/ {6}\/\/ The dependency manifest is reported at install and build time;[^\n]*\n[^\n]*\n {6}reportManifest: false,\n/, '')
      .replace(/^ {2}\/\/ The dependency manifest is reported at install and build time;[^\n]*\n[^\n]*\n/m, '')
      .replace(', reportManifest: false }', ' }');

  it.each(templates)('%s does not re-post the manifest from every worker on every refresh', (name) => {
    expect(source(name)).toMatch(/reportManifest: false/);
  });

  it.each(templates.filter((name) => name !== 'react-router-guard.server.ts'))(
    '%s upgrades from the version before, keeping its site identity',
    (name) => {
      const cwd = temporary('ps-template-');
      const before = previous(published(name)).replace('__PATCHSTACK_SITE_UUID__', SITE);
      expect(before).not.toMatch(/reportManifest: false/);
      writeFileSync(join(cwd, 'helper'), before);

      expect(installTemplate(cwd, 'helper', name)).toBe(true);
      const after = readFileSync(join(cwd, 'helper'), 'utf8');
      expect(after).toMatch(/reportManifest: false/);
      if (before.includes(SITE)) expect(after).toContain(SITE);
    },
  );

  it.each(templates.filter((name) => name !== 'react-router-guard.server.ts'))(
    '%s upgrades from the version last published',
    (name) => {
      const cwd = temporary('ps-template-');
      const before = published(name).replace('__PATCHSTACK_SITE_UUID__', SITE);
      writeFileSync(join(cwd, 'helper'), before);
      const changed = before !== source(name).replace('__PATCHSTACK_SITE_UUID__', SITE);
      expect(installTemplate(cwd, 'helper', name)).toBe(changed);
      expect(readFileSync(join(cwd, 'helper'), 'utf8')).toBe(source(name).replace('__PATCHSTACK_SITE_UUID__', SITE));
    },
  );
});
