import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';
import { transformProbes } from '../../src/probes/transform.js';

// The generic guard's `protectFetch` is what Bun.serve, Deno.serve and a Worker's fetch are wired with. The
// handler it wraps runs as a probe request, so a probe rule that blocks in a dependency it calls answers
// 403, after an await too, rather than only being reported.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LIB = transformProbes('exports.parse = function parse(s) { return s; };', {
  file: '/app/node_modules/genericlib/index.js',
  package: { name: 'genericlib', version: '1.0.0', dir: '/app/node_modules/genericlib' },
  prelude: 'inline',
  trivialFunctions: true,
})!.code;

const RULES = JSON.stringify({
  firewall: [], whitelists: [], whitelist_keys: {},
  probes: [{ id: 'P1', kind: 'probe', probe: { package: 'genericlib', function: 'exports.parse' },
    check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block' }],
});

describe.each(['generic-guard.js', 'generic-guard.ts'])('%s protectFetch', (name) => {
  it('runs the handler as a probe request, so a probe rule blocks in it after an await', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ps-generic-probes-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(dir, 'lib.cjs'), LIB);
    writeFileSync(join(dir, 'rules.json'), RULES);
    writeFileSync(join(dir, 'rules-stub.mjs'), `export default ${RULES};\n`);
    const runtime = new URL('../../src/protect/runtime.js', import.meta.url).href;
    const sentinel = new URL('../../src/protect/verify-sentinel.js', import.meta.url).href;
    writeFileSync(join(dir, 'protect.mjs'), `export { createProtection, startGuardProbeRules } from ${JSON.stringify(runtime)};\nexport { sentinelAnswer, VERIFY_HEADER } from ${JSON.stringify(sentinel)};\n`);
    let source = readFileSync(new URL(`../../src/protect/templates/${name}`, import.meta.url), 'utf8')
      .replace('"@patchstack/connect/protect"', '"./protect.mjs"')
      .replace(/from "\.\/rules\.json"/, 'from "./rules-stub.mjs"');
    if (name.endsWith('.ts')) source = transformSync(source, { loader: 'ts', format: 'esm' }).code;
    writeFileSync(join(dir, 'guard.mjs'), source);
    const lib = (await import(pathToFileURL(join(dir, 'lib.cjs')).href)).default;
    const guard = await import(pathToFileURL(join(dir, 'guard.mjs')).href);
    const fetch = guard.protectFetch(async (request: Request) => new Response(lib.parse(await request.text())));
    const post = (body: string) => fetch(new Request('https://app.example/parse', { method: 'POST', body }));
    const fine = await post('fine');
    expect(await fine.text()).toBe('fine');
    expect((await post('too long')).status).toBe(403);
    (await guard.getProtection()).stop();
  });
});
