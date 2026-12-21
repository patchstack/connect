import { describe, it, expect, beforeEach } from 'vitest';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { activateProbeRules, configureProbes, deactivateProbeRules } from '../../src/protect/probes/runtime.js';
import { resetProbeGlobals } from './helpers.js';

// Patch rules for the advisories whose upstream fix changes behaviour rather than rejecting input: each
// case is the vulnerable function, simplified to the code the fix touched, and the fixed version of it.
// With the rule active the vulnerable function must answer every input exactly as the fixed one does,
// the input the fix is about included; with no rule it must not.

interface Case {
  id: string;
  title: string;
  /** The probe the rule targets, by function name. */
  fn: string;
  vulnerable: string;
  fixed: string;
  rule: { check: unknown; patch: unknown[] };
  /** Exercise the module with one input; the result must be plain data. */
  call: (mod: any, input: any) => unknown;
  inputs: unknown[];
  returnProbes?: boolean;
}

const cases: Case[] = [
  {
    id: 'GHSA-gp8f',
    title: 'Next.js: an internal routing header reaching an SSG route poisons its cache',
    fn: 'exports.renderSsg',
    vulnerable: `exports.renderSsg = function renderSsg(req) { const m = req.headers['x-now-route-matches']; return 'cache:' + (m || req.path); };`,
    fixed: `exports.renderSsg = function renderSsg(req) { return 'cache:' + req.path; };`,
    rule: {
      check: { on: 'arg:0.headers.x-now-route-matches', type: 'present' },
      patch: [{ op: 'delete', at: 'arg:0.headers', keys: ['x-now-route-matches'] }],
    },
    call: (m, headers) => m.renderSsg({ path: '/page', headers }),
    inputs: [{ 'x-now-route-matches': '/other' }, { accept: 'text/html' }],
  },
  {
    id: 'GHSA-67rr',
    title: 'Next.js: a data request for a page caches the JSON in place of the page',
    fn: 'exports.isCacheable',
    vulnerable: `exports.isCacheable = function isCacheable(req) { return true; };`,
    fixed: `exports.isCacheable = function isCacheable(req) { return !req.query.__nextDataReq || req.isData === true; };`,
    rule: {
      check: { all: [{ on: 'arg:0.query.__nextDataReq', type: 'present' }, { not: { on: 'arg:0.isData', type: 'equals', value: true } }] },
      patch: [{ op: 'return', value: false }],
    },
    call: (m, req) => m.isCacheable(req),
    inputs: [{ query: { __nextDataReq: '1' } }, { query: { __nextDataReq: '1' }, isData: true }, { query: {} }],
  },
  ...['GHSA-9wv6', 'GHSA-rhx6'].map((id): Case => ({
    id,
    title: 'path-to-regexp 0.1.x: a route with two parameters in one segment backtracks on a long path',
    fn: 'exports.match',
    // The regular expression's cost stands in as a marker: the fix makes such a route not match.
    vulnerable: `exports.match = function match(route, path) { if (route.twoParams && path.length >= 256) return 'backtracked'; return path.startsWith(route.prefix); };`,
    fixed: `exports.match = function match(route, path) { if (route.twoParams && path.length >= 256) return false; return path.startsWith(route.prefix); };`,
    rule: {
      check: { all: [{ on: 'arg:0.twoParams', type: 'truthy' }, { on: 'arg:1', type: 'maxLength', value: 255 }] },
      patch: [{ op: 'return', value: false }],
    },
    call: (m, [route, path]) => m.match(route, path),
    inputs: [[{ twoParams: true, prefix: '/a' }, `/a-${'b'.repeat(300)}`], [{ twoParams: true, prefix: '/a' }, '/a-b'], [{ prefix: '/a' }, `/a${'x'.repeat(300)}`]],
  })),
  {
    id: 'GHSA-43fc',
    title: 'axios: mergeConfig copies a __proto__ key onto the merged config',
    fn: 'computeConfigValue',
    vulnerable: `
      function computeConfigValue(out, prop, value) { out[prop] = value; }
      exports.mergeConfig = function mergeConfig(a, b) { const out = {}; for (const k of Object.keys(b)) computeConfigValue(out, k, b[k]); return out; };`,
    fixed: `
      function computeConfigValue(out, prop, value) { if (prop === '__proto__' || prop === 'constructor' || prop === 'prototype') return; out[prop] = value; }
      exports.mergeConfig = function mergeConfig(a, b) { const out = {}; for (const k of Object.keys(b)) computeConfigValue(out, k, b[k]); return out; };`,
    rule: {
      check: { any: ['__proto__', 'constructor', 'prototype'].map((value) => ({ on: 'arg:1', type: 'equals', value })) },
      patch: [{ op: 'return' }],
    },
    call: (m, text) => {
      const out = m.mergeConfig({}, JSON.parse(text));
      return { keys: Object.keys(out), inherited: Object.getPrototypeOf(out) === Object.prototype, polluted: out.polluted };
    },
    inputs: ['{"__proto__":{"polluted":1},"timeout":5}', '{"timeout":5}'],
  },
  {
    id: 'GHSA-mg2h',
    title: 'fastify: a content type in another case or with spaces picks another parser',
    fn: 'exports.getEssenceMediaType',
    vulnerable: `exports.getEssenceMediaType = function getEssenceMediaType(ct) { return ct.split(';')[0]; };`,
    fixed: `exports.getEssenceMediaType = function getEssenceMediaType(ct) { return ct.split(';')[0].trim().toLowerCase(); };`,
    rule: {
      check: { on: 'arg:0', type: 'regex', value: '/[A-Z\\s]/' },
      patch: [{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'lower' }, { fn: 'cut_at', char: ';' }, { fn: 'trim' }] }],
    },
    call: (m, ct) => m.getEssenceMediaType(ct),
    inputs: ['Application/JSON ;charset=utf-8', ' text/plain', 'application/json; charset=utf-8', 'application/json'],
  },
  {
    id: 'GHSA-6hw5 (duplicate slashes)',
    title: '@fastify/express: an Express middleware path is matched on the raw URL, before Fastify normalises it',
    fn: 'exports.expressPath',
    vulnerable: `exports.expressPath = function expressPath(req, config) { return req.raw.url; };`,
    fixed: `exports.expressPath = function expressPath(req, config) { let u = req.raw.url; if (config.ignoreDuplicateSlashes) u = u.replace(/\\/+/g, '/'); if (config.useSemicolonDelimiter) u = u.split(';')[0]; return u; };`,
    rule: {
      check: { all: [{ on: 'arg:1.ignoreDuplicateSlashes', type: 'truthy' }, { on: 'arg:0.raw.url', type: 'regex', value: '/\\/\\//' }] },
      patch: [{ op: 'rewrite', at: 'arg:0.raw.url', steps: [{ fn: 'collapse', char: '/' }] }],
    },
    call: (m, url) => m.expressPath({ raw: { url } }, { ignoreDuplicateSlashes: true }),
    inputs: ['//admin', '/admin//panel', '/public'],
  },
  {
    id: 'GHSA-6hw5 (semicolon)',
    title: '@fastify/express: a semicolon delimiter Fastify honours, Express does not',
    fn: 'exports.expressPath',
    vulnerable: `exports.expressPath = function expressPath(req, config) { return req.raw.url; };`,
    fixed: `exports.expressPath = function expressPath(req, config) { let u = req.raw.url; if (config.ignoreDuplicateSlashes) u = u.replace(/\\/+/g, '/'); if (config.useSemicolonDelimiter) u = u.split(';')[0]; return u; };`,
    rule: {
      check: { all: [{ on: 'arg:1.useSemicolonDelimiter', type: 'truthy' }, { on: 'arg:0.raw.url', type: 'regex', value: '/;/' }] },
      patch: [{ op: 'rewrite', at: 'arg:0.raw.url', steps: [{ fn: 'cut_at', char: ';' }] }],
    },
    call: (m, url) => m.expressPath({ raw: { url } }, { useSemicolonDelimiter: true }),
    inputs: ['/admin;x', '/public'],
  },
  {
    id: 'GHSA-gwhp',
    title: '@fastify/reply-from: hop-by-hop headers the client names in Connection are forwarded',
    fn: 'exports.buildHeaders',
    vulnerable: `exports.buildHeaders = function buildHeaders(headers) { return Object.keys(headers).sort().join(','); };`,
    fixed: `exports.buildHeaders = function buildHeaders(headers) { const h = { ...headers }; const listed = String(h.connection || '').split(',').map((s) => s.trim().toLowerCase()); delete h.connection; for (const k of Object.keys(h)) if (listed.includes(k.toLowerCase())) delete h[k]; return Object.keys(h).sort().join(','); };`,
    rule: {
      check: { on: 'arg:0.connection', type: 'present' },
      patch: [{ op: 'delete', at: 'arg:0', keys: ['connection'], keys_from: 'arg:0.connection' }],
    },
    call: (m, headers) => m.buildHeaders(headers),
    inputs: [{ connection: 'keep-alive, X-Internal-Auth', 'x-internal-auth': 'secret', host: 'a' }, { host: 'a', accept: '*/*' }],
  },
  {
    id: 'GHSA-qh8j',
    title: 'Astro: a Host header with an invalid port throws while the request URL is built',
    fn: 'exports.requestUrl',
    vulnerable: `exports.requestUrl = function requestUrl(host, path) { return new URL(path, 'http://' + host).href; };`,
    fixed: `exports.requestUrl = function requestUrl(host, path) { const port = host.split(':')[1]; if (port !== undefined && !(/^\\d+$/.test(port) && Number(port) <= 65535)) host = 'localhost'; return new URL(path, 'http://' + host).href; };`,
    rule: {
      check: { on: 'arg:0', type: 'regex', value: '/:(?:\\d{6,}|[7-9]\\d{4}|6[6-9]\\d{3}|65[6-9]\\d{2}|655[4-9]\\d|6553[6-9])$/' },
      patch: [{ op: 'set', at: 'arg:0', value: 'localhost' }],
    },
    call: (m, host) => {
      try {
        return m.requestUrl(host, '/a');
      } catch (e) {
        return `threw ${(e as Error).name}`;
      }
    },
    inputs: ['example.com:99999', 'example.com:65536', 'example.com:8080', 'example.com'],
  },
  {
    id: 'GHSA-9583',
    title: 'React Router: a file session id with path segments reads a file outside the session folder',
    fn: 'exports.getFile',
    vulnerable: `exports.getFile = function getFile(dir, id) { return dir + '/' + id; };`,
    fixed: `exports.getFile = function getFile(dir, id) { if (!/^[0-9a-f]{16}$/.test(id)) return null; return dir + '/' + id; };`,
    rule: {
      check: { not: { on: 'arg:1', type: 'regex', value: '/^[0-9a-f]{16}$/' } },
      patch: [{ op: 'return', value: null }],
    },
    call: (m, id) => m.getFile('/sessions', id),
    inputs: ['../../etc/passwd', '0123456789abcdef'],
  },
  {
    id: 'GHSA-x8j4',
    title: 'React Router: a run of trailing slashes makes path matching backtrack',
    fn: 'exports.matchPath',
    vulnerable: `exports.matchPath = function matchPath(pattern, pathname) { if (/\\/{1024,}/.test(pathname)) return 'backtracked'; return pathname.replace(/\\/+$/, '') === pattern; };`,
    fixed: `exports.matchPath = function matchPath(pattern, pathname) { pathname = pathname.replace(/\\/\\/+/g, '/'); return pathname.replace(/\\/+$/, '') === pattern; };`,
    rule: {
      check: { on: 'arg:1', type: 'regex', value: '/(?:^|[^\\/])\\/{1024}/' },
      patch: [{ op: 'rewrite', at: 'arg:1', steps: [{ fn: 'collapse', char: '/' }] }],
    },
    call: (m, p) => m.matchPath('/a', p),
    inputs: [`/a${'/'.repeat(2000)}`, '/a/', '/b'],
  },
  {
    id: 'GHSA-g5m6',
    title: 'SvelteKit: a GET or HEAD request keeps its body',
    fn: 'exports.getRequest',
    vulnerable: `exports.getRequest = function getRequest(opts) { return { method: opts.method, body: opts.body }; };`,
    fixed: `exports.getRequest = function getRequest(opts) { return { method: opts.method, body: ['POST', 'PUT', 'PATCH'].includes(opts.method) ? opts.body : undefined }; };`,
    rule: {
      check: { all: [{ on: 'arg:0.body', type: 'present' }, { not: { on: 'arg:0.method', type: 'regex', value: '/^(?:POST|PUT|PATCH)$/' } }] },
      patch: [{ op: 'set', at: 'arg:0.body', generator: 'undefined', type: 'undefined' }],
    },
    call: (m, [method, body]) => m.getRequest({ method, body }),
    inputs: [['GET', 'smuggled'], ['HEAD', 'x'], ['POST', 'form=1']],
  },
  {
    id: 'GHSA-qx66',
    title: 'TanStack Start: a server function payload carries result, error and context from the client',
    fn: 'exports.readPayload',
    vulnerable: `exports.readPayload = function readPayload(payload) { return JSON.stringify(payload); };`,
    fixed: `exports.readPayload = function readPayload(payload) { const p = { ...payload }; delete p.result; delete p.error; delete p.sendContext; return JSON.stringify(p); };`,
    rule: {
      check: { any: ['result', 'error', 'sendContext'].map((k) => ({ on: `arg:0.${k}`, type: 'present' })) },
      patch: [{ op: 'delete', at: 'arg:0', keys: ['result', 'error', 'sendContext'] }],
    },
    call: (m, p) => m.readPayload(p),
    inputs: [{ data: 1, result: '<script>', sendContext: { admin: true } }, { data: 1 }],
  },
  {
    id: 'GHSA-mm7m',
    title: 'Nuxt: route rules are matched case-sensitively, so another case misses them',
    fn: 'exports.getRouteRules',
    vulnerable: `const rules = { '/admin': { auth: true } }; exports.getRouteRules = function getRouteRules(event) { return rules[event.path] || {}; };`,
    fixed: `const rules = { '/admin': { auth: true } }; exports.getRouteRules = function getRouteRules(event) { return rules[event.path.toLowerCase()] || {}; };`,
    rule: {
      check: { on: 'arg:0.path', type: 'regex', value: '/[A-Z]/' },
      patch: [{ op: 'rewrite', at: 'arg:0.path', steps: [{ fn: 'lower' }] }],
    },
    call: (m, path) => m.getRouteRules({ path }),
    inputs: ['/ADMIN', '/Admin', '/admin', '/public'],
  },
  {
    id: 'GHSA-22cc',
    title: 'h3: CR or LF in a server-sent event id or name starts another field',
    fn: 'exports.formatEvent',
    vulnerable: `exports.formatEvent = function formatEvent(msg) { let s = ''; if (msg.id) s += 'id: ' + msg.id + '\\n'; if (msg.event) s += 'event: ' + msg.event + '\\n'; return s + 'data: ' + msg.data + '\\n\\n'; };`,
    fixed: `exports.formatEvent = function formatEvent(msg) { const clean = (v) => String(v).replace(/[\\r\\n]/g, ''); let s = ''; if (msg.id) s += 'id: ' + clean(msg.id) + '\\n'; if (msg.event) s += 'event: ' + clean(msg.event) + '\\n'; return s + 'data: ' + msg.data + '\\n\\n'; };`,
    rule: {
      check: { any: [{ on: 'arg:0.id', type: 'regex', value: '/[\\r\\n]/' }, { on: 'arg:0.event', type: 'regex', value: '/[\\r\\n]/' }] },
      patch: [
        { op: 'rewrite', at: 'arg:0.id', steps: [{ fn: 'strip', pattern: '/[\\r\\n]/' }] },
        { op: 'rewrite', at: 'arg:0.event', steps: [{ fn: 'strip', pattern: '/[\\r\\n]/' }] },
      ],
    },
    call: (m, msg) => m.formatEvent(msg),
    inputs: [{ id: '1\r\ndata: injected', data: 'x' }, { event: 'tick\nretry: 1', data: 'x' }, { id: '2', event: 'tick', data: 'x' }],
  },
  {
    id: 'GHSA-v2wj',
    title: 'Vite dev server: a query string keeps a denied file from matching fs.deny',
    fn: 'exports.isServerAccessDeniedForTransform',
    vulnerable: `exports.isServerAccessDeniedForTransform = function isServerAccessDeniedForTransform(config, id) { return config.deny.some((d) => id === d || id.endsWith('/' + d)); };`,
    fixed: `exports.isServerAccessDeniedForTransform = function isServerAccessDeniedForTransform(config, id) { id = id.split('?')[0]; return config.deny.some((d) => id === d || id.endsWith('/' + d)); };`,
    rule: {
      check: { on: 'arg:1', type: 'regex', value: '/\\?/' },
      patch: [{ op: 'rewrite', at: 'arg:1', steps: [{ fn: 'cut_at', char: '?' }] }],
    },
    call: (m, id) => m.isServerAccessDeniedForTransform({ deny: ['.env'] }, id),
    inputs: ['/app/.env?raw', '/app/.env', '/app/main.js?import'],
  },
  {
    id: 'GHSA-96hv',
    title: 'ws: a message in very many tiny fragments grows without bound',
    fn: 'Receiver.getData',
    vulnerable: `exports.Receiver = class Receiver { constructor(n) { this._fragments = new Array(n).fill(0); } getData(cb) { this._fragments.push(0); cb(null); } };`,
    fixed: `exports.Receiver = class Receiver { constructor(n) { this._fragments = new Array(n).fill(0); } getData(cb) { if (this._fragments.length >= 1000) { const e = new Error('Too many fragments'); e.code = 'WS_ERR_TOO_MANY_FRAGMENTS'; return cb(e); } this._fragments.push(0); cb(null); } };`,
    rule: {
      check: { on: 'this._fragments', type: 'maxLength', value: 999 },
      patch: [{ op: 'callback_error', callback: 'arg:0', code: 'WS_ERR_TOO_MANY_FRAGMENTS', message: 'Too many fragments' }],
    },
    // ws calls back from its parser loop; the patched error arrives on a later tick, as the fixed one may.
    call: async (m, n) => {
      const r = new m.Receiver(n);
      let got: any = 'not called';
      r.getData((e: any) => (got = e ? { code: e.code, message: e.message } : null));
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { got, fragments: r._fragments.length };
    },
    inputs: [1000, 5000, 3],
  },
  {
    id: 'GHSA-g5hg',
    title: 'multer: a file part with no field name throws in the busboy listener',
    fn: 'exports.onFile',
    vulnerable: `exports.onFile = function onFile(fieldname, allowed) { if (!allowed.includes(fieldname) && fieldname !== undefined) return { error: 'LIMIT_UNEXPECTED_FILE' }; return { stored: fieldname.toUpperCase() }; };`,
    // The fix aborts the upload with its own code; the patch makes multer's unexpected-field error fire.
    fixed: `exports.onFile = function onFile(fieldname, allowed) { if (fieldname == null) return { error: 'LIMIT_UNEXPECTED_FILE' }; if (!allowed.includes(fieldname)) return { error: 'LIMIT_UNEXPECTED_FILE' }; return { stored: fieldname.toUpperCase() }; };`,
    rule: {
      check: { on: 'arg:0', type: 'absent' },
      patch: [{ op: 'set', at: 'arg:0', value: '', type: 'string' }],
    },
    call: (m, name) => {
      try {
        return m.onFile(name, ['avatar']);
      } catch (e) {
        return `threw ${(e as Error).name}`;
      }
    },
    inputs: [undefined, 'avatar', 'other'],
  },
  {
    id: 'GHSA-wm7h',
    title: 'dicer: a part header that starts with a folded line throws in the parser',
    fn: 'HeaderParser.parse',
    vulnerable: `exports.HeaderParser = class HeaderParser { constructor(b) { this.buffer = b; } parse() { const lines = this.buffer.split('\\r\\n'); if (/^[ \\t]/.test(lines[0])) throw new TypeError('no header to continue'); return lines.filter(Boolean).map((l) => l.split(':')[0]); } };`,
    fixed: `exports.HeaderParser = class HeaderParser { constructor(b) { this.buffer = b; } parse() { const lines = this.buffer.replace(/^(?:\\r\\n)*[ \\t]+/, '').split('\\r\\n'); return lines.filter(Boolean).map((l) => l.split(':')[0]); } };`,
    rule: {
      check: { on: 'this.buffer', type: 'regex', value: '/^(?:\\r\\n)*[ \\t]/' },
      patch: [{ op: 'rewrite', at: 'this.buffer', in_place: true, steps: [{ fn: 'replace', pattern: '/^(?:\\r\\n){0,64}[ \\t]{1,64}/', with: '' }] }],
    },
    call: (m, b) => {
      try {
        return new m.HeaderParser(b).parse();
      } catch (e) {
        return `threw ${(e as Error).name}`;
      }
    },
    inputs: ['\r\n  Content-Type: x\r\nA: b', 'Content-Type: x\r\nA: b'],
  },
  {
    id: 'GHSA-hpp2',
    title: '@fastify/multipart: no default limit on the number of parts',
    fn: 'exports.fastifyMultipart',
    vulnerable: `exports.fastifyMultipart = function fastifyMultipart(fastify, options) { return { parts: options.limits && options.limits.parts !== undefined ? options.limits.parts : Infinity }; };`,
    fixed: `exports.fastifyMultipart = function fastifyMultipart(fastify, options) { return { parts: options.limits && options.limits.parts !== undefined ? options.limits.parts : 1000 }; };`,
    rule: {
      check: { on: 'arg:1.limits.parts', type: 'absent' },
      patch: [
        { op: 'set', at: 'arg:1.limits', value: {}, if_absent: true },
        { op: 'set', at: 'arg:1.limits.parts', value: 1000, if_absent: true },
      ],
    },
    call: (m, options) => m.fastifyMultipart({}, options),
    inputs: [{}, { limits: { fileSize: 10 } }, { limits: { parts: 5 } }],
  },
  {
    id: 'GHSA-mvf2',
    title: 'fast-jwt: a PEM public key with leading whitespace is used as an HMAC secret',
    fn: 'exports.prepareKey',
    vulnerable: `exports.prepareKey = function prepareKey(key) { return key.startsWith('-----BEGIN') ? 'public-key' : 'hmac-secret'; };`,
    fixed: `exports.prepareKey = function prepareKey(key) { key = key.trim(); return key.startsWith('-----BEGIN') ? 'public-key' : 'hmac-secret'; };`,
    rule: {
      check: { on: 'arg:0', type: 'regex', value: '/^\\s+-----BEGIN/' },
      patch: [{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'trim' }] }],
    },
    call: (m, key) => m.prepareKey(key),
    inputs: ['\n -----BEGIN PUBLIC KEY-----\nMIIB', '-----BEGIN PUBLIC KEY-----\nMIIB', 'shared-secret'],
  },
  {
    id: 'GHSA-vqx2',
    title: 'Clerk: an encoded or doubled slash keeps a protected path from matching',
    fn: 'exports.isProtected',
    vulnerable: `exports.isProtected = function isProtected(path) { return path.startsWith('/admin'); };`,
    fixed: `exports.isProtected = function isProtected(path) { path = decodeURIComponent(path).replace(/\\/+/g, '/'); return path.startsWith('/admin'); };`,
    rule: {
      check: { on: 'arg:0', type: 'regex', value: '/%|\\/\\//' },
      patch: [{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'percent_decode' }, { fn: 'collapse', char: '/' }] }],
    },
    call: (m, p) => m.isProtected(p),
    inputs: ['//admin', '/%61dmin/users', '/admin', '/public%20page'],
  },
  {
    id: 'GHSA-jqcg',
    title: 'proxy-addr: an IPv4-mapped IPv6 address does not match an IPv4 trusted range',
    fn: 'exports.compileTrust.trust',
    vulnerable: `exports.compileTrust = function compileTrust(list) { return function trust(addr) { return list.includes(addr); }; };`,
    fixed: `exports.compileTrust = function compileTrust(list) { return function trust(addr) { const m = /^::ffff:(\\d+\\.\\d+\\.\\d+\\.\\d+)$/i.exec(addr); return list.includes(m ? m[1] : addr); }; };`,
    rule: {
      check: { on: 'arg:0', type: 'regex', value: '/^::ffff:\\d/i' },
      patch: [{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'replace', pattern: '/^::ffff:(\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})$/i', with: '$1' }] }],
    },
    call: (m, addr) => m.compileTrust(['10.0.0.1'])(addr),
    inputs: ['::ffff:10.0.0.1', '::FFFF:10.0.0.2', '10.0.0.1', '::1'],
  },
  {
    id: 'GHSA-fjxv',
    title: 'form-data: a multipart boundary from Math.random',
    fn: 'FormData._generateBoundary',
    vulnerable: `exports.FormData = class FormData { _generateBoundary() { let b = '--------------------------'; for (let i = 0; i < 24; i++) b += Math.floor(Math.random() * 10).toString(16); this._boundary = b; } };`,
    fixed: `const { randomBytes } = require('node:crypto'); exports.FormData = class FormData { _generateBoundary() { this._boundary = '--------------------------' + randomBytes(12).toString('hex'); } };`,
    rule: {
      check: { on: 'this', type: 'present' },
      patch: [
        { op: 'set', at: 'this._boundary', generator: 'random_hex', length: 24, in_place: true },
        { op: 'rewrite', at: 'this._boundary', in_place: true, steps: [{ fn: 'replace', pattern: '/^([0-9a-f]{24})$/', with: '--------------------------$1' }] },
        { op: 'return' },
      ],
    },
    // Random either way: the shape and the alphabet are compared. Math.random gives only 0-9.
    call: (m) => {
      const values = Array.from({ length: 40 }, () => {
        const f = new m.FormData();
        f._generateBoundary();
        return f._boundary as string;
      });
      return { shape: [...new Set(values.map((v) => v.replace(/[0-9a-f]/g, 'h')))], usesLetters: values.some((v) => /[a-f]/.test(v.slice(26))) };
    },
    inputs: [null],
  },
  {
    id: 'GHSA-26w7',
    title: 'Astro: an AVIF reaches the native decoder; serve it unoptimised, as Next.js does',
    fn: 'exports.transform',
    vulnerable: `exports.transform = function transform(input, format) { return { bytes: 'optimised:' + input, decoder: format }; };`,
    fixed: `exports.transform = function transform(input, format) { if (format === 'avif') return input; return { bytes: 'optimised:' + input, decoder: format }; };`,
    rule: {
      check: { on: 'arg:1', type: 'equals', value: 'avif' },
      patch: [{ op: 'return', from: 'arg:0' }],
    },
    call: (m, [input, format]) => m.transform(input, format),
    inputs: [['raw-bytes', 'avif'], ['raw-bytes', 'png']],
  },
];

