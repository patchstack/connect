import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { probeChecks, unwireProbes, wireProbes } from '../../src/protect/install/probes.js';
import { wranglerBuildCommand, wranglerInstrumentStep } from '../../src/protect/install/wrangler-build.js';

// `wrangler deploy` bundles node_modules as they are, and a Worker has no load-time hooks. `protect` puts
// `probes instrument` in front of wrangler's own build command, which runs on every deploy; removal takes
// it out; and `protect --check --strict` fails a Worker whose deploy would bundle no probes.

const cli = resolve(__dirname, '../../dist/cli.js');
const STEP = wranglerInstrumentStep('profile:advisories,profile:hono');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function worker(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-wrangler-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: { hono: '4' }, scripts: { deploy: 'wrangler deploy' } }, null, 2));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
const text = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');

describe("wrangler's build command", () => {
  it.each([
    ['a wrangler.toml with a build command', 'wrangler.toml', 'name = "app"\nmain = "src/index.ts"\n\n[build]\ncommand = "npm run codegen"\n', `${STEP} && npm run codegen`],
    ['a wrangler.toml with a literal-string build command', 'wrangler.toml', "name = \"app\"\nmain = \"src/index.ts\"\n[build]\ncommand = 'node gen.js \"x\"'\n[vars]\nA = \"1\"\n", `${STEP} && node gen.js "x"`],
    ['a wrangler.toml without one', 'wrangler.toml', 'name = "app"\nmain = "src/index.ts"\n\n[vars]\nA = "1"\n', STEP],
    ['a wrangler.jsonc with a build command', 'wrangler.jsonc', '{\n  // the Worker\n  "name": "app",\n  "main": "src/index.ts",\n  "build": { "command": "npm run codegen" }\n}\n', `${STEP} && npm run codegen`],
    ['a wrangler.toml with a comment on the [build] header', 'wrangler.toml', 'name = "app"\nmain = "src/index.ts"\n\n[build] # codegen\nwatch_dir = "src"\n', STEP],
    ['a wrangler.json whose build is an empty object, last', 'wrangler.json', '{\n  "name": "app",\n  "main": "src/index.ts",\n  "build": {}\n}\n', STEP],
    ['a wrangler.json with a command under vars and env, and no top-level build', 'wrangler.json', '{\n  "name": "app",\n  "main": "src/index.ts",\n  "vars": { "command": "x" },\n  "env": { "staging": { "build": { "command": "npm run staging" } } }\n}\n', STEP],
    ['a wrangler.jsonc without one', 'wrangler.jsonc', '{\n  // the Worker\n  "name": "app",\n  "main": "src/index.ts"\n}\n', STEP],
  ])('runs probes instrument first in %s, once, and loses it on removal', (_name, file, original, command) => {
    const dir = worker({ [file]: original });
    expect(wireProbes(dir, 'generic').changed).toContain(file);
    expect(wranglerBuildCommand(dir)).toBe(command);
    // The rest of the config is untouched.
    if (file.endsWith('.toml')) expect(text(dir, file)).toContain('main = "src/index.ts"');
    else if (file.endsWith('.jsonc')) expect(text(dir, file)).toContain('// the Worker');
    else expect(JSON.parse(text(dir, file))).toEqual({ ...JSON.parse(original), build: { command } });
    const wired = text(dir, file);
    expect(wireProbes(dir, 'generic').changed).not.toContain(file);
    expect(text(dir, file)).toBe(wired);
    // An environment with a build of its own runs that one there: not a ✓.
    expect(probeChecks(dir, false)).toContainEqual(expect.objectContaining({ label: `\`wrangler deploy\` bundles instrumented dependencies (${file})`, ok: !original.includes('"env"') }));

    expect(unwireProbes(dir).changed).toContain(file);
    expect(wranglerBuildCommand(dir)).toBe(command === STEP ? null : command.slice(STEP.length + 4));
    // Removal takes out the entry it would have added: a `"build": {}` that was there before goes with it.
    if (original.includes('"build": {}')) expect(JSON.parse(text(dir, file))).toEqual({ name: 'app', main: 'src/index.ts' });
    else expect(text(dir, file)).toBe(original);
  });

  it('keeps the double quotes of the step as they are in a TOML literal string, and escapes them in a basic one', () => {
    const literal = worker({ 'wrangler.toml': 'name = "app"\nmain = "src/index.ts"\n' });
    wireProbes(literal, 'generic');
    expect(text(literal, 'wrangler.toml')).toContain(`command = '${STEP}'`);
    expect(STEP).toContain('--include "profile:advisories,profile:hono"');
    const basic = worker({ 'wrangler.toml': "name = \"app\"\nmain = \"src/index.ts\"\n[build]\ncommand = \"npm run codegen\"\n" });
    wireProbes(basic, 'generic');
    expect(text(basic, 'wrangler.toml')).toContain(`command = ${JSON.stringify(`${STEP} && npm run codegen`)}`);
  });

  it('leaves alone a multi-line TOML build command, and says what to add', () => {
    const original = 'name = "app"\nmain = "src/index.ts"\n[build]\ncommand = \"\"\"\nnpm run codegen\n\"\"\"\n';
    const dir = worker({ 'wrangler.toml': original });
    const wired = wireProbes(dir, 'generic');
    expect(wired.changed).not.toContain('wrangler.toml');
    expect(text(dir, 'wrangler.toml')).toBe(original);
    expect(wired.hint).toContain('wrangler.toml has a build command this cannot edit safely');
  });

  it.each([
    ['a dotted build.command', 'name = "app"\nmain = "src/index.ts"\nbuild.command = "npm run codegen"\n\n[vars]\nA = "1"\n'],
    ['an inline build table', 'name = "app"\nmain = "src/index.ts"\nbuild = { command = "npm run codegen" }\n\n[vars]\nA = "1"\n'],
  ])('leaves alone a wrangler.toml whose build is %s before the first table, says what to add, and reads it', (_name, original) => {
    const dir = worker({ 'wrangler.toml': original });
    const wired = wireProbes(dir, 'generic');
    expect(wired.changed).not.toContain('wrangler.toml');
    expect(text(dir, 'wrangler.toml')).toBe(original);
    expect(wired.hint).toContain('wrangler.toml has a build command this cannot edit safely');
    expect(wranglerBuildCommand(dir)).toContain('npm run codegen');
    // Added there by hand, the step is found by --check and left alone by a second run.
    const byHand = original.replace('"npm run codegen"', `'${STEP} && npm run codegen'`);
    writeFileSync(join(dir, 'wrangler.toml'), byHand);
    expect(wireProbes(dir, 'generic').changed).not.toContain('wrangler.toml');
    expect(probeChecks(dir, false)).toContainEqual(expect.objectContaining({ label: '`wrangler deploy` bundles instrumented dependencies (wrangler.toml)', ok: true }));
    // Removal leaves it too, and says so.
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
    try {
      expect(unwireProbes(dir).changed).not.toContain('wrangler.toml');
    } finally {
      spy.mockRestore();
    }
    expect(text(dir, 'wrangler.toml')).toBe(byHand);
    expect(logs.join('\n')).toContain('from the build command in wrangler.toml by hand');
  });

  it('says what to remove by hand from a multi-line TOML build command', () => {
    const original = `name = "app"\nmain = "src/index.ts"\n[build]\ncommand = \"\"\"\n${STEP} && npm run codegen\n\"\"\"\n`;
    const dir = worker({ 'wrangler.toml': original });
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
    try {
      expect(unwireProbes(dir).changed).not.toContain('wrangler.toml');
    } finally {
      spy.mockRestore();
    }
    expect(text(dir, 'wrangler.toml')).toBe(original);
    expect(logs.join('\n')).toContain('from the build command in wrangler.toml by hand');
  });

  it('leaves a wrangler config with no Worker (no main) alone', () => {
    const dir = worker({ 'wrangler.toml': 'name = "app"\npages_build_output_dir = "dist"\n' });
    expect(wireProbes(dir, 'generic').changed).not.toContain('wrangler.toml');
    expect(probeChecks(dir, false).some((c) => c.label.startsWith('`wrangler deploy`'))).toBe(false);
  });

  it('is a deploy gap under --check where neither the build command nor node_modules carries probes', () => {
    const dir = worker({ 'wrangler.toml': 'name = "app"\nmain = "src/index.ts"\n' });
    wireProbes(dir, 'generic');
    writeFileSync(join(dir, 'wrangler.toml'), 'name = "app"\nmain = "src/index.ts"\n');
    const gap = probeChecks(dir, false).find((c) => c.label === '`wrangler deploy` bundles instrumented dependencies (wrangler.toml)');
    expect(gap).toMatchObject({ ok: false, deploy: true, hint: expect.stringContaining('put `npx --offline @patchstack/connect probes instrument --include "') });
    // node_modules instrumented now is enough for a deploy from here.
    expect(probeChecks(dir, true)).toContainEqual(expect.objectContaining({ label: '`wrangler deploy` bundles instrumented dependencies (wrangler.toml)', ok: true }));
  });

  it.skipIf(!existsSync(cli))('fails protect --check --strict for a Worker without the step, and passes once protect adds it', () => {
    const dir = worker({ 'wrangler.toml': 'name = "app"\nmain = "src/index.ts"\ncompatibility_date = "2026-01-01"\n', 'src/index.ts': "import { Hono } from 'hono';\nconst app = new Hono();\napp.get('/', (c) => c.text('ok'));\nexport default app;\n" });
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, 'protect', ...args], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: dir, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off' },
    });
    // The generic guard is left to wire by hand (exit 1); the build command gets the step either way.
    expect(run().status).toBe(1);
    expect(wranglerBuildCommand(dir)).toContain('probes instrument');
    const wired = run('--check', '--strict');
    expect(wired.stdout).toContain('✓ `wrangler deploy` bundles instrumented dependencies (wrangler.toml)');
    writeFileSync(join(dir, 'wrangler.toml'), 'name = "app"\nmain = "src/index.ts"\ncompatibility_date = "2026-01-01"\n');
    const strict = run('--check', '--strict');
    expect(strict.stdout).toContain('✗ `wrangler deploy` bundles instrumented dependencies (wrangler.toml)');
    expect(strict.status).toBe(1);
    expect(run('--check').stdout).toContain('✗ `wrangler deploy` bundles');
  }, 60_000);

  it('leaves a wrangler.toml that links to a file outside the project unedited, and says what to add', () => {
    const outside = mkdtempSync(join(tmpdir(), 'ps-wrangler-outside-'));
    dirs.push(outside);
    const shared = 'name = "app"\nmain = "src/index.ts"\n';
    writeFileSync(join(outside, 'wrangler.toml'), shared);
    const dir = worker({});
    symlinkSync(join(outside, 'wrangler.toml'), join(dir, 'wrangler.toml'));
    const wired = wireProbes(dir, 'generic');
    expect(readFileSync(join(outside, 'wrangler.toml'), 'utf8')).toBe(shared);
    expect(wired.changed).not.toContain('wrangler.toml');
    expect(wired.hint).toContain('wrangler.toml has a build command this cannot edit safely');
  });

  it.each([
    ['an environment with its own build', 'wrangler.toml', `name = "app"\nmain = "src/index.ts"\n\n[build]\ncommand = '${STEP}'\n\n[env.production.build]\ncommand = "npm run build:prod"\n`],
    ['a build run in another folder', 'wrangler.toml', `name = "app"\nmain = "src/index.ts"\n\n[build]\ncommand = '${STEP}'\ncwd = "worker"\n`],
    ['an environment with its own build, in JSON', 'wrangler.json', JSON.stringify({ name: 'app', main: 'src/index.ts', build: { command: STEP }, env: { production: { build: { command: 'npm run build:prod' } } } }, null, 2)],
  ])('is a ? under --check, not a ✓, for %s', (_name, file, config) => {
    const dir = worker({ [file]: config });
    wireProbes(dir, 'generic');
    expect(text(dir, file)).toBe(config);
    const line = probeChecks(dir, false).find((c) => c.label === `\`wrangler deploy\` bundles instrumented dependencies (${file})`);
    expect(line).toMatchObject({ ok: false, deploy: true, unverifiable: true });
    // node_modules instrumented now is still a pass for a deploy from here.
    expect(probeChecks(dir, true)).toContainEqual(expect.objectContaining({ label: `\`wrangler deploy\` bundles instrumented dependencies (${file})`, ok: true }));
  });
});
