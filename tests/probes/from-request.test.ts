import { describe, it, expect, beforeEach } from 'vitest';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { activateProbeRules, configureProbes, deactivateProbeRules, runInProbeRequest } from '../../src/protect/probes/runtime.js';
import { checkProblem } from '../../src/protect/probes/checks.js';
import { createProtection } from '../../src/protect/runtime.js';
import { resetProbeGlobals } from './helpers.js';

// `fromRequest` holds where the value at a probe came from the request being served: it is one of the
// request's inputs (or a field name in them), or holds one. It narrows a rule to the calls a request
// reaches, where the same call with the application's own value is legitimate.

let count = 0;
function load(source: string): { name: string; exports: any } {
  const name = `from-request-${++count}`;
  const dir = `/app/node_modules/${name}`;
  const code = transformProbes(source, { file: `${dir}/index.js`, package: { name, version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true })!.code;
  const mod = { exports: {} as any };
  runInThisContext(`(function (module, exports, require) {${code}\n})`)(mod, mod.exports, require);
  return { name, exports: mod.exports };
}

const inputs = (values: Record<string, unknown[]>) => (coordinate: string) => values[coordinate] ?? null;
const outcome = (fn: () => unknown) => {
  try {
    fn();
    return 'ran';
  } catch (err: any) {
    if (err?.code === 'PATCHSTACK_PROBE_BLOCKED') return 'blocked';
    throw err;
  }
};

// GHSA-jr5f: axios sends a request whose path is an absolute URL there, not under its base URL. The fix
// is opt-in, so blocking every absolute URL would break applications that mean it; the request's own
// value is the case to stop.
const absoluteUrlFromRequest = {
  all: [
    { on: 'arg:0.url', type: 'regex', value: '/^[a-z][a-z0-9+.-]*:\\/\\//i' },
    { on: 'arg:0.url', type: 'fromRequest', value: ['get.target', 'post.target'] },
  ],
};

describe('fromRequest', () => {
  let events: any[];
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    events = [];
    configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: false });
  });

  it('GHSA-jr5f: blocks an absolute URL the request supplied, never the application\'s own', () => {
    const { name, exports: axios } = load(`exports.request = function request(config) { return config.url; };`);
    activateProbeRules([{ id: 'jr5f', probe: { package: name, function: 'exports.request' }, mode: 'block', check: absoluteUrlFromRequest }]);
    const request = { method: 'GET', path: '/proxy', inputs: inputs({ 'get.target': ['http://169.254.169.254/latest/meta-data/'] }) };
    expect(outcome(() => runInProbeRequest(request, () => axios.request({ url: 'http://169.254.169.254/latest/meta-data/' })))).toBe('blocked');
    // The request's value inside a longer URL the call builds.
    expect(outcome(() => runInProbeRequest({ ...request, inputs: inputs({ 'get.target': ['internal.site.test'] }) }, () => axios.request({ url: 'http://internal.site.test/admin' })))).toBe('blocked');
    // The application's own absolute URL, in the same request.
    expect(outcome(() => runInProbeRequest(request, () => axios.request({ url: 'https://api.payments.test/charge' })))).toBe('ran');
    // A short request value is not taken to be inside a longer one.
    expect(outcome(() => runInProbeRequest({ ...request, inputs: inputs({ 'get.target': ['a'] }) }, () => axios.request({ url: 'https://api.payments.test/charge' })))).toBe('ran');
  });

  it('finds nothing outside a request, and stays inconclusive where the request\'s inputs cannot be read', () => {
    const { name, exports: axios } = load(`exports.request = function request(config) { return config.url; };`);
    activateProbeRules([{ id: 'jr5f', probe: { package: name, function: 'exports.request' }, mode: 'block', check: absoluteUrlFromRequest }]);
    // At startup or in a timer of no request, no value came from a request: no report at all.
    expect(outcome(() => axios.request({ url: 'http://169.254.169.254/' }))).toBe('ran');
    expect(events).toEqual([]);
    // The body is not known (a fetch Request's, say): `post.target` cannot be read, `get.target` can.
    // Nothing matched, but the input not read might have: inconclusive, and still so under `not`.
    expect(outcome(() => runInProbeRequest({ method: 'POST', path: '/', inputs: inputs({ 'get.target': [] }) }, () => axios.request({ url: 'http://169.254.169.254/' })))).toBe('ran');
    expect(events.some((e) => e.inconclusive === true)).toBe(true);
    events = [];
    // What the readable input holds still matches.
    expect(outcome(() => runInProbeRequest({ method: 'POST', path: '/', inputs: inputs({ 'get.target': ['http://169.254.169.254/'] }) }, () => axios.request({ url: 'http://169.254.169.254/' })))).toBe('blocked');
    events = [];
    expect(outcome(() => runInProbeRequest({ method: 'POST', path: '/', inputs: () => null }, () => axios.request({ url: 'http://169.254.169.254/' })))).toBe('ran');
    expect(events.some((e) => e.inconclusive === true)).toBe(true);
  });

  it('never blocks where an input it cannot read might have held the value, also under not', () => {
    const { name, exports: lib } = load(`exports.fetchOwn = function fetchOwn(url) { return url; };`);
    activateProbeRules([{ id: 'own', probe: { package: name, function: 'exports.fetchOwn' }, mode: 'block', check: { not: { on: 'arg:0', type: 'fromRequest' } } }]);
    // Default coordinates (query and body), body unknown.
    const unknownBody = (c: string) => (c === 'query' ? [{ q: 'x' }] : null);
    expect(outcome(() => runInProbeRequest({ method: 'POST', path: '/', inputs: unknownBody }, () => lib.fetchOwn('https://api.payments.test/')))).toBe('ran');
    expect(events.some((e) => e.inconclusive === true)).toBe(true);
    // Both known: the application's own value is not from the request, so `not` holds.
    const known = (c: string) => (c === 'query' ? [{ q: 'x' }] : [{}]);
    expect(outcome(() => runInProbeRequest({ method: 'POST', path: '/', inputs: known }, () => lib.fetchOwn('https://api.payments.test/')))).toBe('blocked');
  });

  it('matches field names, numbers and short strings whole, never inside a longer value', () => {
    const { name, exports: axios } = load(`exports.request = function request(config) { return config.url; };`);
    activateProbeRules([{ id: 'any', probe: { package: name, function: 'exports.request' }, mode: 'block', check: { on: 'arg:0.url', type: 'fromRequest' } }]);
    const request = { method: 'POST', path: '/', inputs: inputs({ query: [{ page: '2', sort: 'desc', https: 'x' }], body: [{ amount: 20240101, user: 'alice' }] }) };
    for (const url of ['https://api.payments.test/page/sort', 'https://api.payments.test/v/20240101123', 'https://alice.payments.test/'])
      expect(outcome(() => runInProbeRequest(request, () => axios.request({ url }))), url).toBe('ran');
    expect(outcome(() => runInProbeRequest(request, () => axios.request({ url: 'page' })))).toBe('blocked');
    expect(outcome(() => runInProbeRequest(request, () => axios.request({ url: 20240101 })))).toBe('blocked');
  });

  it('stays bounded on long values against many long inputs', () => {
    const { name, exports: axios } = load(`exports.request = function request(config) { return config.url; };`);
    activateProbeRules([{ id: 'any', probe: { package: name, function: 'exports.request' }, mode: 'block', check: { on: 'arg:0.url', type: 'fromRequest' } }]);
    const long = Array.from({ length: 300 }, (_, i) => 'a'.repeat(2000) + i + 'a'.repeat(2000));
    const request = { method: 'GET', path: '/', inputs: inputs({ query: [long], body: [{}] }) };
    const started = performance.now();
    for (const url of ['a'.repeat(4096), 'a'.repeat(65536)]) expect(outcome(() => runInProbeRequest(request, () => axios.request({ url })))).toBe('ran');
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('GHSA-pcrw: blocks a query operator the request supplied, never one the application wrote', () => {
    const { name, exports: mongoose } = load(`exports.countDocuments = function countDocuments(filter) { return Object.keys(filter).length; };`);
    const check = { on: 'arg:0.*', type: 'count', value: 0, where: { all: [{ on: 'item.key', type: 'startsWith', value: '$' }, { on: 'item.key', type: 'fromRequest', value: ['body'] }] } };
    expect(checkProblem(check)).toBeNull();
    activateProbeRules([{ id: 'pcrw', probe: { package: name, function: 'exports.countDocuments' }, mode: 'block', check }]);
    const body = { email: { $ne: null } };
    const request = { method: 'POST', path: '/login', inputs: inputs({ body: [body] }) };
    expect(outcome(() => runInProbeRequest(request, () => mongoose.countDocuments({ email: body.email })))).toBe('blocked');
    expect(outcome(() => runInProbeRequest(request, () => mongoose.countDocuments({ age: { $gt: 18 } })))).toBe('ran');
  });

  it('reads a protection\'s request: the query of a fetch Request, and the body a Node framework parsed', async () => {
    const { name, exports: axios } = load(`exports.request = function request(config) { return config.url; };`);
    const rules = { firewall: [], experimental_probes: [{ id: 'jr5f', kind: 'probe', probe: { package: name, function: 'exports.request' }, check: absoluteUrlFromRequest, action: 'block', mode: 'block' }] };
    const protection: any = await createProtection({ rules, mode: 'block', probes: true });
    try {
      const call = (query: string, url: string) =>
        protection.fetch(async () => new Response(String(axios.request({ url }))))(new Request(`https://app.test/proxy?${query}`));
      expect((await call('target=http%3A%2F%2F10.0.0.5%2F', 'http://10.0.0.5/')).status).toBe(403);
      expect((await call('target=x', 'https://api.payments.test/')).status).toBe(200);
      const req = { method: 'POST', url: '/proxy', headers: {}, body: { target: 'http://10.0.0.5/' } };
      expect(protection.probeRequest(req, () => axios.request({ url: 'https://api.payments.test/' }), {})).toBe('https://api.payments.test/');
      // Blocked: the 403 is answered on the response, and the call does not run on.
      const answered: number[] = [];
      const res = { headersSent: false, writeHead: (status: number) => answered.push(status), setHeader() {}, end() {}, on() {} };
      expect(protection.probeRequest(req, () => axios.request({ url: 'http://10.0.0.5/' }), res)).toBeUndefined();
      // A JSON text body is read as fields; other text is not read, so a check on it is inconclusive.
      const asText = { ...req, body: JSON.stringify(req.body) };
      expect(protection.probeRequest(asText, () => axios.request({ url: 'http://10.0.0.5/' }), res)).toBeUndefined();
      const plain = { ...req, body: 'target=http://10.0.0.5/' };
      expect(protection.probeRequest(plain, () => axios.request({ url: 'http://10.0.0.5/' }), res)).toBe('http://10.0.0.5/');
    } finally {
      await protection.stop();
    }
  });

  it('reads a cookie from a Node request\'s header', async () => {
    const { name, exports: axios } = load(`exports.request = function request(config) { return config.url; };`);
    const rule = { id: 'c', kind: 'probe', probe: { package: name, function: 'exports.request' }, check: { on: 'arg:0.url', type: 'fromRequest', value: ['cookie.next'] }, action: 'block', mode: 'block' };
    const protection: any = await createProtection({ rules: { firewall: [], experimental_probes: [rule] }, mode: 'block', probes: true });
    try {
      const res = { headersSent: false, writeHead() {}, setHeader() {}, end() {}, on() {} };
      const req = { method: 'GET', url: '/', headers: { cookie: 'next=https://elsewhere.test/' } };
      expect(protection.probeRequest(req, () => axios.request({ url: 'https://elsewhere.test/' }), res)).toBeUndefined();
      expect(protection.probeRequest(req, () => axios.request({ url: 'https://api.payments.test/' }), res)).toBe('https://api.payments.test/');
    } finally {
      await protection.stop();
    }
  });

  it('refuses coordinates it does not know', () => {
    expect(checkProblem({ on: 'arg:0', type: 'fromRequest', value: ['header.x'] })).toMatch(/coordinates/);
    expect(checkProblem({ on: 'arg:0', type: 'fromRequest', value: [] })).toMatch(/coordinates/);
    expect(checkProblem({ on: 'arg:0', type: 'fromRequest', where: { not: { on: 'item', type: 'fromRequest' } } })).toMatch(/takes no fromRequest/);
    expect(checkProblem({ on: 'arg:0', type: 'fromRequest', where: { on: 'item', type: 'regex', value: '/;/' } })).toBeNull();
    expect(checkProblem({ on: 'arg:0', type: 'fromRequest', value: ['get.url', 'cookie.session', 'query', 'body', 'post.a.b'] })).toBeNull();
  });
});

