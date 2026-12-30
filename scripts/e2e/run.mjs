// The weekly end-to-end run: one app on the latest release of its framework, with the published Connect.
//
//   node scripts/e2e/run.mjs <app> [connect spec, default @patchstack/connect@latest]
//
// A connect spec of `local` packs this checkout (`npm pack`, which builds it) and installs that instead.
//
// It writes the app (scripts/e2e/apps.mjs), installs it, runs `protect`, builds and starts it, and checks:
// `protect --check` passes; the probe self-test the guard logs at startup says `working` (skipped, and
// said, for a Connect release without one); a probe rule served by a local rules service blocks the
// request it targets while an ordinary request passes; and the browser output carries no probes. The
// app talks to nothing but 127.0.0.1: the rules service, the manifest endpoint and telemetry are local or
// off. Apps with `bodyChecks` (NestJS) also check what reaches the controller when the guard runs ahead of
// the body parser: a JSON body, a nested form, a 3 MB JSON body whole, and a request rule that blocks a JSON
// and a form body. Prints one JSON line with every result and exits 1 when any check failed.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { apps } from './apps.mjs';
import { filesWithProbes, ruleActive, selfTestFromLog, startRulesService } from './lib.mjs';

const [name, connectArg = '@patchstack/connect@latest'] = process.argv.slice(2);
const app = apps[name];
if (!app) {
  console.error(`usage: node scripts/e2e/run.mjs <${Object.keys(apps).join('|')}> [connect spec]`);
  process.exit(2);
}

const SITE = '7e57e57e-0000-4000-8000-0000000000e2';
const KEY = 'e2e-local-secret-4242';
const RULE = {
  id: 'e2e-lodash-merge',
  kind: 'probe',
  probe: { package: 'lodash.merge', versions: '< 4.6.2', file: 'index.js', function: 'baseMerge' },
  check: { on: 'arg:1.**', type: 'deniedKeys', value: ['__proto__', 'prototype'] },
  action: 'block',
  mode: 'block',
};

// A request rule, served by the local rules service, for the body checks.
const FIREWALL_RULE = {
  id: 'e2e-body-title',
  title: 'end-to-end body rule',
  rule_v2: [{ parameter: 'post.title', match: { type: 'contains', value: 'e2e-block-me' } }],
};

