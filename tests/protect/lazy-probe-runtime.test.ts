import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformProbes } from '../../src/probes/transform.js';

// The dormant-probe runtime is loaded only when it is used. A guard with no instrumented code and no probe
// rules never evaluates it; probe rules that arrive later, or instrumented code present when the guard is
// built, load it, and it then works as before. Probe rules alone, with no instrumented code to run them,
// load only their validator. Each case runs in a process of its own, against the built artifacts, and lists
// the files Node loaded: a file holding the probe runtime's code (or the validator's) that loaded is the
// runtime (or the validator) having been loaded.

const root = fileURLToPath(new URL('../../', import.meta.url));
const dist = join(root, 'dist');
// Defined only by the probe runtime (`src/protect/probes/runtime.js`), and by the validator (`rules.js`).
const RUNTIME_MARK = 'PROBE_RUNTIME_VERSION = ';
const VALIDATOR_MARK = 'function validateProbeRules(';
// Defined only by the code that links a protection to the probe runtime (`link-protection.js`), which loads
// with the runtime.
const LINK_MARK = 'function linkProbes(';

let dir = '';

const blockRule = {
  id: 'P1',
  kind: 'probe',
  probe: { package: 'lib', function: 'exports.parse' },
  check: { on: 'arg:0', type: 'maxLength', value: 5 },
  action: 'block',
  mode: 'block',
};
const patchRule = {
  id: 'S1',
  kind: 'probe',
  probe: { package: 'startlib', function: 'exports.build' },
  check: { on: 'arg:0', type: 'regex', value: '/^x/' },
  action: 'patch',
  mode: 'block',
  patch: [{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'upper' }] }],
};

/** A dependency as a build would leave it instrumented, as a CommonJS file. */
function writeInstrumented(name: string, source: string, fn: string): void {
  const out = transformProbes(source, {
    file: `/app/node_modules/${name}/index.js`,
    package: { name, version: '1.0.0', dir: `/app/node_modules/${name}` },
    prelude: 'inline',
    trivialFunctions: true,
  });
  if (!out) throw new Error(`nothing instrumented in ${name}`);
  expect(out.code).toContain(fn);
  writeFileSync(join(dir, `${name}.cjs`), out.code);
}

const DRIVER = `
import { register, createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const [artifact, scenario, dir, blockRule, patchRule] = [process.argv[2], process.argv[3], process.argv[4], JSON.parse(process.argv[5]), JSON.parse(process.argv[6])];
register(new URL('./hooks.mjs', import.meta.url));
const require = createRequire(import.meta.url);
const loadedWith = (mark) => [...new Set(readFileSync(process.env.PS_LOAD_LOG, 'utf8').split('\\n').filter(Boolean))]
  .filter((url) => url.startsWith('file:') && url.includes('/dist/'))
  .filter((url) => readFileSync(new URL(url), 'utf8').includes(mark))
  .map((url) => url.slice(url.lastIndexOf('/') + 1));
const probeFiles = () => ({ runtime: loadedWith(${JSON.stringify(RUNTIME_MARK)}), validator: loadedWith(${JSON.stringify(VALIDATOR_MARK)}).length > 0 });
const request = (protection, fn) => protection.fetch(async () => new Response(String(fn())))(new Request('https://app.test/upload', { method: 'POST' }));
const out = {};
if (scenario === 'idle') {
  const { createProtection } = await import(artifact);
  const protection = await createProtection({ rules: { firewall: [] }, mode: 'block' });
  out.status = (await request(protection, () => 'ok')).status;
  out.probeStatus = protection.probeStatus();
  await protection.stop();
  out.after = probeFiles();
} else if (scenario === 'later') {
  const { createProtection } = await import(artifact);
  const served = [{ firewall: [] }, { firewall: [], probes: [blockRule] }];
  let n = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    const body = JSON.stringify(served[Math.min(n, served.length - 1)]);
    n++;
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json', etag: '"' + n + '"' } });
  };
  const protection = await createProtection({
    siteUuid: '11111111-2222-4333-8444-555555555555', pulseAuth: 'the-secret-987', pulseRulesUrl: 'https://x.test/monitor/pulse',
    ruleFetchImpl: fetchImpl, fetchImpl, reportDetections: false, cacheDir: dir + '/cache', mode: 'block', refreshMs: 3_600_000,
  });
  out.before = probeFiles();
  await protection.refresh();
  out.afterRules = probeFiles();
  const lib = require(dir + '/lib.cjs');
  await protection.refresh();
  out.afterLink = probeFiles();
  out.rules = protection.probeStatus()?.rules.map((r) => r.id);
  out.status = (await request(protection, () => lib.parse('too long'))).status;
  out.allowed = (await request(protection, () => lib.parse('ok'))).status;
  await protection.stop();
} else if (scenario === 'present') {
  const lib = require(dir + '/lib.cjs');
  const { createProtection } = await import(artifact);
  out.before = probeFiles();
  const protection = await createProtection({ rules: { firewall: [], probes: [blockRule] }, mode: 'block' });
  out.after = probeFiles();
  out.rules = protection.probeStatus()?.rules.map((r) => r.id);
  out.status = (await request(protection, () => lib.parse('too long'))).status;
  await protection.stop();
} else if (scenario === 'startup') {
  const protect = artifact.endsWith('.cjs') ? require(artifact) : await import(artifact);
  out.applied = protect.startProbeRules({ firewall: [], probes: [patchRule] });
  // The application builds its object at once, in the same turn as the guard's module loaded.
  const startlib = require(dir + '/startlib.cjs');
  out.now = startlib.build('xkey').key;
  await new Promise((resolve) => setTimeout(resolve, 50));
  out.later = startlib.build('xkey').key;
}
console.log(JSON.stringify(out));
`;