describe('fromRequest coordinates from the input map', () => {
  it('lists the inputs the map saw reach the package\'s calls, as request coordinates', async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { buildInputMap } = await import('../../src/map/index.js');
    const { fromRequestCoordinates } = await import('../../src/probes/from-request.js');
    const dir = mkdtempSync(join(tmpdir(), 'ps-from-request-map-'));
    try {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { express: '4', axios: '1' } }));
      writeFileSync(join(dir, 'src', 'server.ts'), `
        import express from 'express';
        import axios from 'axios';
        const app = express();
        app.get('/proxy', async (req, res) => { res.json(await axios.get(req.query.target)); });
        app.post('/hook', async (req, res) => { await axios.post(req.body.callback, {}); res.end(); });
        app.listen(3000);
      `);
      const { map } = await buildInputMap(dir);
      expect(fromRequestCoordinates(map as never, { package: 'axios' })).toEqual(['get.target', 'post.callback']);
      expect(fromRequestCoordinates(map as never, { package: 'axios', api: 'post' })).toEqual(['post.callback']);
      expect(fromRequestCoordinates(map as never, { package: 'other' })).toEqual([]);
      // What it lists is what a `fromRequest` check takes.
      expect(checkProblem({ on: 'arg:0', type: 'fromRequest', value: fromRequestCoordinates(map as never, { package: 'axios' }) })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('$request.method and $request.query.<name>', () => {
  let events: any[];
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    events = [];
    configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: false });
  });

  it('compare a value at the probe with the request\'s method or one query value, inconclusive outside a request', () => {
    // A redirect target built from a query value is the one the request asked for, on a GET.
    const { name, exports: lib } = load(`exports.redirect = function redirect(to, method) { return [to, method]; };`);
    activateProbeRules([
      { id: 'q', probe: { package: name, function: 'exports.redirect' }, mode: 'block', check: { all: [{ on: 'arg:0', type: 'equals', ref: '$request.query.next' }, { on: 'arg:0', type: 'startsWith', value: '//' }] } },
      { id: 'm', probe: { package: name, function: 'exports.redirect' }, mode: 'block', check: { all: [{ on: 'arg:1', type: 'equals', ref: '$request.method' }, { on: 'arg:1', type: 'equals', value: 'DELETE' }] } },
    ]);
    const get = (query: Record<string, unknown[]>) => ({ method: 'get', path: '/go', inputs: inputs(query) });
    expect(outcome(() => runInProbeRequest(get({ 'get.next': ['//elsewhere.test'] }), () => lib.redirect('//elsewhere.test')))).toBe('blocked');
    // The application's own value, another query value, an absent one, or a name given twice: not this.
    expect(outcome(() => runInProbeRequest(get({ 'get.next': ['/home'] }), () => lib.redirect('//cdn.site.test')))).toBe('ran');
    events.length = 0;
    expect(outcome(() => runInProbeRequest(get({ 'get.next': [] }), () => lib.redirect('//cdn.site.test')))).toBe('ran');
    // Not sent is not unknown: nothing inconclusive is said.
    expect(events.filter((e) => e.ruleId === 'q')).toEqual([]);
    expect(outcome(() => runInProbeRequest(get({ 'get.next': [['//a.test', '//b.test']] }), () => lib.redirect('//a.test')))).toBe('ran');
    expect(events.some((e) => e.ruleId === 'q' && e.inconclusive)).toBe(true);
    // The method, upper-cased as sent.
    expect(outcome(() => runInProbeRequest({ method: 'delete', path: '/x' }, () => lib.redirect('/x', 'DELETE')))).toBe('blocked');
    expect(outcome(() => runInProbeRequest({ method: 'GET', path: '/x' }, () => lib.redirect('/x', 'DELETE')))).toBe('ran');
    // Outside a request there is no method to compare with.
    events.length = 0;
    expect(outcome(() => lib.redirect('/x', 'DELETE'))).toBe('ran');
    expect(events.some((e) => e.ruleId === 'm' && e.inconclusive)).toBe(true);
  });

  it('take them only as something to compare with, never as a list, a range or a limit', () => {
    expect(checkProblem({ on: 'arg:0', type: 'in', ref: '$request.query.list' })).toMatch(/compare with/);
    expect(checkProblem({ on: 'arg:0', type: 'hostIn', ref: '$request.query.host' })).toMatch(/compare with/);
    expect(checkProblem({ on: 'arg:0', type: 'calls', key: 'n', scope: 'request', ref: '$request.query.max' })).toMatch(/compare with/);
    expect(checkProblem({ on: 'arg:0', type: 'lessThan', ref: '$request.query.n' })).toBeNull();
    expect(checkProblem({ on: 'arg:0', type: 'remember', key: 'method', scope: 'request' })).toMatch(/request's own/);
    expect(checkProblem({ on: 'arg:0', type: 'equals', ref: '$request.query.a.b' })).toMatch(/unknown variable/);
  });
});

