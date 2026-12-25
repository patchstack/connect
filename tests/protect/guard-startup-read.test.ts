import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
import { transformProbes } from '../../src/probes/transform.js';

// A cold start of every generated Express, Fastify and generic guard, in each format it is written in, with
// the rules source out of reach. The probe rules a guard applies as its module loads are the ones its
// protection would hold: a switch kept beside the cached rules holds after a restart, a cache fetched for
// another site is not read, and the site's hostnames kept with the rules are set before any rule applies.
// Each start runs in a process of its own against the built package, and what it applied is read in the same
// turn the guard loaded, before its protection exists.

const root = fileURLToPath(new URL('../../', import.meta.url));
const dist = join(root, 'dist');
const TEMPLATES = join(root, 'src', 'protect', 'templates');
const SITE = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const URL_ARG = 'https://app.example/next';

/** A patch rule that upper-cases a URL on the site's own hosts: it changes a call only where `$site.hosts` resolves. */
const patchRule = (id: string) => ({
  id,
  kind: 'probe',
  probe: { package: 'startlib', function: 'exports.build' },
  check: { on: 'arg:0', type: 'hostIn', ref: '$site.hosts' },
  action: 'patch',
  mode: 'block',
  patch: [{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'upper' }] }],
});
const bundle = (rule: string, extra: Record<string, unknown> = {}) => ({ firewall: [], whitelists: [], whitelist_keys: {}, probes: [patchRule(rule)], ...extra });
const envelope = (source: string, rules: unknown, probeState?: unknown) => ({
  bundle: rules, etag: '"E1"', variant: null, fetchedAt: 1_700_000_000_000, buildId: null, matchedBuildId: null, source,
  ...(probeState ? { probeState } : {}),
});

const SCENARIOS = {
  // The rules fetched last, and the switch accepted since with an update refused for its request rules.
  switchedOff: envelope(`site:${SITE}@`, bundle('C1', { site: { hosts: ['app.example'] } }), { delivered: { probes_off: true }, at: 1_700_000_100_000 }),
  // Fetched for another site sharing the folder.
  otherSite: envelope(`site:${OTHER}@`, bundle('C1', { site: { hosts: ['app.example'] } })),
  // Fetched for this site, with its hostnames.
  site: envelope(`site:${SITE}@`, bundle('C1', { site: { hosts: ['app.example'] } })),
  // The same, without them: the check cannot resolve, so the call is unchanged.
  noSite: envelope(`site:${SITE}@`, bundle('C1')),
} as const;

const GUARDS = ['express-guard', 'fastify-plugin', 'generic-guard'].flatMap((name) => ['cjs', 'js', 'ts'].map((ext) => `${name}.${ext}`));

let base = '';
let lib = '';

beforeAll(() => {
  expect(existsSync(join(dist, 'protect.js')) && existsSync(join(dist, 'protect.cjs')), 'run `npm run build` first').toBe(true);
  base = mkdtempSync(join(tmpdir(), 'ps-guard-startup-'));
  const out = transformProbes('exports.build = function build(url) { return { url }; };', {
    file: '/app/node_modules/startlib/index.js',
    package: { name: 'startlib', version: '1.0.0', dir: '/app/node_modules/startlib' },
    prelude: 'inline',
    trivialFunctions: true,
  });
  if (!out) throw new Error('nothing instrumented');
  lib = out.code;
});

afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true });
});

/** Start the guard in a fresh process, offline, with `cache` as its rule cache; what it applied as it loaded. */
function coldStart(name: string, scenario: keyof typeof SCENARIOS): { rules: string[]; url: string } {
  const commonjs = name.endsWith('.cjs');
  const dir = join(base, `${name}-${scenario}`);
  mkdirSync(join(dir, '.patchstack'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: commonjs ? 'commonjs' : 'module' }));
  writeFileSync(join(dir, 'startlib.cjs'), lib);
  // The bundled rules hold a rule of their own, so which rules applied says which source was read.
  const fallback = JSON.stringify(bundle('F1'));
  writeFileSync(join(dir, 'rules.json'), fallback);
  writeFileSync(join(dir, 'rules-stub.mjs'), `export default ${fallback};\n`);
  writeFileSync(join(dir, '.patchstack', 'patchstack-rules.json'), JSON.stringify(SCENARIOS[scenario]));

  const protect = join(dist, commonjs ? 'protect.cjs' : 'protect.js');
  let source = readFileSync(join(TEMPLATES, name), 'utf8')
    .replace('"@patchstack/connect/protect"', JSON.stringify(protect))
    .replace('"__PATCHSTACK_SITE_UUID__"', JSON.stringify(SITE))
    .replace(/from "\.\/rules\.json"/, 'from "./rules-stub.mjs"');
  if (name.endsWith('.ts')) source = transformSync(source, { loader: 'ts', format: 'esm' }).code;
  const guard = commonjs ? 'guard.cjs' : 'guard.mjs';
  writeFileSync(join(dir, guard), source);

  // The rules source cannot be reached. Read in the turn the guard loaded: static imports evaluate in order
  // with nothing awaited between them, so the protection the guard starts building has not run yet.
  const observe = (requireLib: string) => `
const app = ${requireLib};
const status = probeStatus();
console.log(JSON.stringify({ rules: (status?.rules ?? []).map((r) => r.id + ':' + r.mode), url: app.build(${JSON.stringify(URL_ARG)}).url }));
process.exit(0);
`;
  if (commonjs) {
    writeFileSync(join(dir, 'main.cjs'), `globalThis.fetch = async () => { throw new Error('offline'); };
require('./guard.cjs');
const { probeStatus } = require(${JSON.stringify(protect)});
${observe("require('./startlib.cjs')")}`);
  } else {
    writeFileSync(join(dir, 'offline.mjs'), `globalThis.fetch = async () => { throw new Error('offline'); };\n`);
    writeFileSync(join(dir, 'main.mjs'), `import './offline.mjs';
import './guard.mjs';
import { probeStatus } from ${JSON.stringify(protect)};
import { createRequire } from 'node:module';
${observe("createRequire(import.meta.url)('./startlib.cjs')")}`);
  }
  const env: Record<string, string> = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'SYSTEMROOT']) if (process.env[key] !== undefined) env[key] = process.env[key]!;
  const stdout = execFileSync(process.execPath, [join(dir, commonjs ? 'main.cjs' : 'main.mjs')], {
    cwd: dir,
    env: { ...env, PATCHSTACK_TELEMETRY: 'off' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
  return JSON.parse(stdout.trim().split('\n').pop()!);
}

describe.each(GUARDS)('%s, started without the rules source', (name) => {
  it('applies no probe rule after an offline restart that follows a probes_off switch', () => {
    expect(coldStart(name, 'switchedOff')).toEqual({ rules: [], url: URL_ARG });
  });

  it('ignores a cache fetched for another site and holds its bundled rules, reporting only', () => {
    expect(coldStart(name, 'otherSite')).toEqual({ rules: ['F1:monitor'], url: URL_ARG });
  });

  it("resolves $site.hosts at startup from the site kept with the cached rules", () => {
    expect(coldStart(name, 'site')).toEqual({ rules: ['C1:block'], url: URL_ARG.toUpperCase() });
    expect(coldStart(name, 'noSite')).toEqual({ rules: ['C1:block'], url: URL_ARG });
  });
});
