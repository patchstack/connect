import { describe, it, expect, beforeEach } from 'vitest';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { activateProbeRules, configureProbes, deactivateProbeRules } from '../../src/protect/probes/runtime.js';
import { resetProbeGlobals } from './helpers.js';

// Patch rules that change behaviour rather than reject input: each case is a small function and a version
// of it that behaves as intended. With the rule active the first must answer every input exactly as the
// second does, the input the rule is about included; with no rule it must not.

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
    id: 'delete-header',
    title: 'a debug header reaching a page renderer turns on verbose output',
    fn: 'exports.renderPage',
    vulnerable: `exports.renderPage = function renderPage(req) { return (req.headers['x-debug-render'] ? 'verbose:' : 'page:') + req.path; };`,
    fixed: `exports.renderPage = function renderPage(req) { return 'page:' + req.path; };`,
    rule: {
      check: { on: 'arg:0.headers.x-debug-render', type: 'present' },
      patch: [{ op: 'delete', at: 'arg:0.headers', keys: ['x-debug-render'] }],
    },
    call: (m, headers) => m.renderPage({ path: '/pricing', headers }),
    inputs: [{ 'x-debug-render': '1' }, { 'accept-language': 'nl' }],
  },
  {
    id: 'return-value',
    title: 'a preview request is stored in the shared cache',
    fn: 'exports.shouldCache',
    vulnerable: `exports.shouldCache = function shouldCache(req) { return true; };`,
    fixed: `exports.shouldCache = function shouldCache(req) { return !req.cookies.preview || req.role === 'editor'; };`,
    rule: {
      check: { all: [{ on: 'arg:0.cookies.preview', type: 'present' }, { not: { on: 'arg:0.role', type: 'equals', value: 'editor' } }] },
      patch: [{ op: 'return', value: false }],
    },
    call: (m, req) => m.shouldCache(req),
    inputs: [{ cookies: { preview: 'on' } }, { cookies: { preview: 'on' }, role: 'editor' }, { cookies: {} }],
  },
  ...['return-false', 'return-false, a second rule'].map((id): Case => ({
    id,
    title: 'a glob with nested alternatives expands without bound on a long name',
    fn: 'exports.globMatch',
    // The expansion's cost stands in as a marker: the intended version makes such a glob not match.
    vulnerable: `exports.globMatch = function globMatch(glob, name) { if (glob.nested && name.length >= 128) return 'expanded'; return name.endsWith(glob.suffix); };`,
    fixed: `exports.globMatch = function globMatch(glob, name) { if (glob.nested && name.length >= 128) return false; return name.endsWith(glob.suffix); };`,
    rule: {
      check: { all: [{ on: 'arg:0.nested', type: 'truthy' }, { on: 'arg:1', type: 'maxLength', value: 127 }] },
      patch: [{ op: 'return', value: false }],
    },
    call: (m, [glob, name]) => m.globMatch(glob, name),
    inputs: [[{ nested: true, suffix: '.md' }, `${'c'.repeat(200)}.md`], [{ nested: true, suffix: '.md' }, 'readme.md'], [{ suffix: '.md' }, `${'d'.repeat(200)}.md`]],
  })),
  {
    id: 'return-early',
    title: 'a defaults merge assigns keys that start with two underscores',
    fn: 'assignKey',
    vulnerable: `
      function assignKey(target, key, value) { target[key] = value; }
      exports.applyDefaults = function applyDefaults(base, extra) { const t = { ...base }; for (const k of Object.keys(extra)) assignKey(t, k, extra[k]); return t; };`,
    fixed: `
      function assignKey(target, key, value) { if (key.startsWith('__')) return; target[key] = value; }
      exports.applyDefaults = function applyDefaults(base, extra) { const t = { ...base }; for (const k of Object.keys(extra)) assignKey(t, k, extra[k]); return t; };`,
    rule: {
      check: { on: 'arg:1', type: 'startsWith', value: '__' },
      patch: [{ op: 'return' }],
    },
    call: (m, text) => {
      const t = m.applyDefaults({ color: 'blue' }, JSON.parse(text));
      return { keys: Object.keys(t), admin: t.admin ?? null, plain: Object.getPrototypeOf(t) === Object.prototype };
    },
    inputs: ['{"__proto__":{"admin":true},"size":2}', '{"__defineSetter__":1,"size":2}', '{"size":2}'],
  },
  {
    id: 'rewrite-steps',
    title: 'an encoding name with padding or capitals misses the decoder table',
    fn: 'exports.decoderFor',
    vulnerable: `const table = { 'utf-8': 'U', latin1: 'L' }; exports.decoderFor = function decoderFor(name) { return table[name] || 'fallback'; };`,
    fixed: `const table = { 'utf-8': 'U', latin1: 'L' }; exports.decoderFor = function decoderFor(name) { return table[name.trim().toLowerCase()] || 'fallback'; };`,
    rule: {
      check: { on: 'arg:0', type: 'regex', value: '/[A-Z]|^\\s|\\s$/' },
      patch: [{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'trim' }, { fn: 'lower' }] }],
    },
    call: (m, name) => m.decoderFor(name),
    inputs: [' UTF-8', 'Latin1 ', 'utf-8', 'koi8'],
  },
  {
    id: 'collapse (duplicate slashes)',
    title: 'a static mount is matched on the raw target, before its slashes are merged',
    fn: 'exports.resolveMount',
    vulnerable: `exports.resolveMount = function resolveMount(req, options) { return req.target; };`,
    fixed: `exports.resolveMount = function resolveMount(req, options) { let t = req.target; if (options.mergeSlashes) t = t.replace(/\\/+/g, '/'); if (options.stripMatrix) t = t.split(';')[0]; return t; };`,
    rule: {
      check: { all: [{ on: 'arg:1.mergeSlashes', type: 'truthy' }, { on: 'arg:0.target', type: 'regex', value: '/\\/\\//' }] },
      patch: [{ op: 'rewrite', at: 'arg:0.target', steps: [{ fn: 'collapse', char: '/' }] }],
    },
    call: (m, target) => m.resolveMount({ target }, { mergeSlashes: true }),
    inputs: ['/files//private', '///files', '/files/a'],
  },
  {
    id: 'cut_at (matrix)',
    title: 'a matrix parameter the mount ignores and the handler reads',
    fn: 'exports.resolveMount',
    vulnerable: `exports.resolveMount = function resolveMount(req, options) { return req.target; };`,
    fixed: `exports.resolveMount = function resolveMount(req, options) { let t = req.target; if (options.mergeSlashes) t = t.replace(/\\/+/g, '/'); if (options.stripMatrix) t = t.split(';')[0]; return t; };`,
    rule: {
      check: { all: [{ on: 'arg:1.stripMatrix', type: 'truthy' }, { on: 'arg:0.target', type: 'regex', value: '/;/' }] },
      patch: [{ op: 'rewrite', at: 'arg:0.target', steps: [{ fn: 'cut_at', char: ';' }] }],
    },
    call: (m, target) => m.resolveMount({ target }, { stripMatrix: true }),
    inputs: ['/files;v=2', '/files/a'],
  },
  {
    id: 'keys_from',
    title: 'a gateway: headers the client lists in Connection reach the backend',
    fn: 'exports.toBackend',
    vulnerable: `exports.toBackend = function toBackend(headers) { return Object.keys(headers).filter((k) => k !== 'connection').sort().join(' '); };`,
    fixed: `exports.toBackend = function toBackend(headers) { const listed = String(headers.connection || '').split(',').map((s) => s.trim().toLowerCase()); return Object.keys(headers).filter((k) => k !== 'connection' && !listed.includes(k.toLowerCase())).sort().join(' '); };`,
    rule: {
      check: { on: 'arg:0.connection', type: 'present' },
      patch: [{ op: 'delete', at: 'arg:0', keys: ['connection'], keys_from: 'arg:0.connection' }],
    },
    call: (m, headers) => m.toBackend(headers),
    inputs: [{ connection: 'upgrade, X-Tenant', 'x-tenant': 'other', 'user-agent': 'u' }, { 'user-agent': 'u', 'x-tenant': 'mine' }],
  },
  {
    id: 'set-value',
    title: 'a locale tag the number formatter cannot read throws while a price is formatted',
    fn: 'exports.formatPrice',
    vulnerable: `exports.formatPrice = function formatPrice(locale, cents) { return new Intl.NumberFormat(locale, { minimumFractionDigits: 2 }).format(cents / 100); };`,
    fixed: `exports.formatPrice = function formatPrice(locale, cents) { if (!/^[a-z]{2}(?:-[A-Z]{2})?$/.test(locale)) locale = 'en'; return new Intl.NumberFormat(locale, { minimumFractionDigits: 2 }).format(cents / 100); };`,
    rule: {
      check: { not: { on: 'arg:0', type: 'regex', value: '/^[a-z]{2}(?:-[A-Z]{2})?$/' } },
      patch: [{ op: 'set', at: 'arg:0', value: 'en' }],
    },
    call: (m, locale) => {
      try {
        return m.formatPrice(locale, 123456);
      } catch (e) {
        return `threw ${(e as Error).name}`;
      }
    },
    inputs: ['en_GB!', 'x', 'nl-NL', 'de'],
  },
  {
    id: 'return-null',
    title: 'an avatar name with path segments reads a file outside the avatar folder',
    fn: 'exports.avatarPath',
    vulnerable: `exports.avatarPath = function avatarPath(dir, name) { return dir + '/' + name; };`,
    fixed: `exports.avatarPath = function avatarPath(dir, name) { if (!/^[a-z0-9_-]{1,32}\\.png$/.test(name)) return null; return dir + '/' + name; };`,
    rule: {
      check: { not: { on: 'arg:1', type: 'regex', value: '/^[a-z0-9_-]{1,32}\\.png$/' } },
      patch: [{ op: 'return', value: null }],
    },
    call: (m, name) => m.avatarPath('/avatars', name),
    inputs: ['../config/app.json', 'robin_2.png'],
  },
  {
    id: 'collapse (long runs)',
    title: 'a run of trailing dots makes a host-name comparison backtrack',
    fn: 'exports.sameHost',
    vulnerable: `exports.sameHost = function sameHost(allowed, host) { if (/\\.{512,}/.test(host)) return 'backtracked'; return host.replace(/\\.+$/, '') === allowed; };`,
    fixed: `exports.sameHost = function sameHost(allowed, host) { host = host.replace(/\\.\\.+/g, '.'); return host.replace(/\\.+$/, '') === allowed; };`,
    rule: {
      check: { on: 'arg:1', type: 'regex', value: '/(?:^|[^.])\\.{512}/' },
      patch: [{ op: 'rewrite', at: 'arg:1', steps: [{ fn: 'collapse', char: '.' }] }],
    },
    call: (m, host) => m.sameHost('shop.test', host),
    inputs: [`shop.test${'.'.repeat(900)}`, 'shop.test.', 'other.test'],
  },
  {
    id: 'set-undefined',
    title: 'an OPTIONS or TRACE request keeps its payload',
    fn: 'exports.outgoing',
    vulnerable: `exports.outgoing = function outgoing(opts) { return { verb: opts.verb, payload: opts.payload }; };`,
    fixed: `exports.outgoing = function outgoing(opts) { return { verb: opts.verb, payload: ['POST', 'PUT'].includes(opts.verb) ? opts.payload : undefined }; };`,
    rule: {
      check: { all: [{ on: 'arg:0.payload', type: 'present' }, { not: { on: 'arg:0.verb', type: 'regex', value: '/^(?:POST|PUT)$/' } }] },
      patch: [{ op: 'set', at: 'arg:0.payload', generator: 'undefined', type: 'undefined' }],
    },
    call: (m, [verb, payload]) => m.outgoing({ verb, payload }),
    inputs: [['OPTIONS', 'x=1'], ['TRACE', 'y'], ['PUT', 'z=2']],
  },
  {
    id: 'delete-keys',
    title: 'a profile update carries role and verified fields from the client',
    fn: 'exports.saveProfile',
    vulnerable: `exports.saveProfile = function saveProfile(changes) { return JSON.stringify(changes); };`,
    fixed: `exports.saveProfile = function saveProfile(changes) { const c = { ...changes }; delete c.role; delete c.verified; return JSON.stringify(c); };`,
    rule: {
      check: { any: ['role', 'verified'].map((k) => ({ on: `arg:0.${k}`, type: 'present' })) },
      patch: [{ op: 'delete', at: 'arg:0', keys: ['role', 'verified'] }],
    },
    call: (m, changes) => m.saveProfile(changes),
    inputs: [{ name: 'Robin', role: 'owner', verified: true }, { name: 'Robin' }],
  },
  {
    id: 'lower',
    title: 'guarded routes matched case-sensitively, so another case skips the login',
    fn: 'exports.needsLogin',
    vulnerable: `const guarded = { '/billing': true }; exports.needsLogin = function needsLogin(req) { return guarded[req.route] === true; };`,
    fixed: `const guarded = { '/billing': true }; exports.needsLogin = function needsLogin(req) { return guarded[req.route.toLowerCase()] === true; };`,
    rule: {
      check: { on: 'arg:0.route', type: 'regex', value: '/[A-Z]/' },
      patch: [{ op: 'rewrite', at: 'arg:0.route', steps: [{ fn: 'lower' }] }],
    },
    call: (m, route) => m.needsLogin({ route }),
    inputs: ['/BILLING', '/Billing', '/billing', '/about'],
  },
  {
    id: 'strip',
    title: 'CR or LF in a log entry\'s user or action field starts another entry',
    fn: 'exports.formatLog',
    vulnerable: `exports.formatLog = function formatLog(entry) { return 'user=' + entry.user + ' action=' + entry.action + '\\n'; };`,
    fixed: `exports.formatLog = function formatLog(entry) { const one = (v) => String(v).replace(/[\\r\\n]/g, ''); return 'user=' + one(entry.user) + ' action=' + one(entry.action) + '\\n'; };`,
    rule: {
      check: { any: [{ on: 'arg:0.user', type: 'regex', value: '/[\\r\\n]/' }, { on: 'arg:0.action', type: 'regex', value: '/[\\r\\n]/' }] },
      patch: [
        { op: 'rewrite', at: 'arg:0.user', steps: [{ fn: 'strip', pattern: '/[\\r\\n]/' }] },
        { op: 'rewrite', at: 'arg:0.action', steps: [{ fn: 'strip', pattern: '/[\\r\\n]/' }] },
      ],
    },
    call: (m, entry) => m.formatLog(entry),
    inputs: [{ user: 'robin\nuser=root', action: 'view' }, { user: 'kim', action: 'edit\r\nx' }, { user: 'kim', action: 'view' }],
  },
  {
    id: 'cut_at (fragment)',
    title: 'a fragment keeps a private file from matching a block list',
    fn: 'exports.isBlocked',
    vulnerable: `exports.isBlocked = function isBlocked(config, file) { return config.block.some((b) => file === b || file.endsWith('/' + b)); };`,
    fixed: `exports.isBlocked = function isBlocked(config, file) { file = file.split('#')[0]; return config.block.some((b) => file === b || file.endsWith('/' + b)); };`,
    rule: {
      check: { on: 'arg:1', type: 'regex', value: '/#/' },
      patch: [{ op: 'rewrite', at: 'arg:1', steps: [{ fn: 'cut_at', char: '#' }] }],
    },
    call: (m, file) => m.isBlocked({ block: ['keys.pem'] }, file),
    inputs: ['/srv/keys.pem#x', '/srv/keys.pem', '/srv/app.js#main'],
  },
  {
    id: 'callback_error',
    title: 'a job queue: very many tiny jobs grow it without bound',
    fn: 'Queue.push',
    vulnerable: `exports.Queue = class Queue { constructor(n) { this._jobs = new Array(n).fill(0); } push(cb) { this._jobs.push(0); cb(null); } };`,
    fixed: `exports.Queue = class Queue { constructor(n) { this._jobs = new Array(n).fill(0); } push(cb) { if (this._jobs.length >= 500) { const e = new Error('Queue is full'); e.code = 'ERR_QUEUE_FULL'; return cb(e); } this._jobs.push(0); cb(null); } };`,
    rule: {
      check: { on: 'this._jobs', type: 'maxLength', value: 499 },
      patch: [{ op: 'callback_error', callback: 'arg:0', code: 'ERR_QUEUE_FULL', message: 'Queue is full' }],
    },
    // The patched error may arrive on a later turn; the outcome is read once the queue has had one.
    call: (m, n) =>
      new Promise((resolve) => {
        const q = new m.Queue(n);
        const outcomes: unknown[] = [];
        q.push((err: any) => outcomes.push(err ? `${err.code}: ${err.message}` : 'queued'));
        setImmediate(() => resolve({ outcomes, length: q._jobs.length }));
      }),
    inputs: [500, 2000, 4],
  },
  {
    id: 'set-string',
    title: 'a form field with no name throws in the field handler',
    fn: 'exports.onField',
    vulnerable: `exports.onField = function onField(name, known) { if (name !== undefined && !known.includes(name)) return { skipped: true }; return { field: name.trim() }; };`,
    // The intended version skips the field; the patch makes the unknown-field branch take it.
    fixed: `exports.onField = function onField(name, known) { if (name == null || !known.includes(name)) return { skipped: true }; return { field: name.trim() }; };`,
    rule: {
      check: { on: 'arg:0', type: 'absent' },
      patch: [{ op: 'set', at: 'arg:0', value: '', type: 'string' }],
    },
    call: (m, name) => {
      try {
        return m.onField(name, ['title']);
      } catch (e) {
        return `threw ${(e as Error).name}`;
      }
    },
    inputs: [undefined, 'title', 'other'],
  },
  {
    id: 'rewrite-in-place',
    title: 'a settings file that starts with a byte-order mark throws in the reader',
    fn: 'SettingsReader.keys',
    vulnerable: `exports.SettingsReader = class SettingsReader { constructor(t) { this.text = t; } keys() { if (this.text.charCodeAt(0) === 0xfeff) throw new SyntaxError('unexpected mark'); return this.text.split('\\n').filter(Boolean).map((l) => l.split('=')[0]); } };`,
    fixed: `exports.SettingsReader = class SettingsReader { constructor(t) { this.text = t; } keys() { return this.text.replace(/^\\uFEFF\\n*/, '').split('\\n').filter(Boolean).map((l) => l.split('=')[0]); } };`,
    rule: {
      check: { on: 'this.text', type: 'regex', value: '/^\\uFEFF/' },
      patch: [{ op: 'rewrite', at: 'this.text', in_place: true, steps: [{ fn: 'replace', pattern: '/^\\uFEFF\\n{0,32}/', with: '' }] }],
    },
    call: (m, t) => {
      try {
        return new m.SettingsReader(t).keys();
      } catch (e) {
        return `threw ${(e as Error).name}`;
      }
    },
    inputs: ['\uFEFF\n\nport=1\nhost=a', 'port=1\nhost=a'],
  },
  {
    id: 'set-if-absent',
    title: 'no default limit on the number of form fields',
    fn: 'exports.registerForm',
    vulnerable: `exports.registerForm = function registerForm(app, options) { return { fields: options.limits && options.limits.fields !== undefined ? options.limits.fields : Infinity }; };`,
    fixed: `exports.registerForm = function registerForm(app, options) { return { fields: options.limits && options.limits.fields !== undefined ? options.limits.fields : 200 }; };`,
    rule: {
      check: { on: 'arg:1.limits.fields', type: 'absent' },
      patch: [
        { op: 'set', at: 'arg:1.limits', value: {}, if_absent: true },
        { op: 'set', at: 'arg:1.limits.fields', value: 200, if_absent: true },
      ],
    },
    call: (m, options) => m.registerForm({}, options),
    inputs: [{}, { limits: { fileSize: 3 } }, { limits: { fields: 7 } }],
  },
  {
    id: 'trim',
    title: 'a signing secret with surrounding spaces is not recognised by its prefix',
    fn: 'exports.secretKind',
    vulnerable: `exports.secretKind = function secretKind(secret) { return secret.startsWith('sig_') ? 'signing' : 'plain'; };`,
    fixed: `exports.secretKind = function secretKind(secret) { secret = secret.trim(); return secret.startsWith('sig_') ? 'signing' : 'plain'; };`,
    rule: {
      check: { on: 'arg:0', type: 'regex', value: '/^\\s+sig_/' },
      patch: [{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'trim' }] }],
    },
    call: (m, secret) => m.secretKind(secret),
    inputs: ['  sig_123\t', 'sig_123', 'token'],
  },
  {
    id: 'percent_decode',
    title: 'an encoded or doubled slash keeps a private route from matching',
    fn: 'exports.isPrivate',
    vulnerable: `exports.isPrivate = function isPrivate(path) { return path.startsWith('/internal'); };`,
    fixed: `exports.isPrivate = function isPrivate(path) { path = decodeURIComponent(path).replace(/\\/+/g, '/'); return path.startsWith('/internal'); };`,
    rule: {
      check: { on: 'arg:0', type: 'regex', value: '/%|\\/\\//' },
      patch: [{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'percent_decode' }, { fn: 'collapse', char: '/' }] }],
    },
    call: (m, p) => m.isPrivate(p),
    inputs: ['//internal', '/%69nternal/jobs', '/internal', '/docs%20v2'],
  },
  {
    id: 'replace-capture',
    title: 'a zone index on a link-local address keeps it from matching the allow list',
    fn: 'exports.makeAllow.allow',
    vulnerable: `exports.makeAllow = function makeAllow(list) { return function allow(addr) { return list.includes(addr); }; };`,
    fixed: `exports.makeAllow = function makeAllow(list) { return function allow(addr) { return list.includes(addr.replace(/%[0-9a-z]+$/i, '')); }; };`,
    rule: {
      check: { on: 'arg:0', type: 'regex', value: '/%/' },
      patch: [{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'replace', pattern: '/^([0-9a-f:]+)%[0-9a-z]+$/i', with: '$1' }] }],
    },
    call: (m, addr) => m.makeAllow(['fe80::1'])(addr),
    inputs: ['fe80::1%eth0', 'fe80::2%lo', 'fe80::1', '::1'],
  },
  {
    id: 'random_hex',
    title: 'a session token from Math.random',
    fn: 'Session._newToken',
    vulnerable: `exports.Session = class Session { _newToken() { let t = 'sess_'; for (let i = 0; i < 32; i++) t += Math.floor(Math.random() * 10).toString(16); this._token = t; } };`,
    fixed: `const { randomBytes } = require('node:crypto'); exports.Session = class Session { _newToken() { this._token = 'sess_' + randomBytes(16).toString('hex'); } };`,
    rule: {
      check: { on: 'this', type: 'present' },
      patch: [
        { op: 'set', at: 'this._token', generator: 'random_hex', length: 32, in_place: true },
        { op: 'rewrite', at: 'this._token', in_place: true, steps: [{ fn: 'replace', pattern: '/^([0-9a-f]{32})$/', with: 'sess_$1' }] },
        { op: 'return' },
      ],
    },
    // Random either way: the shape and the alphabet are compared. Math.random gives only 0-9.
    call: (m) => {
      const tokens = Array.from({ length: 30 }, () => {
        const s = new m.Session();
        s._newToken();
        return s._token as string;
      });
      return { shape: [...new Set(tokens.map((v) => v.replace(/[0-9a-f]/g, 'h')))], usesLetters: tokens.some((v) => /[a-f]/.test(v.slice(5))) };
    },
    inputs: [null],
  },
  {
    id: 'return-from',
    title: 'a font format that reaches a native shaper is served unshaped',
    fn: 'exports.shapeText',
    vulnerable: `exports.shapeText = function shapeText(glyphs, format) { return { glyphs: 'shaped:' + glyphs, shaper: format }; };`,
    fixed: `exports.shapeText = function shapeText(glyphs, format) { if (format === 'legacy-font') return glyphs; return { glyphs: 'shaped:' + glyphs, shaper: format }; };`,
    rule: {
      check: { on: 'arg:1', type: 'equals', value: 'legacy-font' },
      patch: [{ op: 'return', from: 'arg:0' }],
    },
    call: (m, [glyphs, format]) => m.shapeText(glyphs, format),
    inputs: [['abc', 'legacy-font'], ['abc', 'ttf']],
  },
];

