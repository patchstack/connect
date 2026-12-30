import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { runProtect } from '../../src/protect/install/index.js';
import { installTemplate } from '../../src/protect/install/template-upgrade.js';

// The TypeScript templates read the environment as `process.env["NAME"]`: a project with
// noPropertyAccessFromIndexSignature on (Angular's default tsconfig) rejects `process.env.NAME`.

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

const templates = [
  'astro-middleware.ts', 'express-guard.ts', 'fastify-plugin.ts', 'generic-guard.ts', 'guard.ts', 'next-guard.ts',
  'next-middleware.ts', 'nuxt-middleware.ts', 'react-router-guard.server.ts', 'sveltekit-hooks.ts',
];
const source = (name: string) => readFileSync(new URL(`../../src/protect/templates/${name}`, import.meta.url), 'utf8');
// A template with the environment read by property access, as earlier releases wrote it.
// generic-guard.ts also as it typed a fetch handler's arguments then.
const dotted = (text: string) =>
  text
    .replace(/process\.env\["(\w+)"\]/g, 'process.env.$1')
    .replace(/^\/\/ `any` for the arguments after the request:[^\n]*\n\/\/[^\n]*\n/m, '')
    .replace('(request: Request, ...rest: any[]) => unknown>(handler: H): H {', '(request: Request, ...rest: unknown[]) => unknown>(handler: H): H {');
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
    const at = count === 0 ? Number(hunk[1]) : Number(hunk[1]) - 1;
    const removed = hunk[3].split('\n').filter((line) => line.startsWith('-')).map((line) => line.slice(1));
    lines.splice(at, count, ...removed);
  }
  return lines.join('\n');
};

describe('TypeScript templates and the environment', () => {
  it('type-check under the strict options a scaffold may turn on', () => {
    execFileSync(process.execPath, ['scripts/typecheck-templates.mjs'], { cwd: new URL('../..', import.meta.url), stdio: 'pipe' });
  }, 120_000);

  it.each(templates)('%s reads no environment variable by property access', (name) => {
    expect(source(name)).not.toMatch(/process\.env\.\w/);
  });

  it.each(templates)('%s upgrades from the version that did, keeping its site identity', (name) => {
    const cwd = temporary('ps-env-access-');
    const before = published(name).replace('__PATCHSTACK_SITE_UUID__', SITE);
    expect(before).toMatch(/process\.env\.PATCHSTACK_MODE/);
    writeFileSync(join(cwd, 'helper.ts'), before);
    expect(installTemplate(cwd, 'helper.ts', name)).toBe(true);
    const after = readFileSync(join(cwd, 'helper.ts'), 'utf8');
    expect(after).not.toMatch(/process\.env\.\w/);
    expect(after).toContain(SITE);
  });

  it('a rerun of protect upgrades the unmodified older Express guard', () => {
    const cwd = temporary('ps-env-access-app-');
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'x', type: 'module', dependencies: { express: '^5.0.0' } }));
    writeFileSync(join(cwd, 'tsconfig.json'), '{}\n');
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src/server.ts'), "import express from 'express';\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n");
    expect(runProtect(cwd)).toMatchObject({ status: 'wired', adapter: 'express' });
    const guard = join(cwd, 'src/patchstack/guard.ts');
    writeFileSync(guard, dotted(readFileSync(guard, 'utf8')));
    expect(readFileSync(guard, 'utf8')).toMatch(/process\.env\.PATCHSTACK_MODE/);
    runProtect(cwd);
    expect(readFileSync(guard, 'utf8')).not.toMatch(/process\.env\.\w/);
  });
});