// Option overrides: a setting the application passed is replaced by a safe one before the library reads it.
const overrides: Case[] = [
  {
    id: 'fast-jwt algorithms',
    title: 'fast-jwt: a verifier for a public key, created without an algorithm list, accepts HMAC',
    fn: 'exports.createVerifier',
    vulnerable: `exports.createVerifier = function createVerifier(options) { const algs = options.algorithms || ['HS256', 'RS256']; return (alg) => algs.includes(alg); };`,
    fixed: `exports.createVerifier = function createVerifier(options) { const algs = options.algorithms || (options.key.startsWith('-----BEGIN') ? ['RS256'] : ['HS256']); return (alg) => algs.includes(alg); };`,
    rule: {
      check: { all: [{ on: 'arg:0.algorithms', type: 'absent' }, { on: 'arg:0.key', type: 'regex', value: '/^-----BEGIN/' }] },
      patch: [{ op: 'set', at: 'arg:0.algorithms', value: ['RS256'], if_absent: true }],
    },
    call: (m, [key, alg]) => m.createVerifier({ key })(alg),
    inputs: [['-----BEGIN PUBLIC KEY-----', 'HS256'], ['-----BEGIN PUBLIC KEY-----', 'RS256'], ['secret', 'HS256']],
  },
  {
    id: 'proxy-addr trust',
    title: 'proxy-addr: "trust proxy" set to true trusts every hop; held to loopback',
    fn: 'exports.compile',
    vulnerable: `exports.compile = function compile(val) { return val === true ? () => true : (addr) => addr === '127.0.0.1'; };`,
    fixed: `exports.compile = function compile(val) { if (val === true) val = 'loopback'; return val === true ? () => true : (addr) => addr === '127.0.0.1'; };`,
    rule: {
      check: { on: 'arg:0', type: 'equals', value: true },
      patch: [{ op: 'set', at: 'arg:0', value: 'loopback', type: 'string' }],
    },
    call: (m, [val, addr]) => m.compile(val)(addr),
    inputs: [[true, '203.0.113.9'], [true, '127.0.0.1'], ['loopback', '203.0.113.9']],
  },
  {
    id: 'Next.js image optimisation',
    title: 'Next.js: serve the image unoptimised instead of a 403 when its type reaches vulnerable native code',
    fn: 'exports.optimizeImage',
    vulnerable: `exports.optimizeImage = async function optimizeImage({ buffer, contentType }) { return 'optimised:' + buffer; };`,
    fixed: `exports.optimizeImage = async function optimizeImage({ buffer, contentType }) { if (contentType === 'image/svg+xml') return buffer; return 'optimised:' + buffer; };`,
    rule: {
      check: { on: 'arg:0.contentType', type: 'equals', value: 'image/svg+xml' },
      patch: [{ op: 'return', from: 'arg:0.buffer' }],
    },
    call: (m, [buffer, contentType]) => m.optimizeImage({ buffer, contentType }),
    inputs: [['<svg/>', 'image/svg+xml'], ['png-bytes', 'image/png']],
  },
];