// Option overrides: a setting the application passed is replaced by a safe one before the library reads it.
const overrides: Case[] = [
  {
    id: 'method list',
    title: 'a token checker for an SSH key, created without a method list, accepts a shared-secret token',
    fn: 'exports.createChecker',
    vulnerable: `exports.createChecker = function createChecker(options) { const methods = options.methods || ['hmac', 'rsa']; return (method) => methods.includes(method); };`,
    fixed: `exports.createChecker = function createChecker(options) { const methods = options.methods || (options.key.startsWith('ssh-rsa ') ? ['rsa'] : ['hmac']); return (method) => methods.includes(method); };`,
    rule: {
      check: { all: [{ on: 'arg:0.methods', type: 'absent' }, { on: 'arg:0.key', type: 'regex', value: '/^ssh-rsa /' }] },
      patch: [{ op: 'set', at: 'arg:0.methods', value: ['rsa'], if_absent: true }],
    },
    call: (m, [key, method]) => m.createChecker({ key })(method),
    inputs: [['ssh-rsa AAAAB3Nza', 'hmac'], ['ssh-rsa AAAAB3Nza', 'rsa'], ['shared', 'hmac']],
  },
  {
    id: 'origin setting',
    title: 'an origin setting of true allows every origin; held to the site\'s own',
    fn: 'exports.compileOrigin',
    vulnerable: `exports.compileOrigin = function compileOrigin(val) { return val === true ? () => true : (origin) => origin === 'https://site.test'; };`,
    fixed: `exports.compileOrigin = function compileOrigin(val) { if (val === true) val = 'self'; return val === true ? () => true : (origin) => origin === 'https://site.test'; };`,
    rule: {
      check: { on: 'arg:0', type: 'equals', value: true },
      patch: [{ op: 'set', at: 'arg:0', value: 'self', type: 'string' }],
    },
    call: (m, [val, origin]) => m.compileOrigin(val)(origin),
    inputs: [[true, 'https://other.test'], [true, 'https://site.test'], ['self', 'https://other.test']],
  },
  {
    id: 'document conversion',
    title: 'serve the document unconverted when its type reaches the native converter',
    fn: 'exports.convertDocument',
    vulnerable: `exports.convertDocument = async function convertDocument({ data, mime }) { return 'converted:' + data; };`,
    fixed: `exports.convertDocument = async function convertDocument({ data, mime }) { if (mime === 'application/x-legacy-doc') return data; return 'converted:' + data; };`,
    rule: {
      check: { on: 'arg:0.mime', type: 'equals', value: 'application/x-legacy-doc' },
      patch: [{ op: 'return', from: 'arg:0.data' }],
    },
    call: (m, [data, mime]) => m.convertDocument({ data, mime }),
    inputs: [['doc-bytes', 'application/x-legacy-doc'], ['notes', 'text/plain']],
  },
  {
    id: 'listed headers',
    title: 'a webhook forwarder: entries an X-Omit value names are removed from the Headers it forwards',
    fn: 'exports.forwardHeaders',
    vulnerable: `
      exports.forwardHeaders = function forwardHeaders(headers) { headers.delete('x-omit'); return headers; };
      exports.forward = (init) => [...exports.forwardHeaders(new Headers(init)).entries()];`,
    fixed: `
      const token = /^[!#$%&'*+\\-.0-9A-Z^_\`a-z|~]+$/;
      exports.forwardHeaders = function forwardHeaders(headers) {
        const listed = headers.get('x-omit');
        if (listed) listed.split(',').map((h) => h.trim()).filter((h) => token.test(h)).forEach((h) => headers.delete(h));
        headers.delete('x-omit');
        return headers;
      };
      exports.forward = (init) => [...exports.forwardHeaders(new Headers(init)).entries()];`,
    rule: {
      check: { on: 'arg:0.x-omit', type: 'present' },
      patch: [{ op: 'delete', at: 'arg:0', keys: ['x-omit'], keys_from: 'arg:0.x-omit', in_place: true }],
    },
    call: (m, init) => m.forward(init),
    inputs: [{ 'x-omit': 'X-Draft, X-Internal', 'x-internal': '1', 'x-draft': 'y', accept: '*/*' }, { accept: '*/*', 'x-internal': '1' }, { 'x-omit': 'not a name, x-draft', 'x-draft': '5' }],
  },
  {
    id: 'robots tag',
    title: 'a preview response: X-Robots-Tag gains noindex unless it already lists it or none',
    fn: 'exports.finish',
    vulnerable: `
      exports.finish = function finish(res) { return res; };
      exports.respond = (tag) => [...exports.finish(new Response('x', { headers: tag ? { 'x-robots-tag': tag } : {} })).headers.entries()];`,
    fixed: `
      exports.finish = function finish(res) { const v = res.headers.get('x-robots-tag')?.split(',').map((x) => x.trim().toLowerCase()); if (!(v?.includes('noindex') || v?.includes('none'))) res.headers.append('X-Robots-Tag', 'noindex'); return res; };
      exports.respond = (tag) => [...exports.finish(new Response('x', { headers: tag ? { 'x-robots-tag': tag } : {} })).headers.entries()];`,
    rule: {
      check: { not: { on: 'return.headers.x-robots-tag', type: 'regex', value: '/(?:^|,)\\s*(?:noindex|none)\\s*(?:,|$)/i' } },
      patch: [{ op: 'append', at: 'return.headers', name: 'X-Robots-Tag', value: 'noindex', in_place: true }],
    },
    call: (m, tag) => m.respond(tag),
    inputs: [null, 'nofollow', 'nofollow, NoIndex', 'none', 'noindex-later'],
    returnProbes: true,
  },
  {
    id: 'private pairs',
    title: 'an export: private fields given as [name, value] pairs are dropped from a shared record',
    fn: 'exports.share',
    vulnerable: `
      exports.share = function share(entries, outside) { return entries.filter((e) => Array.isArray(e) || !(outside && /^(?:ssn|pin)$/i.test(e.name))); };
      exports.names = (entries, outside) => exports.share(entries, outside).map((e) => (Array.isArray(e) ? e[0] : e.name));`,
    fixed: `
      exports.share = function share(entries, outside) { return entries.filter((e) => !(outside && /^(?:ssn|pin)$/i.test(Array.isArray(e) ? e[0] : e.name))); };
      exports.names = (entries, outside) => exports.share(entries, outside).map((e) => (Array.isArray(e) ? e[0] : e.name));`,
    rule: {
      check: { all: [{ on: 'arg:1', type: 'truthy' }, { on: 'arg:0', type: 'count', value: 0, where: { not: { on: 'item', type: 'typeof', value: 'array' } } }] },
      patch: [{ op: 'filter', at: 'arg:0', where: { all: [{ not: { on: 'item', type: 'typeof', value: 'array' } }, { on: 'item.0', type: 'regex', value: '/^(?:ssn|pin)$/i' }] } }],
    },
    call: (m, [entries, outside]) => m.names(entries, outside),
    inputs: [[[['ssn', '1'], ['city', 'x'], ['PIN', '2'], ['zip', '9']], true], [[['ssn', '1'], ['city', 'x']], false], [[{ name: 'ssn' }, { name: 'city' }], true]],
  },
];

function load(source: string, name: string, instrument: boolean, returnProbes = false): any {
  const dir = `/app/node_modules/${name}`;
  const code = instrument
    ? transformProbes(source, { file: `${dir}/index.js`, package: { name, version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true, returnProbes })!.code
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
      const vulnerable = load(c.vulnerable, name, true, c.returnProbes === true);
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
