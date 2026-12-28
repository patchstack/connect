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

// A thumbnail service fetches the image source a call passes. The service's own sources on other hosts
// are legitimate; a remote source the request named is the case to stop.
const remoteSourceFromRequest = {
  all: [
    { on: 'arg:0.src', type: 'regex', value: '/^(?:https?|ftp):/i' },
    { on: 'arg:0.src', type: 'fromRequest', value: ['get.src', 'post.src'] },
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

  it('blocks an absolute URL the request supplied, never the application\'s own', () => {
    const { name, exports: thumbs } = load(`exports.thumbnail = function thumbnail(options) { return options.src; };`);
    activateProbeRules([{ id: 'remote-source', probe: { package: name, function: 'exports.thumbnail' }, mode: 'block', check: remoteSourceFromRequest }]);
    const request = { method: 'GET', path: '/thumb', inputs: inputs({ 'get.src': ['http://192.168.0.10:8080/status'] }) };
    expect(outcome(() => runInProbeRequest(request, () => thumbs.thumbnail({ src: 'http://192.168.0.10:8080/status' })))).toBe('blocked');
    // The request's value inside a longer URL the call builds.
    expect(outcome(() => runInProbeRequest({ ...request, inputs: inputs({ 'get.src': ['intranet.shop.test'] }) }, () => thumbs.thumbnail({ src: 'http://intranet.shop.test/admin' })))).toBe('blocked');
    // The application's own absolute URL, in the same request.
    expect(outcome(() => runInProbeRequest(request, () => thumbs.thumbnail({ src: 'https://cdn.shop.test/logo.png' })))).toBe('ran');
    // A short request value is not taken to be inside a longer one.
    expect(outcome(() => runInProbeRequest({ ...request, inputs: inputs({ 'get.src': ['h'] }) }, () => thumbs.thumbnail({ src: 'https://cdn.shop.test/logo.png' })))).toBe('ran');
  });

  it('finds nothing outside a request, and stays inconclusive where the request\'s inputs cannot be read', () => {
    const { name, exports: thumbs } = load(`exports.thumbnail = function thumbnail(options) { return options.src; };`);
    activateProbeRules([{ id: 'remote-source', probe: { package: name, function: 'exports.thumbnail' }, mode: 'block', check: remoteSourceFromRequest }]);
    // At startup or in a timer of no request, no value came from a request: no report at all.
    expect(outcome(() => thumbs.thumbnail({ src: 'http://192.168.0.10:8080/' }))).toBe('ran');
    expect(events).toEqual([]);
    // The body is not known (a fetch Request's, say): `post.src` cannot be read, `get.src` can.
    // Nothing matched, but the input not read might have: inconclusive, and still so under `not`.
    expect(outcome(() => runInProbeRequest({ method: 'POST', path: '/', inputs: inputs({ 'get.src': [] }) }, () => thumbs.thumbnail({ src: 'http://192.168.0.10:8080/' })))).toBe('ran');
    expect(events.some((e) => e.inconclusive === true)).toBe(true);
    events = [];
    // What the readable input holds still matches.
    expect(outcome(() => runInProbeRequest({ method: 'POST', path: '/', inputs: inputs({ 'get.src': ['http://192.168.0.10:8080/'] }) }, () => thumbs.thumbnail({ src: 'http://192.168.0.10:8080/' })))).toBe('blocked');
    events = [];
    expect(outcome(() => runInProbeRequest({ method: 'POST', path: '/', inputs: () => null }, () => thumbs.thumbnail({ src: 'http://192.168.0.10:8080/' })))).toBe('ran');
    expect(events.some((e) => e.inconclusive === true)).toBe(true);
  });

  it('never blocks where an input it cannot read might have held the value, also under not', () => {
    const { name, exports: lib } = load(`exports.fetchOwn = function fetchOwn(url) { return url; };`);
    activateProbeRules([{ id: 'own', probe: { package: name, function: 'exports.fetchOwn' }, mode: 'block', check: { not: { on: 'arg:0', type: 'fromRequest' } } }]);
    // Default coordinates (query and body), body unknown.
    const unknownBody = (c: string) => (c === 'query' ? [{ q: 'x' }] : null);
    expect(outcome(() => runInProbeRequest({ method: 'POST', path: '/', inputs: unknownBody }, () => lib.fetchOwn('https://cdn.shop.test/')))).toBe('ran');
    expect(events.some((e) => e.inconclusive === true)).toBe(true);
    // Both known: the application's own value is not from the request, so `not` holds.
    const known = (c: string) => (c === 'query' ? [{ q: 'x' }] : [{}]);
    expect(outcome(() => runInProbeRequest({ method: 'POST', path: '/', inputs: known }, () => lib.fetchOwn('https://cdn.shop.test/')))).toBe('blocked');
  });

  it('matches field names, numbers and short strings whole, never inside a longer value', () => {
    const { name, exports: thumbs } = load(`exports.thumbnail = function thumbnail(options) { return options.src; };`);
    activateProbeRules([{ id: 'any', probe: { package: name, function: 'exports.thumbnail' }, mode: 'block', check: { on: 'arg:0.src', type: 'fromRequest' } }]);
    const request = { method: 'POST', path: '/', inputs: inputs({ query: [{ limit: '5', order: 'asc', http: 'y' }], body: [{ count: 31415926, name: 'robin' }] }) };
    for (const url of ['https://cdn.shop.test/limit/order', 'https://cdn.shop.test/v/314159265', 'https://robin.shop.test/'])
      expect(outcome(() => runInProbeRequest(request, () => thumbs.thumbnail({ src: url }))), url).toBe('ran');
    expect(outcome(() => runInProbeRequest(request, () => thumbs.thumbnail({ src: 'limit' })))).toBe('blocked');
    expect(outcome(() => runInProbeRequest(request, () => thumbs.thumbnail({ src: 31415926 })))).toBe('blocked');
  });

  it('stays bounded on long values against many long inputs', () => {
    const { name, exports: thumbs } = load(`exports.thumbnail = function thumbnail(options) { return options.src; };`);
    activateProbeRules([{ id: 'any', probe: { package: name, function: 'exports.thumbnail' }, mode: 'block', check: { on: 'arg:0.src', type: 'fromRequest' } }]);
    const long = Array.from({ length: 250 }, (_, i) => 'b'.repeat(2400) + i + 'b'.repeat(2400));
    const request = { method: 'GET', path: '/', inputs: inputs({ query: [long], body: [{}] }) };
    const started = performance.now();
    expect(outcome(() => runInProbeRequest(request, () => thumbs.thumbnail({ src: 'b'.repeat(3900) })))).toBe('ran');
    // A long value of one repeated character against hundreds of long inputs of the same character: the
    // search stops at its budget, which a block rule blocks on, rather than running on.
    expect(outcome(() => runInProbeRequest(request, () => thumbs.thumbnail({ src: 'b'.repeat(60_000) })))).toBe('blocked');
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('finds a long request value inside a long value, and keeps request values past 4096 characters', () => {
    const { name, exports: thumbs } = load(`exports.thumbnail = function thumbnail(options) { return options.src; };`);
    activateProbeRules([{ id: 'any', probe: { package: name, function: 'exports.thumbnail' }, mode: 'block', check: { on: 'arg:0.src', type: 'fromRequest' } }]);
    const source = `http://172.16.4.2/images/?${'r'.repeat(6000)}`;
    const request = { method: 'GET', path: '/', inputs: inputs({ query: [{ src: source, limit: '5' }], body: [{}] }) };
    const call = (url: string) => outcome(() => runInProbeRequest(request, () => thumbs.thumbnail({ src: url })));
    expect(call(source)).toBe('blocked');
    expect(call(`${source}&w=${'y'.repeat(80_000)}`)).toBe('blocked');
    expect(call(`https://cdn.shop.test/${'y'.repeat(80_000)}`)).toBe('ran');
    // Nested past what the walk reads: unknown, stopped at a bound, so a block rule blocks.
    let deep: any = { src: 'https://cdn.shop.test/ok' };
    for (let i = 0; i < 45; i++) deep = { n: deep };
    const nested = { method: 'POST', path: '/', inputs: inputs({ query: [{}], body: [deep] }) };
    expect(outcome(() => runInProbeRequest(nested, () => thumbs.thumbnail({ src: 'https://cdn.shop.test/other' })))).toBe('blocked');
    const shallow = { method: 'POST', path: '/', inputs: inputs({ query: [{}], body: [{ n: { m: { src: 'y' } } }] }) };
    expect(outcome(() => runInProbeRequest(shallow, () => thumbs.thumbnail({ src: 'https://cdn.shop.test/other' })))).toBe('ran');
  });

  it('blocks a query operator the request supplied, never one the application wrote', () => {
    const { name, exports: store } = load(`exports.findUsers = function findUsers(where) { return Object.keys(where).length; };`);
    const check = { on: 'arg:0.*', type: 'count', value: 0, where: { all: [{ on: 'item.key', type: 'startsWith', value: '$' }, { on: 'item.key', type: 'fromRequest', value: ['body'] }] } };
    expect(checkProblem(check)).toBeNull();
    activateProbeRules([{ id: 'query-operator', probe: { package: name, function: 'exports.findUsers' }, mode: 'block', check }]);
    const body = { username: { $regex: '^adm' } };
    const request = { method: 'POST', path: '/members', inputs: inputs({ body: [body] }) };
    expect(outcome(() => runInProbeRequest(request, () => store.findUsers({ username: body.username })))).toBe('blocked');
    expect(outcome(() => runInProbeRequest(request, () => store.findUsers({ age: { $gte: 21 } })))).toBe('ran');
  });

  it('reads a protection\'s request: the query of a fetch Request, and the body a Node framework parsed', async () => {
    const { name, exports: thumbs } = load(`exports.thumbnail = function thumbnail(options) { return options.src; };`);
    const rules = { firewall: [], probes: [{ id: 'remote-source', kind: 'probe', probe: { package: name, function: 'exports.thumbnail' }, check: remoteSourceFromRequest, action: 'block', mode: 'block' }] };
    const protection: any = await createProtection({ rules, mode: 'block', probes: true });
    try {
      const call = (query: string, url: string) =>
        protection.fetch(async () => new Response(String(thumbs.thumbnail({ src: url }))))(new Request(`https://app.test/thumb?${query}`));
      expect((await call('src=http%3A%2F%2F172.16.4.2%2F', 'http://172.16.4.2/')).status).toBe(403);
      expect((await call('src=x', 'https://cdn.shop.test/')).status).toBe(200);
      const req = { method: 'POST', url: '/thumb', headers: {}, body: { src: 'http://172.16.4.2/' } };
      expect(protection.probeRequest(req, () => thumbs.thumbnail({ src: 'https://cdn.shop.test/' }), {})).toBe('https://cdn.shop.test/');
      // Blocked: the 403 is answered on the response, and the call does not run on.
      const answered: number[] = [];
      const res = { headersSent: false, writeHead: (status: number) => answered.push(status), setHeader() {}, end() {}, on() {} };
      expect(protection.probeRequest(req, () => thumbs.thumbnail({ src: 'http://172.16.4.2/' }), res)).toBeUndefined();
      // A JSON text body is read as fields; other text is not read, so a check on it is inconclusive.
      const asText = { ...req, body: JSON.stringify(req.body) };
      expect(protection.probeRequest(asText, () => thumbs.thumbnail({ src: 'http://172.16.4.2/' }), res)).toBeUndefined();
      const plain = { ...req, body: 'src=http://172.16.4.2/' };
      expect(protection.probeRequest(plain, () => thumbs.thumbnail({ src: 'http://172.16.4.2/' }), res)).toBe('http://172.16.4.2/');
    } finally {
      await protection.stop();
    }
  });

  it('reads a cookie from a Node request\'s header', async () => {
    const { name, exports: thumbs } = load(`exports.thumbnail = function thumbnail(options) { return options.src; };`);
    const rule = { id: 'c', kind: 'probe', probe: { package: name, function: 'exports.thumbnail' }, check: { on: 'arg:0.src', type: 'fromRequest', value: ['cookie.back'] }, action: 'block', mode: 'block' };
    const protection: any = await createProtection({ rules: { firewall: [], probes: [rule] }, mode: 'block', probes: true });
    try {
      const res = { headersSent: false, writeHead() {}, setHeader() {}, end() {}, on() {} };
      const req = { method: 'GET', url: '/', headers: { cookie: 'back=https://elsewhere.test/' } };
      expect(protection.probeRequest(req, () => thumbs.thumbnail({ src: 'https://elsewhere.test/' }), res)).toBeUndefined();
      expect(protection.probeRequest(req, () => thumbs.thumbnail({ src: 'https://cdn.shop.test/' }), res)).toBe('https://cdn.shop.test/');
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
    // A decoder that reads a nested message through a helper.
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

  it('counts the same way inside a request, where most calls are answered without reading the stack', async () => {
    const { name, exports: lib } = load(`
      exports.walk = function walk(n) { return n === 0 ? 0 : 1 + exports.walk(n - 1); };
      exports.walkAsync = async function walkAsync(n, wait) { if (n === 0) return 0; await wait(); return 1 + await exports.walkAsync(n - 1, wait); };
    `);
    activateProbeRules([
      { id: 'w', probe: { package: name, function: 'exports.walk' }, mode: 'block', check: { on: 'args', type: 'callDepth', value: 20 } },
      { id: 'a', probe: { package: name, function: 'exports.walkAsync' }, mode: 'block', check: { on: 'args', type: 'callDepth', value: 20 } },
    ]);
    const request = { method: 'GET', url: '/', headers: {} };
    // Many calls one after another: past 20 entered, the stack decides, and none of them is deep.
    expect(runInProbeRequest(request, () => { let sum = 0; for (let i = 0; i < 100; i++) sum += lib.walk(3); return sum; })).toBe(300);
    expect(outcome(() => runInProbeRequest(request, () => lib.walk(19)))).toBe('ran');
    expect(outcome(() => runInProbeRequest(request, () => lib.walk(25)))).toBe('blocked');
    // A recursion that started before the rule applied is counted from the stack at its first call.
    const walkRule = { id: 'w', probe: { package: name, function: 'exports.walk' }, mode: 'block', check: { on: 'args', type: 'callDepth', value: 20 } };
    activateProbeRules([walkRule]);
    const late = load(`exports.down = function down(n, at) { if (n === at) exports.apply(); return n === 0 ? 0 : 1 + exports.down(n - 1, at); };`);
    late.exports.apply = () => activateProbeRules([walkRule, { id: 'l', probe: { package: late.name, function: 'exports.down' }, mode: 'block', check: { on: 'args', type: 'callDepth', value: 20 } }]);
    expect(outcome(() => runInProbeRequest(request, () => late.exports.down(30, 15)))).toBe('blocked');
    activateProbeRules([{ id: 'a', probe: { package: name, function: 'exports.walkAsync' }, mode: 'block', check: { on: 'args', type: 'callDepth', value: 20 } }]);
    const tick = () => new Promise((r) => setImmediate(r));
    await expect(runInProbeRequest(request, () => lib.walkAsync(19, tick))).resolves.toBe(19);
    await expect(runInProbeRequest(request, () => lib.walkAsync(25, tick))).rejects.toMatchObject({ code: 'PATCHSTACK_PROBE_BLOCKED' });
    // Two chains of one request: their calls add up to the count, and each is then read from the stack.
    await expect(runInProbeRequest(request, () => Promise.all([lib.walkAsync(15, tick), lib.walkAsync(15, tick)]))).resolves.toEqual([15, 15]);
  });

  it('is read at the call itself only', () => {
    expect(checkProblem({ on: 'args', type: 'callDepth', value: 64 })).toBeNull();
    expect(checkProblem({ on: 'arg:0', type: 'callDepth', value: 64 })).toMatch(/on is args/);
    expect(checkProblem({ on: 'args', type: 'callDepth', value: -1 })).toMatch(/non-negative/);
    expect(checkProblem({ on: 'args', type: 'callDepth', value: 257 })).toMatch(/up to 256/);
  });

  it('puts Error\'s stack settings back, and is inconclusive where the stack cannot be read that far', async () => {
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
    // A deep stack of other frames above a shallow call: more than 16 frames per level, so the rest of the
    // stack is read too, and the one call counted.
    const { exports: wrap } = load(`exports.nest = function nest(n, f) { return n === 0 ? f() : exports.nest(n - 1, f); };`);
    events.length = 0;
    expect(wrap.nest(200, () => lib.walk(0))).toBe(0);
    expect(events.filter((e) => e.ruleId === 'w')).toEqual([]);
    // A stack longer than the frames read at most is past a bound: a block rule blocks.
    // Run from a fresh turn, so the test runner's own frames leave room for 4,200 more.
    expect(await new Promise((resolve) => setImmediate(() => resolve(outcome(() => wrap.nest(4200, () => lib.walk(0))))))).toBe('blocked');
    expect(events.some((e) => e.ruleId === 'w' && e.inconclusive && e.blocked)).toBe(true);
  });

  it('blocks a deep recursion whose levels each pass through more than 16 helpers', () => {
    const helpers = Array.from({ length: 20 }, (_, i) => `function h${i}(n) { return ${i === 19 ? 'exports.parse(n - 1)' : `h${i + 1}(n)`}; }`).join('\n');
    const { name, exports: lib } = load(`${helpers}\nexports.parse = function parse(n) { if (n === 0) return 0; return 1 + h0(n); };`);
    activateProbeRules([{ id: 'deep', probe: { package: name, function: 'exports.parse' }, mode: 'block', outsideRequest: 'block', check: { on: 'args', type: 'callDepth', value: 20 } }]);
    expect(lib.parse(19)).toBe(19);
    expect(outcome(() => lib.parse(60))).toBe('blocked');
    expect(lib.parse(5)).toBe(5);
  });
});