describe('callDepth', () => {
  let events: any[];
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    events = [];
    configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: true });
  });

  it('counts the calls of a probed function running in one chain, through helpers and awaits, not another chain\'s', async () => {
    // A decoder that reads a nested message through a helper, as protobufjs does.
    const { name, exports: lib } = load(`
      function readNested(n, step) { return exports.decode(n - 1, step); }
      exports.decode = function decode(n, step) { if (n === 0) return 0; return 1 + readNested(n, step); };
      exports.decodeAsync = async function decodeAsync(n, wait) { if (n === 0) return 0; await wait(); return 1 + await exports.decodeAsync(n - 1, wait); };
    `);
    activateProbeRules([
      { id: 'deep', probe: { package: name, function: 'exports.decode' }, mode: 'block', outsideRequest: 'block', check: { on: 'args', type: 'callDepth', value: 20 } },
      { id: 'deepAsync', probe: { package: name, function: 'exports.decodeAsync' }, mode: 'block', outsideRequest: 'block', check: { on: 'args', type: 'callDepth', value: 20 } },
    ]);
    expect(lib.decode(19)).toBe(19);
    expect(outcome(() => lib.decode(25))).toBe('blocked');
    // Calls that ended do not count: the next shallow call runs.
    expect(lib.decode(5)).toBe(5);
    const tick = () => new Promise((r) => setImmediate(r));
    await expect(lib.decodeAsync(19, tick)).resolves.toBe(19);
    await expect(lib.decodeAsync(25, tick)).rejects.toMatchObject({ code: 'PATCHSTACK_PROBE_BLOCKED' });
    // Two chains of 15 at once interleave on the event loop; neither sees the other's calls.
    await expect(Promise.all([lib.decodeAsync(15, tick), lib.decodeAsync(15, tick)])).resolves.toEqual([15, 15]);
  });

  it('is read at the call itself only', () => {
    expect(checkProblem({ on: 'args', type: 'callDepth', value: 64 })).toBeNull();
    expect(checkProblem({ on: 'arg:0', type: 'callDepth', value: 64 })).toMatch(/on is args/);
    expect(checkProblem({ on: 'args', type: 'callDepth', value: -1 })).toMatch(/non-negative/);
    expect(checkProblem({ on: 'args', type: 'callDepth', value: 257 })).toMatch(/up to 256/);
  });

  it('puts Error\'s stack settings back, and is inconclusive where the stack cannot be read that far', () => {
    const { name, exports: lib } = load(`exports.walk = function walk(n) { return n === 0 ? 0 : 1 + exports.walk(n - 1); };`);
    activateProbeRules([{ id: 'w', probe: { package: name, function: 'exports.walk' }, mode: 'block', outsideRequest: 'block', check: { on: 'args', type: 'callDepth', value: 3 } }]);
    const prepare = (_: Error, s: unknown) => s;
    const savedPrepare = Error.prepareStackTrace;
    const savedLimit = Error.stackTraceLimit;
    Error.prepareStackTrace = prepare as any;
    Error.stackTraceLimit = 7;
    try {
      expect(lib.walk(2)).toBe(2);
      expect(Error.prepareStackTrace).toBe(prepare);
      expect(Error.stackTraceLimit).toBe(7);
    } finally {
      Error.prepareStackTrace = savedPrepare;
      Error.stackTraceLimit = savedLimit;
    }
    // A deep stack of other frames above a shallow call: more than 16 frames per level, so unknown.
    const { exports: wrap } = load(`exports.nest = function nest(n, f) { return n === 0 ? f() : exports.nest(n - 1, f); };`);
    events.length = 0;
    expect(wrap.nest(200, () => lib.walk(0))).toBe(0);
    expect(events.some((e) => e.ruleId === 'w' && e.inconclusive)).toBe(true);
  });
});