// `local`: this checkout, packed.
let connect = connectArg;
if (connectArg === 'local') {
  const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const packDir = mkdtempSync(join(tmpdir(), 'connect-e2e-pack-'));
  const packed = spawnSync('npm', ['pack', '--json', '--pack-destination', packDir], { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (packed.status !== 0) {
    console.error(`npm pack failed:\n${`${packed.stdout}${packed.stderr}`.slice(-4000)}`);
    process.exit(2);
  }
  connect = join(packDir, JSON.parse(packed.stdout.slice(packed.stdout.indexOf('['))).at(-1).filename);
}

const freePort = () => new Promise((resolve) => {
  const server = createServer();
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

const results = { app: name, connect };
const fail = (key, value) => {
  results[key] = value;
  results.failed = [...(results.failed ?? []), key];
};

const rules = await startRulesService({ siteUuid: SITE, key: KEY });
const port = await freePort();
const base = `http://127.0.0.1:${rules.port}`;
const env = {
  ...process.env,
  PATCHSTACK_ENDPOINT: `${base}/monitor/pulse/manifest`,
  PATCHSTACK_PULSE_RULES_URL: `${base}/monitor/pulse`,
  PATCHSTACK_API_BASE: base,
  PATCHSTACK_SITE_UUID: SITE,
  PATCHSTACK_API_KEY: KEY,
  PATCHSTACK_TELEMETRY: 'off',
  PATCHSTACK_ENVIRONMENT: 'sandbox',
  PATCHSTACK_RULES_REFRESH_SECONDS: '5',
  PATCHSTACK_PROBES_LOG: '1',
  NEXT_TELEMETRY_DISABLED: '1',
  ASTRO_TELEMETRY_DISABLED: '1',
  NUXT_TELEMETRY_DISABLED: '1',
  PORT: String(port),
  HOST: '127.0.0.1',
  HOSTNAME: '127.0.0.1',
  NITRO_HOST: '127.0.0.1',
  NITRO_PORT: String(port),
};

const dir = mkdtempSync(join(tmpdir(), `connect-e2e-${name}-`));
const run = (command, args, { allowFail = false } = {}) => {
  const out = spawnSync(command, args, { cwd: dir, env, encoding: 'utf8', timeout: 600_000, maxBuffer: 64 * 1024 * 1024 });
  const text = `${out.stdout ?? ''}${out.stderr ?? ''}`;
  if (out.status !== 0 && !allowFail) throw Object.assign(new Error(`${command} ${args.join(' ')} exited ${out.status}`), { output: text.slice(-4000) });
  return { status: out.status, text };
};
let server;
let log = '';

try {
  // The app.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `e2e-${name}`, version: '1.0.0', private: true, ...app.manifest }, null, 2));
  for (const [file, text] of Object.entries(app.files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  run('npm', ['install', '--no-audit', '--no-fund', ...app.dependencies, connect]);
  results.versions = Object.fromEntries(
    app.dependencies.map((spec) => spec.replace(/(?<=.)@.*$/, '')).concat('@patchstack/connect').map((pkg) => {
      try {
        return [pkg, JSON.parse(readFileSync(join(dir, 'node_modules', pkg, 'package.json'), 'utf8')).version];
      } catch {
        return [pkg, null];
      }
    }),
  );

  // protect, and the lines it prints to add by hand where it does not wire the guard itself.
  // Where it does not wire the guard itself, protect lists the steps and exits 1; they are done below.
  const protect = run('npx', ['--no-install', 'patchstack-connect', 'protect'], { allowFail: Boolean(app.guard) });
  if (protect.status !== 0 && !(app.guard && protect.status === 1)) throw Object.assign(new Error('protect failed'), { output: protect.text.slice(-4000) });
  results.protect = 'ok';
  if (app.guard) {
    const guard = ['patchstack/guard.js', 'src/patchstack/guard.js', 'patchstack/guard.ts', 'src/patchstack/guard.ts'].find((file) => existsSync(join(dir, file)));
    if (!guard) throw Object.assign(new Error('protect scaffolded no guard'), { output: protect.text.slice(-4000) });
    const entry = Object.keys(app.files).find((file) => app.files[file].includes('/*GUARD_IMPORT*/'));
    const source = readFileSync(join(dir, entry), 'utf8')
      .replace('/*GUARD_IMPORT*/', `import { ${app.guard.name} } from './${guard.replace(/\.ts$/, '.js')}';`)
      .replace('/*GUARD_USE*/', app.guard.use ?? '')
      .replace('/*GUARD_FETCH*/', app.guard.fetch ?? '');
    writeFileSync(join(dir, entry), source);
  }

  // The install and build, as a deploy runs them: postinstall and the build script `protect` wired.
  run('npm', ['install', '--no-audit', '--no-fund']);
  if (app.manifest.scripts.build) run('npm', ['run', 'build']);
  const check = run('npx', ['--no-install', 'patchstack-connect', 'protect', '--check'], { allowFail: true });
  if (check.status === 0) results.check = 'ok';
  else fail('check', check.text.slice(-2000));

  // Start it, with the rule not yet served.
  const [command, ...args] = app.start.map((part) => part.replace('$PORT', String(port)));
  server = spawn(command, args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  server.stdout.on('data', (chunk) => { log += chunk; });
  server.stderr.on('data', (chunk) => { log += chunk; });
  const url = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 120 && !up; i++) {
    up = await fetch(`${url}/`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false);
    if (!up) await delay(1000);
  }
  if (!up) throw Object.assign(new Error('the app did not start'), { output: log.slice(-4000) });
  results.started = 'ok';

  // The self-test the guard runs once at startup.
  await delay(2000);
  const selfTest = selfTestFromLog(log);
  if (selfTest === null) results.selfTest = 'skipped: self-test not available in this version';
  else if (selfTest === 'working') results.selfTest = 'working';
  else fail('selfTest', selfTest);

  // The probe rule: served, picked up, then the request it targets is blocked and an ordinary one is not.
  // Body parsers refuse `__proto__` and `constructor` keys themselves (Fastify's, Nitro's), so the
  // targeted body holds a `prototype` key, which every parser passes on and the rule denies in the merge.
  const targetedBody = { settings: { prototype: { psE2ePolluted: 1 } } };
  const post = async (body) => {
    try {
      const response = await fetch(`${url}/api/merge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
      const text = await response.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status: response.status, json };
    } catch (err) {
      return { status: 'error', json: String(err) };
    }
  };
  // Before the rule is served the targeted request goes through: the block below is the rule's.
  const before = await post(targetedBody);
  if (before.status === 200) results.beforeRule = 'ok';
  else fail('beforeRule', before);
  const version = rules.set([RULE]);
  // Ready when the guard reports the rule active, or when the targeted request is already blocked: a guard
  // that fetches its rules apart from the one that reports (Next.js's request guard) blocks before the
  // report says so.
  let blocked = null;
  for (let i = 0; i < 60 && blocked === null; i++) {
    // Any request lets the guard refresh its rules.
    await fetch(`${url}/`, { signal: AbortSignal.timeout(5000) }).catch(() => {});
    if (ruleActive(rules.polls(), version, RULE.id)) break;
    if (i % 3 === 2) {
      const tried = await post(targetedBody);
      if (tried.status === 403) blocked = tried;
    }
    await delay(1000);
  }
  results.ruleReportedActive = ruleActive(rules.polls(), version, RULE.id);
  const normal = await post({ a: { b: 1 } });
  if (normal.status === 200 && normal.json?.polluted === false) results.normalRequest = 'ok';
  else fail('normalRequest', normal);
  const targeted = blocked ?? await post(targetedBody);
  if (targeted.status === 403) results.ruleBlocks = 'ok';
  else fail('ruleBlocks', targeted);

  if (app.bodyChecks) await bodyChecks(url);

  // The browser output carries the original files.
  const leaked = app.browser.flatMap((out) => filesWithProbes(join(dir, out)).map((file) => `${out}/${file}`));
  if (app.browser.length === 0) results.browserClean = 'n/a';
  else if (leaked.length === 0) results.browserClean = 'ok';
  else fail('browserClean', leaked);
  // Nothing went anywhere but the local rules service.
  results.localRequests = rules.other().length;
} catch (err) {
  fail('error', { message: err.message, output: err.output ?? log.slice(-4000) });
} finally {
  if (server?.pid) {
    try { process.kill(-server.pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  await rules.close();
  if (process.env.E2E_KEEP !== '1') rmSync(dir, { recursive: true, force: true });
}

/**
 * What reaches the controller with the guard ahead of the body parser: the body as the parser gives it,
 * whole past the guard's 1 MiB limit, and a request rule that blocks on a JSON and on a form body.
 */
async function bodyChecks(url) {
  const echo = async (body, type) => {
    try {
      const response = await fetch(`${url}/api/echo`, { method: 'POST', headers: { 'content-type': type }, body, signal: AbortSignal.timeout(30000) });
      const text = await response.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status: response.status, json: json ?? text.slice(0, 300) };
    } catch (err) {
      return { status: 'error', json: String(err) };
    }
  };
  const brief = (answer) => ({ status: answer.status, body: answer.json?.body ?? answer.json, length: answer.json?.length });

  const json = await echo(JSON.stringify({ title: 'ok', n: 1 }), 'application/json');
  if (json.status === 200 && json.json?.body?.title === 'ok' && json.json.body.n === 1) results.jsonBody = 'ok';
  else fail('jsonBody', brief(json));

  const form = await echo('title=ok&a[b]=c', 'application/x-www-form-urlencoded');
  if (form.status === 200 && form.json?.body?.title === 'ok' && form.json.body.a?.b === 'c') results.formBody = 'ok';
  else fail('formBody', brief(form));

  const large = JSON.stringify({ title: 'ok', pad: 'x'.repeat(3 * 1024 * 1024) });
  const sha256 = createHash('sha256').update(large).digest('hex');
  const big = await echo(large, 'application/json');
  if (big.status === 200 && big.json?.length === large.length && big.json.sha256 === sha256) results.largeBody = 'ok';
  else fail('largeBody', { status: big.status, length: big.json?.length, expected: large.length, sha256Matches: big.json?.sha256 === sha256 });

  // The rule served, then picked up at a later refresh: until it is, the request it targets still passes.
  rules.setFirewall([FIREWALL_RULE]);
  let blockedJson = null;
  for (let i = 0; i < 60 && blockedJson?.status !== 403; i++) {
    blockedJson = await echo(JSON.stringify({ title: 'e2e-block-me' }), 'application/json');
    if (blockedJson.status !== 403) await delay(1000);
  }
  if (blockedJson.status === 403) results.ruleBlocksJson = 'ok';
  else fail('ruleBlocksJson', brief(blockedJson));
  const blockedForm = await echo('title=e2e-block-me&a[b]=c', 'application/x-www-form-urlencoded');
  if (blockedForm.status === 403) results.ruleBlocksForm = 'ok';
  else fail('ruleBlocksForm', brief(blockedForm));
  const after = await echo(JSON.stringify({ title: 'ok', n: 2 }), 'application/json');
  if (after.status === 200 && after.json?.body?.n === 2) results.afterRule = 'ok';
  else fail('afterRule', brief(after));
}

console.log(JSON.stringify(results));
process.exit(results.failed ? 1 : 0);
