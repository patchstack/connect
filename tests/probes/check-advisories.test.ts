import { describe, it, expect, beforeEach } from 'vitest';
import { runInThisContext } from 'node:vm';
import { generateKeyPairSync } from 'node:crypto';
import { transformProbes } from '../../src/probes/transform.js';
import { activateProbeRules, configureProbes, deactivateProbeRules, probeStatus, runInProbeRequest } from '../../src/protect/probes/runtime.js';
import { checkProblem, compileCheck } from '../../src/protect/probes/checks.js';
import { mergeSite } from '../../src/protect/probes/site.js';
import { resetProbeGlobals } from './helpers.js';

// Block rules for advisories whose fix compares two values, tests what kind of object a value is, counts
// the entries of a collection, compares with the site's own values, or keeps state across calls. Each
// case is the vulnerable function, simplified to the code the fix touched; the rule must block the input
// the fix rejects, let through what the fixed version accepts, and stay inconclusive (reported, never
// blocking) where a value it needs is not known.

interface Request {
  host?: string;
  forwardedHost?: string;
  trustProxy?: boolean;
}

interface Case {
  id: string;
  title: string;
  /** The probes the rules target, by function name, and the rules' checks. */
  rules: Array<{ fn: string; check: unknown }>;
  source: string;
  /** Runs one input as one request: what the module does with it. */
  call: (mod: any, input: any) => unknown;
  blocked: unknown[];
  allowed: unknown[];
  /** Inputs the rule cannot decide without the site's values. */
  inconclusive?: unknown[];
  site?: Parameters<typeof mergeSite>[0];
  request?: Request;
}

const smallKey = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey;
const largeKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey;

const form = (keys: string[]) => {
  const data = new FormData();
  for (const key of keys) data.append(key, '1');
  return data;
};