function load(source: string, name: string, instrument: boolean): any {
  const dir = `/app/node_modules/${name}`;
  const code = instrument
    ? transformProbes(source, { file: `${dir}/index.js`, package: { name, version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true })!.code
    : source;
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports, require) {${code}\n})`)(module, module.exports, require);
  return module.exports;
}

const settle = async (value: unknown) => (value instanceof Promise ? await value : value);

describe('patch rules reproduce the fixed versions', () => {
  let events: any[];
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    events = [];
    configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: false });
  });

  for (const c of [...cases, ...overrides]) {
    it(`${c.id}: ${c.title}`, async () => {
      const name = `mock-${c.id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '')}`;
      const vulnerable = load(c.vulnerable, name, true);
      const fixed = load(c.fixed, `${name}-fixed`, false);
      const rule = { id: c.id, probe: { package: name, function: c.fn }, action: 'patch', mode: 'block', ...c.rule };
      const results = async (mod: any) => Promise.all(c.inputs.map(async (input) => settle(c.call(mod, structuredClone(input)))));
      const expected = await results(fixed);
      // Without the rule, the vulnerable version answers some input differently.
      expect(await results(vulnerable)).not.toEqual(expected);
      // In monitor mode, the patch is only reported.
      const monitored = activateProbeRules([{ ...rule, mode: 'monitor' }]);
      expect(monitored.rejected).toEqual([]);
      expect(monitored.active).toHaveLength(1);
      expect(await results(vulnerable)).not.toEqual(expected);
      expect(events.some((e) => e.action === 'patch' && e.patched === false && !e.patchError)).toBe(true);
      // Enforced, every input is answered as the fixed version answers it.
      events = [];
      activateProbeRules([rule]);
      expect(await results(vulnerable)).toEqual(expected);
      expect(events.filter((e) => e.patchError)).toEqual([]);
      expect(events.some((e) => e.patched === true)).toBe(true);
    });
  }
});
