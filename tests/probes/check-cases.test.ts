import { describe, it, expect, beforeEach, vi } from 'vitest';
import { runInThisContext } from 'node:vm';
import { generateKeyPairSync } from 'node:crypto';
import { transformProbes } from '../../src/probes/transform.js';
import { activateProbeRules, configureProbes, deactivateProbeRules, probeStatus, runInProbeRequest } from '../../src/protect/probes/runtime.js';
import { checkProblem, compileCheck } from '../../src/protect/probes/checks.js';
import { mergeSite } from '../../src/protect/probes/site-merge.js';
import { resetProbeGlobals } from './helpers.js';

// Block rules whose check compares two values, tests what kind of object a value is, counts the entries
// of a collection, compares with the site's own values, or keeps state across calls. Each case is a small
// function and a rule on it; the rule must block the inputs meant to be refused, let through the ones
// meant to pass, and stay inconclusive (reported, never blocking) where a value it needs is not known.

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

const k1Key = generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).publicKey;
const p256Key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey;
const largeKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey;

const form = (keys: string[]) => {
  const data = new FormData();
  for (const key of keys) data.append(key, '1');
  return data;
};

const cases: Case[] = [
  {
    id: 'count-where',
    title: 'a batch form with more operations than one call takes',
    rules: [{ fn: 'exports.runBatch', check: { on: 'arg:0', type: 'count', value: 3, where: { on: 'item.key', type: 'startsWith', value: 'op.' } } }],
    source: `exports.runBatch = function runBatch(body) { const ops = []; for (const [k] of body) if (k.startsWith('op.')) ops.push(k); return ops; };`,
    call: (m, keys) => m.runBatch(form(keys)),
    blocked: [['op.a', 'op.b', 'op.c', 'op.d'], ['note', 'op.1', 'op.2', 'op.3', 'op.4', 'op.5']],
    allowed: [['op.a', 'op.b', 'op.c'], ['op.a', 'opx', 'operator', 'note']],
  },
  {
    id: 'compare-ref',
    title: 'a page index outside the pages of the document passed beside it',
    rules: [{ fn: 'exports.pageAt', check: { any: [{ on: 'arg:1', type: 'greaterThanOrEqual', ref: 'arg:0.pages.length' }, { on: 'arg:1', type: 'lessThan', value: 0 }] } }],
    source: `exports.pageAt = function pageAt(doc, index) { return doc.pages[index]; };`,
    call: (m, [index, pages]) => m.pageAt({ pages: Array.from({ length: pages }, (_, i) => `page ${i + 1}`) }, index),
    blocked: [[5, 5], [7, 3], [-3, 4]],
    allowed: [[0, 1], [4, 5]],
  },
  {
    id: 'own-key',
    title: 'a settings read by a name the settings object does not own',
    rules: [{ fn: 'exports.setting', check: { all: [{ on: 'arg:0', type: 'typeof', value: 'object' }, { not: { on: 'arg:0', type: 'ownKeyOf', ref: 'arg:1' } }] } }],
    source: `exports.setting = function setting(name, settings) { return settings[name]; };`,
    call: (m, name) => m.setting(name, { theme: 'dark', locale: 'nl', pageSize: 20 }),
    blocked: ['hasOwnProperty', 'valueOf', '__lookupGetter__'],
    allowed: ['theme', 'pageSize'],
  },
  {
    id: 'shape-not-brand',
    title: 'a sample buffer whose constructor name claims a float array it is not',
    rules: [{ fn: 'exports.mix', check: { all: [{ on: 'arg:0', type: 'constructorName', value: ['Float32Array', 'Int16Array'] }, { not: { on: 'arg:0', type: 'brand', value: 'TypedArray' } }] } }],
    source: `exports.mix = function mix(samples) { return samples.length; };`,
    call: (m, kind) => m.mix(kind === 'float' ? new Float32Array(8) : kind === 'list' ? [0.5, 0.25] : Object.create({ constructor: Float32Array }, { length: { value: 2 ** 31 } })),
    blocked: ['claimed'],
    allowed: ['float', 'list'],
  },
  {
    id: 'key-object',
    title: 'a key object: an elliptic-curve key on a curve outside the allowed ones',
    rules: [{ fn: 'exports.checkSignature', check: { all: [{ on: 'arg:0', type: 'brand', value: 'KeyObject' }, { on: 'arg:0.asymmetricKeyType', type: 'equals', value: 'ec' }, { not: { on: 'arg:0.asymmetricKeyDetails.namedCurve', type: 'in', value: ['prime256v1', 'secp384r1'] } }] } }],
    source: `exports.checkSignature = function checkSignature(key, data) { return key.asymmetricKeyType; };`,
    call: (m, curve) => m.checkSignature(curve === 'k1' ? k1Key : curve === 'p256' ? p256Key : largeKey, 'data'),
    blocked: ['k1'],
    allowed: ['p256', 'rsa'],
  },
  {
    id: 'function-brand',
    title: 'a scheduler handed a promise or an async function where it runs plain callbacks',
    rules: [{ fn: 'exports.schedule', check: { on: 'arg:0', type: 'brand', value: ['Promise', 'AsyncFunction'] } }],
    source: `exports.schedule = function schedule(task) { return typeof task; };`,
    call: (m, kind) => m.schedule(kind === 'async' ? async () => 1 : kind === 'promise' ? Promise.resolve(1) : kind === 'thenable' ? { then() {} } : () => 1),
    blocked: ['async', 'promise'],
    allowed: ['plain', 'thenable'],
  },
  {
    id: 'headers-shape',
    title: 'a headers value that is a Headers object in shape only',
    rules: [{ fn: 'exports.forward', check: { all: [{ on: 'arg:0', type: 'constructorName', value: 'Headers' }, { not: { on: 'arg:0', type: 'brand', value: 'Headers' } }] } }],
    source: `exports.forward = function forward(headers) { return typeof headers.get; };`,
    call: (m, kind) => m.forward(kind === 'real' ? new Headers({ accept: 'text/plain' }) : kind === 'object' ? { accept: 'text/plain' } : Object.create({ constructor: Headers }, { get: { value: () => 'x' } })),
    blocked: ['shaped'],
    allowed: ['real', 'object'],
  },
  {
    id: 'not-in',
    title: 'a unit name outside the units a converter knows',
    rules: [{ fn: 'exports.convert', check: { not: { on: 'arg:1', type: 'in', value: ['mm', 'cm', 'm', 'km'] } } }],
    source: `exports.convert = function convert(amount, unit) { return amount + unit; };`,
    call: (m, unit) => m.convert(3, unit),
    blocked: ['__proto__', 'toString', 'ft'],
    allowed: ['cm', 'km'],
  },
  {
    id: 'url-length',
    title: 'a request URL longer than the limit',
    rules: [{ fn: 'exports.search', check: { on: 'arg:0.href', type: 'maxLength', value: 3000 } }],
    source: `exports.search = function search(url) { return url.searchParams.getAll('tag'); };`,
    call: (m, n) => m.search(new URL(`https://shop.test/search?${'tag=blue&'.repeat(n)}`)),
    blocked: [400],
    allowed: [0, 25],
  },
  {
    id: 'origin-ref',
    title: 'a changing request whose Origin is not the origin of the app it was sent to',
    rules: [{ fn: 'exports.update', check: { all: [{ on: 'arg:0.method', type: 'in', value: ['PUT', 'PATCH', 'DELETE'] }, { on: 'arg:0.headers.origin', type: 'notEquals', ref: 'arg:1.origin' }] } }],
    source: `exports.update = function update(request, app) { return request.method; };`,
    call: (m, [method, origin]) => m.update(new Request('https://app.test/items/4', { method, headers: { origin } }), new URL('https://app.test/')),
    blocked: [['DELETE', 'https://elsewhere.test'], ['PATCH', 'http://app.test']],
    allowed: [['PUT', 'https://app.test'], ['POST', 'https://elsewhere.test']],
  },
  {
    id: 'header-ref',
    title: 'an upload offset past the total size its header declared',
    rules: [{ fn: 'exports.acceptPart', check: { on: 'arg:1', type: 'greaterThan', ref: 'arg:0.headers.x-upload-length' } }],
    source: `exports.acceptPart = function acceptPart(request, offset) { return offset; };`,
    call: (m, offset) => m.acceptPart(new Request('https://app.test/uploads/1', { method: 'PATCH', body: 'part', headers: { 'x-upload-length': '64' } }), offset),
    blocked: [65, 4096],
    allowed: [64, 0],
  },
  {
    id: 'within',
    title: 'a path outside the upload directory, or beside it under a longer name',
    rules: [{ fn: 'exports.store', check: { not: { on: 'arg:0', type: 'within', ref: 'arg:1' } } }],
    source: `exports.store = function store(target, root) { return target; };`,
    call: (m, target) => m.store(target, '/var/data/uploads'),
    blocked: ['/var/data/uploads2/x.png', '/var/data', '/etc/hosts'],
    allowed: ['/var/data/uploads/a.png', '/var/data/uploads/2026/b.png'],
  },
  {
    id: 'count-none',
    title: 'a list of port numbers with one outside the valid range',
    rules: [{ fn: 'exports.listen', check: { all: [{ on: 'arg:0', type: 'brand', value: 'Array' }, { on: 'arg:0', type: 'count', value: 0, where: { any: [{ on: 'item', type: 'typeof', value: 'number' }, { on: 'item', type: 'greaterThan', value: 65535 }, { on: 'item', type: 'lessThan', value: 1 }] } }] } }],
    source: `exports.listen = function listen(ports) { return ports.length; };`,
    call: (m, ports) => m.listen(ports),
    blocked: [[80, 70000], [0], [443, '8080']],
    allowed: [[80, 443, 65535], '80'],
  },
  {
    id: 'site-value',
    title: 'a batch with more items than a site value allows',
    rules: [{ fn: 'exports.enqueue', check: { on: 'arg:0.length', type: 'greaterThan', ref: '$site.max_batch_items' } }],
    source: `exports.enqueue = function enqueue(items) { return items.length; };`,
    call: (m, n) => m.enqueue(Array.from({ length: n }, (_, i) => ({ job: i }))),
    site: { local: { values: { max_batch_items: 25 } } },
    blocked: [26, 500],
    allowed: [0, 25],
  },
  {
    id: 'site-ref',
    title: 'a webhook for a tenant that is not the site\'s',
    rules: [{ fn: 'exports.receive', check: { on: 'arg:0.tenant', type: 'notEquals', ref: '$site.tenant_id' } }],
    source: `exports.receive = function receive(event) { return event.kind; };`,
    call: (m, tenant) => m.receive({ kind: 'invoice.paid', tenant }),
    site: { bundle: { values: { tenant_id: 'acme-prod' } } },
    blocked: ['acme-staging', ''],
    allowed: ['acme-prod'],
  },
  ...['host-in', 'host-in, a second rule'].map((id): Case => ({
    id,
    title: 'a return URL on a host that is not the site\'s',
    rules: [{ fn: 'exports.returnTo', check: { not: { on: 'arg:0', type: 'hostIn', ref: '$site.hosts' } } }],
    source: `exports.returnTo = function returnTo(host, path) { return 'https://' + host + path; };`,
    call: (m, host) => m.returnTo(host, '/account'),
    site: { platform: [['netlify', ['shop.test', 'shop--preview.netlify.app']]], local: { hosts: ['*.shop.test'] } },
    blocked: ['tracker.test', 'shop.test.other.test', 'netlify.app'],
    allowed: ['shop.test', 'Cdn.Shop.test:8443', 'shop--preview.netlify.app'],
  })),
  {
    id: 'host-in (no site hostnames)',
    title: 'with no hostname known for the site, the host check is inconclusive and blocks nothing',
    rules: [{ fn: 'exports.returnTo', check: { not: { on: 'arg:0', type: 'hostIn', ref: '$site.hosts' } } }],
    source: `exports.returnTo = function returnTo(host, path) { return 'https://' + host + path; };`,
    call: (m, host) => m.returnTo(host, '/account'),
    blocked: [],
    allowed: [],
    inconclusive: ['tracker.test', 'shop.test'],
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
    id: 'calls-per-request',
    title: 'a resolver: more name lookups in one request than any page makes',
    rules: [{ fn: 'exports.resolveName', check: { on: 'arg:0', type: 'calls', key: 'lookups', scope: 'request', value: 250 } }],
    source: `exports.resolveName = function resolveName(name) { return name.toUpperCase(); };`,
    call: (m, n) => {
      for (let i = 0; i < n; i++) m.resolveName(`n${i}`);
      return n;
    },
    blocked: [251, 3000],
    allowed: [250, 1],
  },
  ...['remember', 'remember, a second rule'].map((id): Case => ({
    id,
    title: 'a checkout: the account charged is not the one that signed in',
    rules: [
      { fn: 'exports.signIn', check: { on: 'arg:0.account', type: 'remember', key: 'signedIn', scope: 'request' } },
      { fn: 'exports.charge', check: { on: 'arg:0', type: 'notEquals', ref: '$request.signedIn' } },
    ],
    source: `exports.signIn = function signIn(session) { return session.account; };
exports.charge = function charge(account, cents) { return account + ':' + cents; };`,
    call: (m, [signedIn, charged]) => {
      m.signIn({ account: signedIn });
      return m.charge(charged, 1999);
    },
    blocked: [['acct-7', 'acct-8']],
    allowed: [['acct-7', 'acct-7']],
  })),
  {
    id: 'total-factor',
    title: 'an image decoder that emits more than 50 times the bytes it was fed',
    rules: [
      { fn: 'Decoder.feed', check: { on: 'arg:0.length', type: 'total', key: 'fed', scope: 'instance' } },
      { fn: 'Decoder.emit', check: { on: 'arg:0.length', type: 'total', key: 'emitted', scope: 'instance', ref: '$instance.fed', factor: 50 } },
    ],
    source: `exports.Decoder = class Decoder { feed(chunk) { return chunk.length; } emit(rows) { return rows.length; } };`,
    call: (m, [fed, rows]) => {
      const d = new m.Decoder();
      d.feed(new Uint8Array(fed));
      for (let i = 0; i < rows; i++) d.emit(new Uint8Array(400));
      return rows;
    },
    // Twenty bytes fed allow a thousand out: two rows of 400 pass, a third does not.
    blocked: [[20, 3], [1, 1]],
    allowed: [[20, 2], [100, 12]],
  },
  {
    id: 'bytes-instance',
    title: 'an outgoing message: text counted in UTF-16 units passes a limit set in bytes',
    rules: [{ fn: 'Message.append', check: { on: 'arg:0', type: 'bytes', key: 'payload', scope: 'instance', ref: 'this.limit' } }],
    source: `exports.Message = class Message { constructor(limit) { this.limit = limit; this.size = 0; } append(part) { this.size += part.length; return this.size <= this.limit; } };`,
    call: (m, [limit, part, times]) => {
      const msg = new m.Message(limit);
      for (let i = 0; i < times; i++) msg.append(typeof part === 'number' ? new Uint8Array(part) : part);
      return msg.size;
    },
    // Three characters of two bytes each, three times: eighteen bytes, past a limit of twelve. Each message keeps its own count.
    blocked: [[12, 'ßßß', 3], [12, 7, 2], [12, '€', 5]],
    allowed: [[12, 'abc', 4], [12, 'ßß', 3], [12, 6, 2], [12, '€', 4]],
  },
  {
    id: 'per-message',
    title: 'a frame parser: more fragments in one message than the limit, counted per message',
    rules: [
      { fn: 'Parser.fragment', check: { on: 'this', type: 'calls', key: 'fragments', scope: 'instance', value: 4 } },
      { fn: 'Parser.end', check: { on: 'this', type: 'reset', key: 'fragments', scope: 'instance' } },
    ],
    source: `exports.Parser = class Parser { constructor() { this.parts = 0; } fragment() { this.parts++; } end() { const n = this.parts; this.parts = 0; return n; } };`,
    call: (m, messages) => {
      const p = new m.Parser();
      for (const n of messages) {
        for (let i = 0; i < n; i++) p.fragment();
        p.end();
      }
      return messages.length;
    },
    // Each message starts the count again: many messages of four fragments pass, one of five does not.
    blocked: [[5], [2, 6], [4, 4, 5]],
    allowed: [[4, 4, 4, 4, 4], [3, 1, 4]],
  },
  {
    id: 'use-once',
    title: 'a decoder: one value claimed by two nodes of the same payload',
    rules: [{ fn: 'exports.claim', check: { any: [{ on: 'arg:0', type: 'mark', key: 'claimed', scope: 'request' }, { on: 'arg:0', type: 'marked', key: 'claimed', scope: 'request' }] } }],
    source: `exports.claim = function claim(value) { return value; };`,
    call: (m, ids) => {
      const values = new Map();
      for (const id of ids) m.claim(values.get(id) ?? values.set(id, typeof id === 'number' ? {} : id).get(id));
      return ids.length;
    },
    // Numbers stand for objects (by identity), strings for scalars (by value).
    blocked: [[1, 1], [1, 2, 1], ['a', 'b', 'a']],
    allowed: [[1, 2, 3], ['a', 'b'], [1]],
  },
  {
    id: 'added-keys',
    title: 'a query builder: column keys inherited from a polluted Object.prototype that are not names',
    rules: [{ fn: 'exports.select', check: { on: '$addedKeys.Object', type: 'count', value: 0, where: { on: 'item', type: 'regex', value: '/[()=,{}\\[\\]\\/\\s]/' } } }],
    source: `exports.select = function select(table, options) { const columns = {}; for (const key in options.columns) columns[key] = 1; return Object.keys(columns).length; };`,
    call: (m, key) => {
      if (key !== null) (Object.prototype as any)[key] = 1;
      try {
        return m.select('t', { columns: { own: 1 } });
      } finally {
        if (key !== null) delete (Object.prototype as any)[key];
      }
    },
    blocked: ['a){', 'x y'],
    allowed: [null, 'total', '$name'],
  },
  {
    id: 'called-from',
    title: 'a shared pattern list: a found name with wildcard characters, added from the indexer that found it',
    rules: [{ fn: 'Filter.add', check: { all: [{ on: 'args', type: 'calledFrom', value: '#record' }, { on: 'arg:0', type: 'regex', value: '/[%_]./' }] } }],
    source: `
      class Filter { constructor(user) { this.list = []; for (const p of user) this.add(p); } add(p) { this.list.push(p); } }
      class Indexer { #filter = new Filter(['tmp_%']); #record(name) { this.#filter.add(name + '%'); } found(name) { this.#record(name); } }
      exports.found = (name) => { new Indexer().found(name); return 'ok'; };`,
    call: (m, name) => m.found(name),
    blocked: ['a_b', 'x%', '50%_off'],
    allowed: ['plain', 'dir/sub', 'a.b'],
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
    // An HTTP client following a redirect to another host must not carry the credentials on.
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
    expect(checkProblem({ on: 'arg:0.relay', type: 'inherited' })).toBeNull();
    expect(checkProblem({ on: 'arg:0', type: 'inherited' })).toMatch(/end in a property name/);
    expect(checkProblem({ on: 'arg:0.relay', type: 'inherited', value: true })).toMatch(/takes no value/);
    expect(t('arg:0.relay', [{}])).toBe(false);
    expect(t('arg:0.relay', [{ relay: { host: 'p.test' } }])).toBe(false);
    try {
      (Object.prototype as any).relay = { host: 'p.test' };
      (Object.prototype as any).endpoint = 'http://p.test';
      (Array.prototype as any).runner = '/opt/run';
      expect(t('arg:0.relay', [{}])).toBe(true);
      expect(t('arg:0.settings.endpoint', [{ settings: {} }])).toBe(true);
      expect(t('arg:0.runner', [[]])).toBe(true);
      expect(t('arg:0.relay', [Object.create({ other: 1 })])).toBe(true);
    } finally {
      delete (Object.prototype as any).relay;
      delete (Object.prototype as any).endpoint;
      delete (Array.prototype as any).runner;
    }
    // Defaults an object inherits from another object, and a prototype field left undefined, are not pollution.
    expect(t('arg:0.relay', [Object.create({ relay: { host: 'p.test' } })])).toBe(false);
    class Options {}
    (Options.prototype as any).runner = undefined;
    expect(t('arg:0.runner', [new Options()])).toBe(false);
    // A class's methods and getters are inherited by design; a proxy is not looked into.
    class Client { get relay() { return null; } request() {} }
    expect(t('arg:0.relay', [new Client()])).toBe(false);
    expect(t('arg:0.request', [new Client()])).toBe(false);
    expect(t('arg:0.relay', [new Proxy({}, {})])).toBeUndefined();
    // Functions only when the rule asks for them, and never the prototype's own built-ins.
    const f = (on: string, args: unknown[]) => compileCheck({ on, type: 'inherited', value: { functions: true } }).test(args, undefined, undefined, { left: 1000 });
    expect(checkProblem({ on: 'arg:0.handler', type: 'inherited', value: { functions: true } })).toBeNull();
    expect(checkProblem({ on: 'arg:0.handler', type: 'inherited', value: { functions: false } })).toMatch(/functions/);
    expect(f('arg:0.toString', [{}])).toBe(false);
    expect(f('arg:0.push', [[]])).toBe(false);
    expect(f('arg:0.call', [() => 1])).toBe(false);
    expect(f('arg:0.request', [new Client()])).toBe(false);
    try {
      (Object.prototype as any).beforeSend = [() => 'x'];
      (Object.prototype as any).handler = () => 'x';
      (Array.prototype as any).map2 = () => [];
      expect(t('arg:0.handler', [{}])).toBe(false);
      expect(f('arg:0.handler', [{}])).toBe(true);
      expect(f('arg:0.beforeSend', [{}])).toBe(true);
      expect(f('arg:0.map2', [[]])).toBe(true);
      expect(f('arg:0.handler', [{ handler: () => 'own' }])).toBe(false);
    } finally {
      delete (Object.prototype as any).beforeSend;
      delete (Object.prototype as any).handler;
      delete (Array.prototype as any).map2;
    }
    // A polyfill defines its methods non-enumerable: not pollution. Another realm's built-ins are its own.
    Object.defineProperty(Array.prototype, 'polyfilled', { value: () => 1, configurable: true, writable: true, enumerable: false });
    try {
      expect(f('arg:0.polyfilled', [[]])).toBe(false);
    } finally {
      delete (Array.prototype as any).polyfilled;
    }
    const { runInNewContext } = await import('node:vm');
    expect(f('arg:0.toString', [runInNewContext('({})')])).toBe(false);
    expect(f('arg:0.push', [runInNewContext('[]')])).toBe(false);
    expect(f('arg:0.handler', [runInNewContext('Object.prototype.handler = function () {}; ({})')])).toBe(true);
    // The gadget shape, blocking only, lints clean: no --allow-risky, with request or caller scope.
    const gadget = { id: 'G', probe: { package: 'example-client', function: 'send' }, action: 'block', mode: 'block', check: { any: ['relay', 'endpoint', 'pipePath'].map((k) => ({ on: `arg:0.${k}`, type: 'inherited' })) } };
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
      // Read as proxy settings are read from the environment: a plain entry is that host, a leading `.` or `*` a name suffix,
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
    // The wall clock, not the monotonic one: after a suspend or a clock step the monotonic clock lags, and a
    // token that expired in that gap must still read as expired.
    const lag = vi.spyOn(performance, 'now').mockReturnValue(performance.now() - 3_600_000);
    try {
      expect(t(expired, [{ exp: Math.floor(Date.now() / 1000) - 10 }])).toBe(true);
    } finally {
      lag.mockRestore();
    }
    expect(checkProblem({ on: 'arg:0', type: 'lessThan', ref: '$nowish' })).toMatch(/unknown variable/);
    // An ISO-8601 date against $now: its time in milliseconds (a delegation's expiresAt).
    const lapsed = { on: 'arg:0.expiresAt', type: 'lessThan', ref: '$now' };
    const iso = (ms: number) => new Date(ms).toISOString();
    expect(t(lapsed, [{ expiresAt: iso(Date.now() - 60_000) }])).toBe(true);
    expect(t(lapsed, [{ expiresAt: iso(Date.now() + 600_000) }])).toBe(false);
    expect(t(lapsed, [{ expiresAt: '2001-02-03' }])).toBe(true);
    expect(t(lapsed, [{ expiresAt: '2999-01-01T00:00:00.123456+02:00' }])).toBe(false);
    expect(t(lapsed, [{ expiresAt: 'next tuesday' }])).toBe(false);
    // A year or a compact date is not milliseconds since 1970, and a day the month lacks is no date.
    expect(t(lapsed, [{ expiresAt: '2999' }])).toBe(false);
    expect(t(lapsed, [{ expiresAt: '29990101' }])).toBe(false);
    expect(t(lapsed, [{ expiresAt: '2001-02-30' }])).toBe(false);
    expect(t(lapsed, [{ expiresAt: String(Date.now() - 1000) }])).toBe(true);
    // Seconds written as digits take a factor, as a number does.
    const lapsedSeconds = { on: 'arg:0.expiresAt', type: 'lessThan', ref: '$now', factor: 0.001 };
    expect(t(lapsedSeconds, [{ expiresAt: String(Math.floor(Date.now() / 1000) + 3600) }])).toBe(false);
    expect(t(lapsedSeconds, [{ expiresAt: String(Math.floor(Date.now() / 1000) - 3600) }])).toBe(true);
    // Only against the time: another comparison reads numbers alone.
    expect(t({ on: 'arg:0', type: 'lessThan', value: 5 }, ['2001-02-03'])).toBe(false);
  });

  it('total a whole value in nodes or bytes, within the budget', () => {
    const t = (check: unknown, args: unknown[], left = 100_000) => compileCheck(check).test(args, undefined, undefined, { left });
    const nodes = { on: 'arg:0', type: 'maxNodes', value: 100 };
    const bytes = { on: 'arg:0.params', type: 'maxBytes', value: 4096 };
    expect(checkProblem(nodes)).toBeNull();
    expect(checkProblem(bytes)).toBeNull();
    // Many small values: no one string or list is long, the whole is.
    const wide = { jsonrpc: '2.0', params: { items: Array.from({ length: 200 }, (_, i) => ({ k: `v${i}` })) } };
    expect(t(nodes, [wide])).toBe(true);
    expect(t(nodes, [{ jsonrpc: '2.0', params: { items: [{ k: 'v' }] } }])).toBe(false);
    expect(t(bytes, [{ params: { a: 'x'.repeat(3000), b: ['é'.repeat(600)] } }])).toBe(true);
    expect(t(bytes, [{ params: { a: 'x'.repeat(3000), b: Buffer.alloc(900) } }])).toBe(false);
    expect(t(bytes, [{ params: { a: 'x'.repeat(3000), b: Buffer.alloc(1200) } }])).toBe(true);
    // A shared object counts once; past the budget, inconclusive.
    const shared = { s: 'y'.repeat(3000) };
    expect(t(bytes, [{ params: { a: shared, b: shared, c: [shared, shared] } }])).toBe(false);
    expect(t(nodes, [wide], 0)).toBeUndefined();
    // Inside a Map or a Set counts; a Proxy or an accessor could hold anything: inconclusive.
    expect(t(bytes, [{ params: new Map([['a', 'z'.repeat(5000)]]) }])).toBe(true);
    expect(t(bytes, [{ params: { s: new Set(['z'.repeat(5000)]) } }])).toBe(true);
    expect(t(bytes, [{ params: { p: new Proxy({}, {}) } }])).toBeUndefined();
    expect(t(bytes, [{ params: Object.defineProperty({}, 'g', { get: () => 'z'.repeat(5000), enumerable: true }) }])).toBeUndefined();
    // A binary value's tag getter is never run.
    let ran = 0;
    const tagged = Object.defineProperty({}, Symbol.toStringTag, { get: () => (ran++, 'ArrayBuffer') });
    expect(t(bytes, [{ params: { tagged } }])).toBe(false);
    expect(ran).toBe(0);
  });

  it('read a field of binary data at an offset where a leaf compares', () => {
    const t = (check: unknown, args: unknown[]) => compileCheck(check).test(args, undefined, undefined, { left: 10_000 });
    // A local file header: the compressed size at 18 and the uncompressed size at 22, little-endian.
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt32LE(0xffffffff, 18);
    header.writeUInt16LE(513, 26);
    const huge = { on: 'arg:0', read: 'uint32le@18', type: 'greaterThan', value: 0x7fffffff };
    expect(checkProblem(huge)).toBeNull();
    expect(t(huge, [header])).toBe(true);
    expect(t(huge, [new Uint8Array(header)])).toBe(true);
    expect(t(huge, [new DataView(header.buffer, header.byteOffset, header.length)])).toBe(true);
    expect(t({ on: 'arg:0', read: 'uint16le@26', type: 'equals', value: 513 }, [header])).toBe(true);
    expect(t({ on: 'arg:0', read: 'uint16be@26', type: 'equals', value: 513 }, [header])).toBe(false);
    expect(t({ on: 'arg:0', read: 'uint8@0', type: 'equals', value: 0x50 }, [header])).toBe(true);
    // Short data, or data that is not binary, has no such field.
    expect(t(huge, [header.subarray(0, 20)])).toBe(false);
    expect(t(huge, ['not binary data at all, but long enough'])).toBe(false);
    // Without the field there is nothing to compare: notEquals does not hold either.
    const notZip = { on: 'arg:0', read: 'uint32le@0', type: 'notEquals', value: 0x04034b50 };
    expect(t(notZip, ['text'])).toBe(false);
    expect(t(notZip, [Buffer.alloc(2)])).toBe(false);
    expect(t(notZip, [undefined])).toBe(false);
    expect(t(notZip, [Buffer.from('PK\x05\x06')])).toBe(true);
    expect(t(notZip, [header])).toBe(false);
    expect(t({ on: 'arg:0', read: 'uint32le@18', type: 'lessThan', ref: 'arg:1' }, [header, 10])).toBe(false);
    expect(checkProblem({ on: 'arg:0', read: 'int32le@0', type: 'equals', value: 1 })).toMatch(/read names/);
    expect(checkProblem({ on: 'arg:0', read: 'uint8@0', type: 'regex', value: '/1/' })).toMatch(/read goes with/);
  });

  it('count the matches of a pattern in a string', () => {
    const t = (check: unknown, args: unknown[], left = 10_000) => compileCheck(check).test(args, undefined, undefined, { left });
    const many = { on: 'arg:0', type: 'countMatches', value: { pattern: '/\\*\\*/', max: 3 } };
    expect(checkProblem(many)).toBeNull();
    expect(t(many, ['a/**/b/**/c/**'])).toBe(false);
    expect(t(many, ['**/**/**/**/x'])).toBe(true);
    expect(t(many, [42])).toBe(false);
    // An empty match moves on; the count stays within the budget.
    expect(t({ on: 'arg:0', type: 'countMatches', value: { pattern: '/x*/', max: 1000 } }, ['abc'])).toBe(false);
    // A step buys 256 matches, as it buys 256 characters: 9,000 characters and 5,001 matches cost 56 steps.
    expect(t({ on: 'arg:0', type: 'countMatches', value: { pattern: '/a/', max: 5000 } }, ['a'.repeat(9000)], 100)).toBe(true);
    expect(t({ on: 'arg:0', type: 'countMatches', value: { pattern: '/a/', max: 5000 } }, ['a'.repeat(9000)], 40)).toBeUndefined();
    expect(checkProblem({ on: 'arg:0', type: 'countMatches', value: { pattern: '/(a+)+$/', max: 1 } })).toMatch(/countMatches pattern/);
    expect(checkProblem({ on: 'arg:0', type: 'countMatches', value: { pattern: '/a/' } })).toMatch(/needs/);
  });

  it('reach every value under a path with **, each once, within the budget', () => {
    const t = (check: unknown, args: unknown[], left = 10_000) => compileCheck(check).test(args, undefined, undefined, { left });
    // A navigation tree: a link of a scheme at any depth.
    const menu = { label: 'Home', items: [{ label: 'Docs', submenu: { items: [{ label: 'Run', link: { href: 'javascript:run()' } }] } }] };
    const deep = { on: 'arg:0.**.href', type: 'startsWith', value: 'javascript:' };
    expect(checkProblem(deep)).toBeNull();
    expect(t(deep, [menu])).toBe(true);
    expect(t(deep, [{ label: 'Home', items: [{ label: 'Docs', link: { href: '/docs' } }] }])).toBe(false);
    // Column names at any depth of a nested sort spec: each object's keys.
    const columns = { on: 'arg:0.**', type: 'count', value: 0, where: { on: 'item.key', type: 'regex', value: '/[^a-z_]/' } };
    expect(checkProblem(columns)).toBeNull();
    expect(t(columns, [{ sort: { created_at: 'desc', then: { 'price; drop': 'asc' } } }])).toBe(true);
    expect(t(columns, [{ sort: { created_at: 'desc', then: { price: 'asc' } } }])).toBe(false);
    // A cycle is walked once; past the budget or 64 levels, inconclusive.
    const loop: any = { items: [{ submenu: {} }] };
    loop.items[0].submenu.parent = loop;
    expect(t(deep, [loop])).toBe(false);
    let tower: any = { href: 'javascript:void 0' };
    for (let k = 0; k < 80; k++) tower = { submenu: tower };
    expect(t(deep, [tower])).toBeUndefined();
    expect(t(deep, [menu], 0)).toBeUndefined();
    // Binary data is one value, not 300,000 to walk.
    expect(t(deep, [{ icon: new Uint8Array(300_000), link: { href: 'javascript:x' } }])).toBe(true);
    expect(checkProblem({ on: 'arg:0.**.a.**.b', type: 'present' })).toMatch(/\*\* once/);
    expect(checkProblem({ on: 'arg:0', type: 'equals', ref: 'arg:1.**.x' })).toMatch(/no \* or \*\*/);
  });

  it('read a NO_PROXY list with noProxy: one canonical name, the loopback aliases, ranges, suffixes and ports', () => {
    const t = (check: unknown, args: unknown[]) => compileCheck(check).test(args, undefined, undefined, { left: 1000 });
    const list = 'localhost,192.0.2.10,.lab.test,172.16.0.0/12,fc00::/7,straße.test,0:0:0:0:0:0:0:5,svc.test:9443';
    const direct = (host: string) => t({ on: 'arg:0', type: 'noProxy', value: list }, [host]);
    // A trailing dot, brackets, 127/8, 0.0.0.0, IPv4-mapped IPv6, CIDR, IDN, expanded IPv6, a suffix and a port.
    for (const host of ['http://localhost./', 'http://[::1]:7/', 'http://127.9.8.7/', 'http://0.0.0.0:80/', 'http://[::ffff:7f00:1]/', 'http://[::ffff:c000:20a]/', 'http://172.20.1.1/', 'http://[fc12::1]/', 'http://xn--strae-oqa.test/', 'http://[::5]/', 'b.lab.test', 'lab.test', 'http://svc.test:9443/']) {
      expect(direct(host), host).toBe(true);
    }
    for (const host of ['http://elsewhere.test/', 'http://svc.test/', 'http://172.32.0.1/', 'http://notlab.test/', 'http://[fe80::1]/']) expect(direct(host), host).toBe(false);
    // An IPv4-mapped range is the IPv4 range; a name suffix outside ASCII is not read; a list cut at
    // the length limit loses its last entry rather than match too widely.
    const mapped = (host: string) => t({ on: 'arg:0', type: 'noProxy', value: '::ffff:192.168.0.0/112' }, [host]);
    expect(mapped('http://192.168.4.4/')).toBe(true);
    expect(mapped('http://192.169.0.1/')).toBe(false);
    expect(t({ on: 'arg:0', type: 'noProxy', value: '*ö.test' }, ['http://aö.test/'])).toBeUndefined();
    expect(t({ on: 'arg:0', type: 'noProxy', value: '*ö.test,two.test' }, ['http://two.test/'])).toBe(true);
    expect(t({ on: 'arg:0', type: 'noProxy', value: '0:0:0:0:0:ffff:c0a8:0/112' }, ['http://192.168.1.2/'])).toBe(true);
    const savedList = process.env.NO_PROXY;
    process.env.NO_PROXY = `${'b.test,'.repeat(1169)}*private.zone`;
    try {
      expect(t({ on: 'arg:0', type: 'noProxy', ref: '$env.NO_PROXY' }, ['http://plain.test/'])).toBe(false);
    } finally {
      if (savedList === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = savedList;
    }
    expect(direct('not a host')).toBeUndefined();
    // Read from the environment and combined: a plain-HTTP call to a host the list sends direct.
    const saved = process.env.NO_PROXY;
    process.env.NO_PROXY = 'db.lab.test,192.0.2.20';
    try {
      const plainDirect = { all: [{ on: 'arg:0', type: 'noProxy', ref: '$env.NO_PROXY' }, { not: { on: 'arg:0', type: 'startsWith', value: 'https:' } }] };
      expect(checkProblem(plainDirect)).toBeNull();
      expect(t(plainDirect, ['http://db.lab.test./'])).toBe(true);
      expect(t(plainDirect, ['http://[::ffff:192.0.2.20]:8080/'])).toBe(true);
      expect(t(plainDirect, ['https://db.lab.test/'])).toBe(false);
      expect(t(plainDirect, ['http://web.test/'])).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = saved;
    }
    // npm's spelling is on the allowlist too.
    expect(checkProblem({ on: 'arg:0', type: 'noProxy', ref: '$env.npm_config_no_proxy' })).toBeNull();
    expect(checkProblem({ on: 'arg:0', type: 'noProxy', value: '' })).toMatch(/NO_PROXY list/);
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
    // bytes: what each value carries, a look-alike carrying none.
    const bytes = compileCheck({ on: 'arg:0', type: 'bytes', key: 'body', scope: 'request', value: 6 });
    expect(bytes.test([{ length: 1e9, byteLength: 1e9 }], undefined, undefined, budget())).toBe(false);
    expect(bytes.test([new ArrayBuffer(3)], undefined, undefined, budget())).toBe(false);
    expect(bytes.test([new DataView(new ArrayBuffer(2))], undefined, undefined, budget())).toBe(false);
    expect(bytes.test(['\u00e9'], undefined, undefined, budget())).toBe(true);
    expect(checkProblem({ on: 'arg:0', type: 'bytes', key: 'b', scope: 'instance' })).toMatch(/bytes needs a non-negative limit/);
    expect(checkProblem({ on: 'arg:0', type: 'bytes', key: 'b', scope: 'request', ref: '$request.limit', factor: 2 })).toBeNull();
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
    expect(checkProblem({ on: 'arg:0', type: 'present', key: 'k' })).toMatch(/only calls, total, bytes, remember, mark, marked and reset/);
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