const HOOKS = `
import { appendFileSync } from 'node:fs';
export async function load(url, context, next) {
  appendFileSync(process.env.PS_LOAD_LOG, url + '\\n');
  return next(url, context);
}
`;

function run(artifact: string, scenario: string): Record<string, any> {
  const log = join(dir, `${scenario}-${artifact.replace(/\W/g, '_')}.log`);
  writeFileSync(log, '');
  const stdout = execFileSync(
    process.execPath,
    [join(dir, 'driver.mjs'), join(dist, artifact), scenario, dir, JSON.stringify(blockRule), JSON.stringify(patchRule)],
    { cwd: dir, env: { ...process.env, PS_LOAD_LOG: log, PATCHSTACK_TELEMETRY: 'off', PATCHSTACK_PROBES: '', PATCHSTACK_MODE: '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return JSON.parse(stdout.trim().split('\n').pop()!);
}

describe('the probe runtime, loaded only when it is used', () => {
  beforeAll(() => {
    if (!existsSync(join(dist, 'protect-probes.js')) || !existsSync(join(dist, 'protect.edge.js'))) {
      // CI runs tests before the build; build what these cases run.
      execFileSync(process.execPath, [join(root, 'node_modules', 'tsup', 'dist', 'cli-default.js')], { cwd: root, stdio: 'ignore' });
      execFileSync(process.execPath, ['scripts/build-edge.mjs'], { cwd: root, stdio: 'ignore' });
    }
    dir = mkdtempSync(join(tmpdir(), 'ps-lazy-probes-'));
    writeFileSync(join(dir, 'driver.mjs'), DRIVER);
    writeFileSync(join(dir, 'hooks.mjs'), HOOKS);
    writeInstrumented('lib', 'exports.parse = function parse(s) { return s; };', 'parse');
    writeInstrumented('startlib', 'exports.build = function build(key) { return { key }; };', 'build');
  }, 180_000);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the probe runtime, its validator and the probe link out of the guard and its static chunks', () => {
    expect(readFileSync(join(dist, 'protect-probes.js'), 'utf8')).toContain(RUNTIME_MARK);
    for (const entry of ['protect.js', 'protect.edge.js']) {
      const text = readFileSync(join(dist, entry), 'utf8');
      for (const mark of [RUNTIME_MARK, VALIDATOR_MARK, LINK_MARK]) {
        expect(text).not.toContain(mark);
        for (const chunk of text.match(/^import[^;]*?from\s*"\.\/([^"]+)"/gm) ?? []) {
          const file = chunk.match(/"\.\/([^"]+)"/)![1]!;
          expect(readFileSync(join(dist, file), 'utf8')).not.toContain(mark);
        }
      }
    }
  });

  it('does not load it for a guard with no instrumented code and no probe rules', () => {
    const out = run('protect.js', 'idle');
    expect(out).toEqual({ status: 200, probeStatus: null, after: { runtime: [], validator: false } });
  }, 60_000);

  it('loads the validator when probe rules arrive later, and the runtime to run them once instrumented code loads', () => {
    const out = run('protect.js', 'later');
    expect(out.before).toEqual({ runtime: [], validator: false });
    // Validated as they arrive, and held: nothing runs them yet.
    expect(out.afterRules).toEqual({ runtime: [], validator: true });
    expect(out.afterLink).toEqual({ runtime: ['protect-probes.js'], validator: true });
    expect(out.rules).toEqual(['P1']);
    expect(out.status).toBe(403);
    expect(out.allowed).toBe(200);
  }, 60_000);

  it('loads it for instrumented code present when the guard is built, and blocks with it', () => {
    const out = run('protect.js', 'present');
    expect(out.before).toEqual({ runtime: [], validator: false });
    expect(out.after).toEqual({ runtime: ['protect-probes.js'], validator: true });
    expect(out.rules).toEqual(['P1']);
    expect(out.status).toBe(403);
  }, 60_000);

  it('applies the startup probe rules at once on Node, from the ES module and the CommonJS build', () => {
    for (const artifact of ['protect.js', 'protect.cjs']) {
      expect(run(artifact, 'startup')).toEqual({ applied: true, now: 'XKEY', later: 'XKEY' });
    }
  }, 60_000);

  it('applies them once the import lands where nothing can be loaded without waiting (the edge build)', () => {
    expect(run('protect.edge.js', 'startup')).toEqual({ applied: true, now: 'xkey', later: 'XKEY' });
  }, 60_000);
});
