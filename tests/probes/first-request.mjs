// Run by request-steps.test.ts, each server in a process of its own: the first request it gets is the one
// that builds its guard, as in a generated guard, with nothing before it. With `listener`, the application
// listens for unhandled rejections itself.
import { AsyncResource } from 'node:async_hooks';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../dist/probes.js';
import nitroRequests from '../../dist/probes-nitro-runtime.js';
import { createProtection } from '../../dist/protect.js';

const [kind, listener] = process.argv.slice(2);
if (listener) process.on('unhandledRejection', () => process.exit(8));
const require = createRequire(import.meta.url);
const dir = '/app/node_modules/lib';
const out = transformProbes('exports.parse = function parse(s) { return String(s); };', {
  file: `${dir}/index.js`, package: { name: 'lib', version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true,
});
const module = { exports: {} };
runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
const rules = { firewall: [], whitelists: [], whitelist_keys: {}, probes: [{ id: 'R1', kind: 'probe', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block' }] };

let guard;
const protection = () => (guard ??= createProtection({ mode: 'block', rules }));
const parse = (req) => module.exports.parse(new URL(req.url, 'http://app').searchParams.get('q'));
const late = async (req, res) => { await null; res.end(parse(req)); };
const middleware = (name) => (req, res, next) => { protection().then((active) => active[name]()(req, res, next)).catch(next); };
const express = (version, seam, handler) => () => {
  const app = require(version)();
  app.use(middleware(seam));
  app.get('/', handler);
  return createServer(app);
};
const servers = {
  node: () => createServer((req, res) => middleware('node')(req, res, () => late(req, res))),
  express: express('express', 'node', late),
  express4: express('express4', 'node', late),
  'express4-own': express('express4', 'express', late),
  // Nest's router: the handler runs in a scope of its own, and its promise is awaited there.
  scope: express('express', 'node', async (req, res, next) => {
    await null;
    await new AsyncResource('route').runInAsyncScope(async () => res.end(parse(req))).catch(next);
  }),
  // Nitro's handler, wrapped before the guard's middleware inside it runs. Its public files come first.
  nitro() {
    const nitro = { h3App: { async handler(event) {
      if (event.path.startsWith('/_nuxt')) return 'file';
      await protection();
      await null;
      return parse(event.node.req);
    } } };
    nitroRequests(nitro);
    const handle = (req, res) => nitro.h3App.handler({ method: req.method, path: req.url, node: { req, res } });
    return createServer((req, res) => handle(req, res).then((body) => res.end(body), (error) => res.writeHead(error.statusCode ?? error.status ?? 500).end()));
  },
};

const server = servers[kind]().listen(0, '127.0.0.1', async () => {
  const get = async (q) => (await fetch(`http://127.0.0.1:${server.address().port}/?q=${q}`, { signal: AbortSignal.timeout(5000) })).status;
  if (kind === 'nitro') await fetch(`http://127.0.0.1:${server.address().port}/_nuxt/entry.js`);
  console.log(JSON.stringify([await get('too-long'), await get('too-long'), await get('ok')]));
  process.exit(0);
});