const cases: Case[] = [
  {
    id: 'GHSA-m99w',
    title: 'Next.js: a Server Action form with more action references than one action needs',
    rules: [{ fn: 'exports.decodeAction', check: { on: 'arg:0', type: 'count', value: 2, where: { on: 'item.key', type: 'startsWith', value: '$ACTION_REF_' } } }],
    source: `exports.decodeAction = function decodeAction(body) { let n = 0; for (const [k] of body) if (k.startsWith('$ACTION_REF_')) n++; return n; };`,
    call: (m, keys) => m.decodeAction(form(keys)),
    blocked: [['$ACTION_REF_1', '$ACTION_REF_2', '$ACTION_REF_3', 'a']],
    allowed: [['$ACTION_REF_1', '$ACTION_KEY', 'a'], ['$ACTION_REF_1', '$ACTION_REF_2']],
  },
  {
    id: 'GHSA-qm95',
    title: 'socket.io-parser: a placeholder number past the attachments sent',
    rules: [{ fn: 'exports.reconstruct', check: { any: [{ on: 'arg:0.num', type: 'greaterThanOrEqual', ref: 'arg:1.length' }, { on: 'arg:0.num', type: 'lessThan', value: 0 }] } }],
    source: `exports.reconstruct = function reconstruct(placeholder, buffers) { return buffers[placeholder.num] ?? null; };`,
    call: (m, [num, count]) => m.reconstruct({ _placeholder: true, num }, Array.from({ length: count }, (_, i) => `b${i}`)),
    blocked: [[2, 2], [-1, 2]],
    allowed: [[0, 2], [1, 2]],
  },
  {
    id: 'GHSA-w28w',
    title: '@prompty/core: a template member lookup reaching an inherited property',
    rules: [{ fn: 'exports.memberLookup', check: { all: [{ on: 'arg:1', type: 'typeof', value: 'object' }, { not: { on: 'arg:1', type: 'ownKeyOf', ref: 'arg:0' } }] } }],
    source: `exports.memberLookup = function memberLookup(obj, key) { const v = obj[key]; return typeof v === 'function' ? 'function' : v; };`,
    call: (m, key) => m.memberLookup({ name: 'n', items: [1] }, key),
    blocked: ['constructor', '__proto__', 'toString'],
    allowed: ['name', 'items'],
  },
  {
    id: 'GHSA-673q',
    title: 'Next.js: a cached value that claims to be a typed array but is not one',
    rules: [{ fn: 'exports.restore', check: { all: [{ on: 'arg:0', type: 'constructorName', value: ['Uint8Array', 'Int32Array', 'Float64Array'] }, { not: { on: 'arg:0', type: 'brand', value: 'TypedArray' } }] } }],
    source: `exports.restore = function restore(view) { return view.byteLength; };`,
    call: (m, kind) => m.restore(kind === 'real' ? new Uint8Array(4) : Object.create({ constructor: Uint8Array }, { byteLength: { value: 1e9 } })),
    blocked: ['shaped'],
    allowed: ['real'],
  },
  {
    id: 'GHSA-8cf7',
    title: 'jsonwebtoken: an RSA key shorter than 2048 bits',
    rules: [{ fn: 'exports.verify', check: { all: [{ on: 'arg:1', type: 'brand', value: 'KeyObject' }, { on: 'arg:1.asymmetricKeyType', type: 'in', value: ['rsa', 'rsa-pss'] }, { on: 'arg:1.asymmetricKeyDetails.modulusLength', type: 'lessThan', value: 2048 }] } }],
    source: `exports.verify = function verify(token, key) { return key.asymmetricKeyType; };`,
    call: (m, size) => m.verify('t', size === 'small' ? smallKey : largeKey),
    blocked: ['small'],
    allowed: ['large'],
  },
  {
    id: 'GHSA-wxhw',
    title: '@nyariv/sandboxjs: the constructor of an async or generator function',
    rules: [{ fn: 'exports.prop', check: { all: [{ on: 'arg:0', type: 'brand', value: ['AsyncFunction', 'GeneratorFunction', 'AsyncGeneratorFunction'] }, { on: 'arg:1', type: 'equals', value: 'constructor' }] } }],
    source: `exports.prop = function prop(fn, key) { return typeof fn[key]; };`,
    call: (m, [kind, key]) => m.prop(kind === 'async' ? async () => {} : kind === 'generator' ? function* g() {} : () => {}, key),
    blocked: [['async', 'constructor'], ['generator', 'constructor']],
    allowed: [['plain', 'constructor'], ['async', 'name']],
  },
  {
    id: 'GHSA-qx66',
    title: 'TanStack Start: a server function result that is a Response in shape only',
    rules: [{ fn: 'exports.serialize', check: { all: [{ on: 'arg:0', type: 'constructorName', value: 'Response' }, { not: { on: 'arg:0', type: 'brand', value: 'Response' } }] } }],
    source: `exports.serialize = function serialize(result) { return typeof result.status; };`,
    call: (m, kind) => m.serialize(kind === 'real' ? new Response('ok') : Object.create({ constructor: Response }, { status: { value: 200 } })),
    blocked: ['shaped'],
    allowed: ['real'],
  },
  {
    id: 'GHSA-49rj',
    title: 'React Router turbo-stream: an error type outside the built-in ones',
    rules: [{ fn: 'exports.reviveError', check: { not: { on: 'arg:0', type: 'in', value: ['Error', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError'] } } }],
    source: `exports.reviveError = function reviveError(type, message) { return type + ':' + message; };`,
    call: (m, type) => m.reviveError(type, 'm'),
    blocked: ['Function', 'constructor'],
    allowed: ['TypeError', 'Error'],
  },
  {
    id: 'GHSA-8x6r',
    title: 'React Router: a manifest request URL longer than the fix accepts',
    rules: [{ fn: 'exports.manifest', check: { on: 'arg:0.href', type: 'maxLength', value: 7680 } }],
    source: `exports.manifest = function manifest(url) { return url.searchParams.getAll('p').length; };`,
    call: (m, n) => m.manifest(new URL(`https://site.test/__manifest?${'p=/a&'.repeat(n)}`)),
    blocked: [2000],
    allowed: [10],
  },
  {
    id: 'GHSA-5p75',
    title: 'SvelteKit: a form post whose Origin is not the URL it was sent to',
    rules: [{ fn: 'exports.respond', check: { all: [{ on: 'arg:0.method', type: 'equals', value: 'POST' }, { on: 'arg:0.headers.origin', type: 'notEquals', ref: 'arg:1.origin' }] } }],
    source: `exports.respond = function respond(request, url) { return request.method; };`,
    call: (m, [method, origin]) => {
      const request = new Request('https://site.test/form', { method, headers: { origin } });
      return m.respond(request, new URL(request.url));
    },
    blocked: [['POST', 'https://other.test']],
    allowed: [['POST', 'https://site.test'], ['GET', 'https://other.test']],
  },
  {
    id: 'GHSA-j2f3',
    title: 'SvelteKit: a binary form declaring more bytes than its Content-Length',
    rules: [{ fn: 'exports.readForm', check: { on: 'arg:1', type: 'greaterThan', ref: 'arg:0.headers.content-length' } }],
    source: `exports.readForm = function readForm(request, declared) { return declared; };`,
    call: (m, declared) => m.readForm(new Request('https://site.test/', { method: 'POST', body: 'abcdefgh', headers: { 'content-length': '8' } }), declared),
    blocked: [9, 1e9],
    allowed: [8, 2],
  },
  {
    id: 'GHSA-mp2f',
    title: 'decompress: an entry resolved to a sibling directory that shares the output prefix',
    rules: [{ fn: 'exports.write', check: { not: { on: 'arg:0', type: 'within', ref: 'arg:1' } } }],
    source: `exports.write = function write(target, dest) { return target; };`,
    call: (m, target) => m.write(target, '/srv/out'),
    blocked: ['/srv/out-other/file', '/srv/file'],
    allowed: ['/srv/out/file', '/srv/out/a/b'],
  },
  {
    id: 'GHSA-95m3',
    title: 'sha.js: an array of values that are not bytes',
    rules: [{ fn: 'exports.update', check: { all: [{ on: 'arg:0', type: 'brand', value: 'Array' }, { on: 'arg:0', type: 'count', value: 0, where: { any: [{ on: 'item', type: 'typeof', value: 'number' }, { on: 'item', type: 'greaterThan', value: 255 }, { on: 'item', type: 'lessThan', value: 0 }] } }] } }],
    source: `exports.update = function update(data) { return data.length; };`,
    call: (m, data) => m.update(data),
    blocked: [[1, 2, 300], [1, '2'], [-1]],
    allowed: [[1, 2, 255], 'text'],
  },
  {
    id: 'GHSA-72gw',
    title: 'append-field: a field name nested deeper than the site allows',
    rules: [{ fn: 'exports.appendField', check: { on: 'arg:1.length', type: 'greaterThan', ref: '$site.max_field_depth' } }],
    source: `exports.appendField = function appendField(store, path, value) { return path.length; };`,
    call: (m, depth) => m.appendField({}, Array.from({ length: depth }, (_, i) => `k${i}`), 'v'),
    site: { local: { values: { max_field_depth: 8 } } },
    blocked: [9, 100],
    allowed: [1, 8],
  },
  {
    id: 'GHSA-m732',
    title: 'hono: a JWT whose audience is not the site\'s',
    rules: [{ fn: 'exports.verifyClaims', check: { on: 'arg:0.aud', type: 'notEquals', ref: '$site.jwt_audience' } }],
    source: `exports.verifyClaims = function verifyClaims(payload) { return payload.sub; };`,
    call: (m, aud) => m.verifyClaims({ sub: 'u', aud }),
    site: { bundle: { values: { jwt_audience: 'api.site.test' } } },
    blocked: ['other.test'],
    allowed: ['api.site.test'],
  },
  ...['GHSA-89xv', 'GHSA-fr5h'].map((id): Case => ({
    id,
    title: 'Next.js: a Server Action redirect fetched from a Host that is not the site\'s',
    rules: [{ fn: 'exports.fetchRedirect', check: { not: { on: 'arg:0', type: 'hostIn', ref: '$site.hosts' } } }],
    source: `exports.fetchRedirect = function fetchRedirect(host, path) { return 'https://' + host + path; };`,
    call: (m, host) => m.fetchRedirect(host, '/done'),
    site: { platform: [['vercel', ['site.test', 'site-git-main.vercel.app']]], local: { hosts: ['*.site.test'] } },
    blocked: ['internal.test', 'site.test.other.test'],
    allowed: ['site.test', 'SITE.test:443', 'www.site.test'],
  })),
  {
    id: 'GHSA-89xv (no site hostnames)',
    title: 'Next.js: with no hostname known for the site, the redirect check is inconclusive and blocks nothing',
    rules: [{ fn: 'exports.fetchRedirect', check: { not: { on: 'arg:0', type: 'hostIn', ref: '$site.hosts' } } }],
    source: `exports.fetchRedirect = function fetchRedirect(host, path) { return 'https://' + host + path; };`,
    call: (m, host) => m.fetchRedirect(host, '/done'),
    blocked: [],
    allowed: [],
    inconclusive: ['internal.test', 'site.test'],
  },
  {
    id: 'Host per request',
    title: 'a value compared with the request\'s own Host, forwarded only behind a trusted proxy',
    rules: [{ fn: 'exports.absolute', check: { on: 'arg:0', type: 'notEquals', ref: '$request.host' } }],
    source: `exports.absolute = function absolute(host) { return host; };`,
    call: (m, host) => m.absolute(host),
    request: { host: 'site.test', forwardedHost: 'proxy-said.test' },
    blocked: ['proxy-said.test', 'other.test'],
    allowed: ['site.test'],
  },
  {
    id: 'Host per request, trusted proxy',
    title: 'the forwarded host is the request\'s host where the proxy is trusted',
    rules: [{ fn: 'exports.absolute', check: { on: 'arg:0', type: 'notEquals', ref: '$request.host' } }],
    source: `exports.absolute = function absolute(host) { return host; };`,
    call: (m, host) => m.absolute(host),
    request: { host: 'internal:3000', forwardedHost: 'site.test, proxy.test', trustProxy: true },
    blocked: ['internal:3000'],
    allowed: ['site.test'],
  },
  {
    id: 'GHSA-mwv6',
    title: 'Next.js Flight reply: more outlined references in one request than any form makes',
    rules: [{ fn: 'exports.getOutlinedModel', check: { on: 'arg:0', type: 'calls', key: 'outlined', scope: 'request', value: 1000 } }],
    source: `exports.getOutlinedModel = function getOutlinedModel(id) { return id; };`,
    call: (m, n) => {
      for (let i = 0; i < n; i++) m.getOutlinedModel(i);
      return n;
    },
    blocked: [1001, 5000],
    allowed: [1000, 10],
  },
  ...['GHSA-r683', 'GHSA-4mxg'].map((id): Case => ({
    id,
    title: 'SAML: the assertion read is not the one whose signature was verified',
    rules: [
      { fn: 'exports.verifySignature', check: { on: 'arg:0.id', type: 'remember', key: 'verified', scope: 'request' } },
      { fn: 'exports.extractAssertion', check: { on: 'arg:0.id', type: 'notEquals', ref: '$request.verified' } },
    ],
    source: `exports.verifySignature = function verifySignature(node) { return true; };
exports.extractAssertion = function extractAssertion(node) { return node.id; };`,
    call: (m, [verified, read]) => {
      m.verifySignature({ id: verified });
      return m.extractAssertion({ id: read });
    },
    blocked: [['signed', 'wrapped']],
    allowed: [['signed', 'signed']],
  })),
  {
    id: 'GHSA-23hp',
    title: 'tar: an entry that inflates to more than 100 times its compressed size',
    rules: [
      { fn: 'Unzip.write', check: { on: 'arg:0.length', type: 'total', key: 'in', scope: 'instance' } },
      { fn: 'Unzip.inflated', check: { on: 'arg:0.length', type: 'total', key: 'out', scope: 'instance', ref: '$instance.in', factor: 100 } },
    ],
    source: `exports.Unzip = class Unzip { write(chunk) { return chunk.length; } inflated(chunk) { return chunk.length; } };`,
    call: (m, [compressed, chunks]) => {
      const z = new m.Unzip();
      z.write(new Uint8Array(compressed));
      for (let i = 0; i < chunks; i++) z.inflated(new Uint8Array(1000));
      return chunks;
    },
    blocked: [[10, 2]],
    allowed: [[10, 1], [1000, 50]],
  },
];

let module = 0;
function load(source: string): any {
  const name = `mock-check-${++module}`;
  const dir = `/app/node_modules/${name}`;
  const code = transformProbes(source, { file: `${dir}/index.js`, package: { name, version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true })!.code;
  const mod = { exports: {} as any };
  runInThisContext(`(function (module, exports, require) {${code}\n})`)(mod, mod.exports, require);
  return { name, exports: mod.exports };
}

describe('checks that compare, count, test kinds, read site values and keep state', () => {
  let events: any[];
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    events = [];
    configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: false, trustProxy: false, site: mergeSite({}) });
  });

  for (const c of cases) {
    it(`${c.id}: ${c.title}`, () => {
      for (const r of c.rules) expect(checkProblem(r.check)).toBeNull();
      const { name, exports: mod } = load(c.source);
      configureProbes({ site: mergeSite(c.site ?? {}) });
      const rules = c.rules.map((r, i) => ({ id: `${c.id}#${i}`, probe: { package: name, function: r.fn }, mode: 'block', check: r.check }));
      const activated = activateProbeRules(rules);
      expect(activated.rejected).toEqual([]);
      const run = (input: unknown) => {
        events = [];
        try {
          runInProbeRequest({ method: 'POST', path: '/', ...c.request }, () => c.call(mod, structuredCloneSafe(input)));
          return 'ran';
        } catch (err: any) {
          if (err?.code === 'PATCHSTACK_PROBE_BLOCKED') return 'blocked';
          throw err;
        }
      };
      for (const input of c.blocked) expect({ input, outcome: run(input) }).toEqual({ input, outcome: 'blocked' });
      for (const input of c.allowed) {
        expect({ input, outcome: run(input) }).toEqual({ input, outcome: 'ran' });
        expect(events.filter((e) => e.type === 'probe')).toEqual([]);
      }
      for (const input of c.inconclusive ?? []) {
        expect({ input, outcome: run(input) }).toEqual({ input, outcome: 'ran' });
        expect(events.some((e) => e.inconclusive === true && e.blocked !== true)).toBe(true);
      }
    });
  }

  it('say which sources gave the site its hostnames and values', () => {
    configureProbes({ site: mergeSite({ bundle: { hosts: ['site.test'] }, platform: [['vercel', ['site.vercel.app']]], local: { values: { a: 1 } } }) });
    expect(probeStatus()!.site).toEqual({ hosts: ['site.test', 'site.vercel.app'], sources: ['bundle', 'vercel', 'values:local'] });
  });

  it('keep request state per request, and none outside one', () => {
    const { name, exports: mod } = load(`exports.step = function step(n) { return n; };`);
    activateProbeRules([{ id: 'S', probe: { package: name, function: 'exports.step' }, mode: 'block', check: { on: 'arg:0', type: 'calls', key: 'steps', scope: 'request', value: 2 } }]);
    const three = () => runInProbeRequest({ method: 'GET', path: '/' }, () => [mod.step(1), mod.step(2), mod.step(3)]);
    expect(three).toThrow(expect.objectContaining({ code: 'PATCHSTACK_PROBE_BLOCKED' }));
    // A new request counts from zero.
    expect(runInProbeRequest({ method: 'GET', path: '/' }, () => [mod.step(1), mod.step(2)])).toEqual([1, 2]);
    // Outside a request nothing is counted, so nothing is decided.
    events = [];
    expect([mod.step(1), mod.step(2), mod.step(3)]).toEqual([1, 2, 3]);
    expect(events.every((e) => e.blocked !== true)).toBe(true);
  });

  it('open request frames for rules that keep request state, even with nothing enforcing', () => {
    const { name, exports: mod } = load(`exports.step = function step(n) { return n; };`);
    activateProbeRules([{ id: 'S', probe: { package: name, function: 'exports.step' }, mode: 'monitor', check: { on: 'arg:0', type: 'calls', key: 'steps', scope: 'request', value: 1 } }]);
    runInProbeRequest({ method: 'GET', path: '/' }, () => [mod.step(1), mod.step(2)]);
    expect(events.filter((e) => e.type === 'probe' && e.blocked === false && !e.inconclusive)).toHaveLength(1);
  });

  it('never test a Proxy or a look-alike for a brand, nor read a key object\'s fields through code that is not Node\'s', () => {
    const traps: string[] = [];
    const handler = { get: (t: any, k: PropertyKey, r: any) => (traps.push(String(k)), Reflect.get(t, k, r)), getPrototypeOf: (t: any) => Reflect.getPrototypeOf(t) };
    const check = (value: unknown, brand: string) => compileCheck({ on: 'arg:0', type: 'brand', value: brand }).test([value], undefined, undefined, { left: 1000 });
    for (const [real, brand] of [[new Response('x'), 'Response'], [new Request('https://site.test/'), 'Request'], [new FormData(), 'FormData'], [new Map(), 'Map'], [largeKey, 'KeyObject']] as const) {
      expect({ brand, real: check(real, brand) }).toEqual({ brand, real: true });
      expect({ brand, proxy: check(new Proxy(real as object, handler), brand) }).toEqual({ brand, proxy: false });
    }
    expect(traps).toEqual([]);
    // A plain object on a key object's prototype is not a key object, and its getter is never run.
    let ran = false;
    const shaped = Object.create(Object.getPrototypeOf(largeKey), { asymmetricKeyType: { get: () => ((ran = true), 'rsa') } });
    expect(check(shaped, 'KeyObject')).toBe(false);
    expect(compileCheck({ on: 'arg:0.asymmetricKeyDetails.modulusLength', type: 'lessThan', value: 2048 }).test([shaped], undefined, undefined, { left: 1000 })).toBeUndefined();
    expect(ran).toBe(false);
  });

  it('read a list operand as data, within the budget, never through its own iterator', () => {
    let iterated = false;
    const hosts = ['site.test'];
    Object.defineProperty(hosts, Symbol.iterator, { value: () => ((iterated = true), [][Symbol.iterator]()) });
    const hostIn = compileCheck({ on: 'arg:0', type: 'hostIn', ref: 'arg:1' });
    expect(hostIn.test(['site.test', hosts], undefined, undefined, { left: 1000 })).toBe(true);
    expect(iterated).toBe(false);
    // A list longer than a rule's own lists may be is not walked: nothing is decided.
    expect(compileCheck({ on: 'arg:0', type: 'in', ref: 'arg:1' }).test(['x', Array.from({ length: 100_000 }, () => 'y')], undefined, undefined, { left: 1_000_000 })).toBeUndefined();
  });

  it('compare a host with one host, origin or URL read from the call: a redirect that leaves its host', () => {
    // follow-redirects, got and undici: a redirect to another host must not carry the credentials on.
    const t = (args: unknown[]) => compileCheck({ not: { on: 'arg:0.host', type: 'hostIn', ref: 'arg:1' } }).test(args, undefined, undefined, { left: 1000 });
    expect(t([{ host: 'other.test' }, 'https://api.test/login'])).toBe(true);
    expect(t([{ host: 'API.test:443' }, 'https://api.test/login'])).toBe(false);
    expect(t([{ host: 'api.test' }, 'api.test:8080'])).toBe(false);
    // A sub-domain is another host: one host read from the call is never a pattern.
    expect(t([{ host: 'a.api.test' }, 'api.test'])).toBe(true);
    expect(t([{ host: 'a.api.test' }, '*.api.test'])).toBeUndefined();
    // Not a hostname: nothing to compare with.
    expect(t([{ host: 'api.test' }, 'not a host/'])).toBeUndefined();
  });

  it('tell a key the object inherits as data (a polluted prototype) from one it owns or lacks', async () => {
    const { probeRuleLintProblems } = await import('../../src/protect/probes/rules.js');
    const t = (on: string, args: unknown[]) => compileCheck({ on, type: 'inherited' }).test(args, undefined, undefined, { left: 1000 });
    expect(checkProblem({ on: 'arg:0.proxy', type: 'inherited' })).toBeNull();
    expect(checkProblem({ on: 'arg:0', type: 'inherited' })).toMatch(/end in a property name/);
    expect(checkProblem({ on: 'arg:0.proxy', type: 'inherited', value: true })).toMatch(/takes no value/);
    expect(t('arg:0.proxy', [{}])).toBe(false);
    expect(t('arg:0.proxy', [{ proxy: { host: 'p.test' } }])).toBe(false);
    try {
      (Object.prototype as any).proxy = { host: 'p.test' };
      (Object.prototype as any).baseURL = 'http://p.test';
      (Array.prototype as any).shell = '/bin/sh';
      expect(t('arg:0.proxy', [{}])).toBe(true);
      expect(t('arg:0.config.baseURL', [{ config: {} }])).toBe(true);
      expect(t('arg:0.shell', [[]])).toBe(true);
      expect(t('arg:0.proxy', [Object.create({ other: 1 })])).toBe(true);
    } finally {
      delete (Object.prototype as any).proxy;
      delete (Object.prototype as any).baseURL;
      delete (Array.prototype as any).shell;
    }
    // Defaults an object inherits from another object, and a prototype field left undefined, are not pollution.
    expect(t('arg:0.proxy', [Object.create({ proxy: { host: 'p.test' } })])).toBe(false);
    class Options {}
    (Options.prototype as any).shell = undefined;
    expect(t('arg:0.shell', [new Options()])).toBe(false);
    // A class's methods and getters are inherited by design; a proxy is not looked into.
    class Client { get proxy() { return null; } request() {} }
    expect(t('arg:0.proxy', [new Client()])).toBe(false);
    expect(t('arg:0.request', [new Client()])).toBe(false);
    expect(t('arg:0.proxy', [new Proxy({}, {})])).toBeUndefined();
    // The gadget shape, blocking only, lints clean: no --allow-risky, with request or caller scope.
    const gadget = { id: 'G', probe: { package: 'axios', function: 'dispatchRequest' }, action: 'block', mode: 'block', check: { any: ['proxy', 'baseURL', 'socketPath'].map((k) => ({ on: `arg:0.${k}`, type: 'inherited' })) } };
    expect(probeRuleLintProblems(gadget)).toEqual({ errors: [], warnings: [] });
    expect(probeRuleLintProblems({ ...gadget, scope: 'caller' })).toEqual({ errors: [], warnings: [] });
  });

  it('read allowed environment variables and the time as refs, never anything else', () => {
    const t = (check: unknown, args: unknown[]) => compileCheck(check).test(args, undefined, undefined, { left: 1000 });
    expect(checkProblem({ on: 'arg:0', type: 'equals', ref: '$env.PATH' })).toMatch(/\$env reads only NO_PROXY/);
    expect(checkProblem({ on: 'arg:0', type: 'equals', ref: '$env.HTTPS_PROXY' })).toBeNull();
    const saved = process.env.NO_PROXY;
    process.env.NO_PROXY = 'internal.test, .corp.test,localhost:8080,.internal,.svc,*example.com';
    try {
      // Read as proxy-from-env reads it: a plain entry is that host, a leading `.` or `*` a name suffix,
      // a port that port only.
      const unproxied = (host: string) => t({ on: 'arg:0', type: 'hostIn', ref: '$env.NO_PROXY' }, [host]);
      const cases: Array<[string, boolean]> = [
        ['internal.test', true], ['a.internal.test', false], ['a.corp.test', true], ['corp.test', false],
        ['localhost:8080', true], ['http://localhost:8080/x', true], ['http://localhost/x', false],
        ['metadata.google.internal', true], ['kube.default.svc', true], ['badexample.com', true], ['other.test', false],
      ];
      for (const [host, expected] of cases) expect(unproxied(host), host).toBe(expected);
      // HTTP_PROXY is one URL, not a list.
      const savedProxy = process.env.HTTP_PROXY;
      process.env.HTTP_PROXY = 'http://proxy.test:3128';
      expect(t({ on: 'arg:0', type: 'hostIn', ref: '$env.HTTP_PROXY' }, ['proxy.test'])).toBe(true);
      if (savedProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = savedProxy;
      process.env.NO_PROXY = '*';
      expect(t({ on: 'arg:0', type: 'hostIn', ref: '$env.NO_PROXY' }, ['any.test'])).toBe(true);
      delete process.env.NO_PROXY;
      // Not set: absent, so nothing to compare with.
      expect(t({ on: 'arg:0', type: 'equals', ref: '$env.NO_PROXY' }, ['x'])).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = saved;
    }
    // $now is milliseconds; a factor of 0.001 compares with seconds (a JWT's exp).
    const expired = { on: 'arg:0.exp', type: 'lessThan', ref: '$now', factor: 0.001 };
    expect(checkProblem(expired)).toBeNull();
    expect(t(expired, [{ exp: Math.floor(Date.now() / 1000) - 10 }])).toBe(true);
    expect(t(expired, [{ exp: Math.floor(Date.now() / 1000) + 600 }])).toBe(false);
    expect(checkProblem({ on: 'arg:0', type: 'lessThan', ref: '$nowish' })).toMatch(/unknown variable/);
  });

  it('leave a comparison undecided where its operand is absent, not a scalar, or a path not yet resolved', () => {
    const t = (check: unknown, args: unknown[]) => compileCheck(check).test(args, undefined, undefined, { left: 1000 });
    expect(t({ on: 'arg:0', type: 'notEquals', ref: 'arg:1.missing' }, ['a', {}])).toBeUndefined();
    expect(t({ on: 'arg:0', type: 'notEquals', ref: 'arg:1' }, ['a', ['a']])).toBeUndefined();
    expect(t({ on: 'arg:0', type: 'within', ref: 'arg:1' }, ['/srv/out/../../etc/passwd', '/srv/out'])).toBeUndefined();
    expect(t({ on: 'arg:0', type: 'within', ref: 'arg:1' }, ['/srv/out/./a', '/srv/out'])).toBeUndefined();
    expect(t({ on: 'arg:0', type: 'within', ref: 'arg:1' }, ['/srv/out/a..b', '/srv/out'])).toBe(true);
    expect(t({ on: 'arg:0', type: 'lessThan', value: 10 }, ['9'])).toBe(true);
  });

  it('keep only scalars, and let a sum only grow', () => {
    const store = new Map();
    const context = { store: () => store, variable: () => undefined };
    const budget = () => ({ left: 1000, context });
    compileCheck({ on: 'arg:0', type: 'remember', key: 'kept', scope: 'request' }).test([{ big: 'object' }], undefined, undefined, budget());
    expect(store.has('kept')).toBe(false);
    const total = compileCheck({ on: 'arg:0', type: 'total', key: 'sum', scope: 'request', value: 10 });
    total.test([8], undefined, undefined, budget());
    total.test([-100], undefined, undefined, budget());
    expect(total.test([3], undefined, undefined, budget())).toBe(true);
  });

  it('refuse checks that misuse the new fields', () => {
    expect(checkProblem({ all: [{ on: 'arg:0', type: 'remember', key: 'k', scope: 'request' }, { on: 'arg:0', type: 'present' }] })).toMatch(/top of a check/);
    expect(checkProblem({ not: { on: 'arg:0', type: 'calls', key: 'k', scope: 'request', value: 1 } })).toMatch(/top of a check/);
    expect(checkProblem({ on: 'arg:0', type: 'count', value: 1, where: { on: 'item', type: 'calls', key: 'k', scope: 'request' } })).toMatch(/top of a check/);
    expect(checkProblem({ on: 'args.*', type: 'calls', key: 'k', scope: 'request' })).toMatch(/no \*/);
    expect(checkProblem({ any: [{ on: 'arg:0', type: 'calls', key: 'k', scope: 'request', value: 1 }, { on: 'arg:0', type: 'present' }] })).toBeNull();
    expect(checkProblem({ on: 'arg:0', type: 'notEquals', ref: '$site.hosts' })).toMatch(/hostIn or in/);
    expect(checkProblem({ on: 'item', type: 'present' })).toMatch(/item/);
    expect(checkProblem({ on: 'arg:0', type: 'equals', value: 1, ref: 'arg:1' })).toMatch(/either value or ref/);
    expect(checkProblem({ on: 'arg:0', type: 'equals', ref: '$env.HOME' })).toMatch(/\$env reads only/);
    expect(checkProblem({ on: 'arg:0', type: 'equals', ref: 'arg:1.*' })).toMatch(/no \*/);
    expect(checkProblem({ on: 'arg:0', type: 'equals', ref: 'return' })).toMatch(/both the arguments and the return value/);
    expect(checkProblem({ on: 'arg:0', type: 'regex', value: '/a/', ref: 'arg:1' })).toMatch(/takes no ref/);
    expect(checkProblem({ on: 'arg:0', type: 'lessThan', value: 1, factor: 2 })).toMatch(/factor/);
    expect(checkProblem({ on: 'arg:0', type: 'ownKeyOf' })).toMatch(/needs a ref/);
    expect(checkProblem({ on: 'arg:0', type: 'brand', value: 'Thing' })).toMatch(/brand needs/);
    expect(checkProblem({ on: 'arg:0', type: 'count', value: -1 })).toMatch(/non-negative integer/);
    expect(checkProblem({ on: 'arg:0', type: 'present', where: { on: 'item', type: 'present' } })).toMatch(/only count and fromRequest take where/);
    expect(checkProblem({ on: 'arg:0', type: 'calls', scope: 'request' })).toMatch(/needs a key/);
    expect(checkProblem({ on: 'arg:0', type: 'calls', key: 'k', scope: 'global' })).toMatch(/scope/);
    expect(checkProblem({ on: 'arg:0', type: 'calls', key: 'host', scope: 'request' })).toMatch(/host/);
    expect(checkProblem({ on: 'arg:0', type: 'present', key: 'k' })).toMatch(/only calls, total and remember/);
    expect(checkProblem({ on: 'arg:0', type: 'hostIn', value: ['not a host/'] })).toMatch(/hostnames/);
  });
});

/** A copy of plain test data; a value with no structured form (a function, a key) is passed as it is. */
function structuredCloneSafe<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}
