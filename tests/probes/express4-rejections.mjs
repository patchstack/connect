// Run by request-steps.test.ts in a child process of its own: an Express 4 app whose own
// `unhandledRejection` listener ends the process on a block (or, with `none`, that has no listener at all).
import { createRequire } from 'node:module';
import { runInThisContext } from 'node:vm';
import { installNodeServerSeam, transformProbes } from '../../dist/probes.js';
import { activateProbeRules, configureProbes } from '../../dist/protect.js';

const others = [];
// signal-exit 3, as execa 5 loads it: `emit` as it was when it loaded goes back after each child process.
const loaded = process.emit;
const processEmit = function (...args) { return loaded.apply(this, args); };
if (process.argv[2] !== 'none') process.on('unhandledRejection', (error) => {
  if (error?.code === 'PATCHSTACK_PROBE_BLOCKED') process.exit(8);
  others.push(error.message);
});

const dir = '/app/node_modules/lib';
const out = transformProbes('exports.parse = function parse(s) { return String(s); };', {
  file: `${dir}/index.js`, package: { name: 'lib', version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true,
});
const module = { exports: {} };
runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
const lib = module.exports;
configureProbes({ report: () => {} });
installNodeServerSeam();
activateProbeRules([{ id: 'R1', kind: 'probe', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block' }]);

const app = createRequire(import.meta.url)('express4')();
app.use((_req, _res, next) => setTimeout(next, 1));
app.get('/sync', (req, res) => res.send(lib.parse(req.query.q)));
app.get('/async', async (req, res) => { res.send(lib.parse(req.query.q)); });
app.get('/late', async (req, res) => { await null; res.send(lib.parse(req.query.q)); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
app.get('/release', async (req, res) => { await null; try { res.send(lib.parse(req.query.q)); } finally { await sleep(5); } });
app.get('/unawaited', (req, res) => { (async () => { await null; try { lib.parse(req.query.q); } finally { await sleep(5); } })(); setTimeout(() => res.send('ok'), 10); });
// A child process around the block's rejection: it starts, and has ended, before the handler rejects.
app.get('/child', async (req, res) => { await null; try { res.send(lib.parse(req.query.q)); } finally { process.emit = processEmit; await sleep(2); process.emit = loaded; await sleep(2); } });
app.get('/during', async (req, res) => { await null; try { res.send(lib.parse(req.query.q)); } finally { process.emit = processEmit; await sleep(2); } });
app.get('/other', async (_req, res) => { res.send('sent'); throw new Error('route failure'); });
const server = app.listen(0, '127.0.0.1', async () => {
  const get = async (path) => (await fetch(`http://127.0.0.1:${server.address().port}${path}`)).status;
  // The very first request: the async route is reached before any other request showed the application.
  const first = await get('/late?q=too-long');
  const result = { first, sync: await get('/sync?q=too-long'), async: await get('/async?q=too-long'), late: await get('/late?q=too-long'), release: await get('/release?q=too-long'), unawaited: await get('/unawaited?q=too-long') };
  const child = [];
  const restore = [() => { process.emit = loaded; }, () => { delete process.emit; }, () => Object.defineProperty(process, 'emit', { value: loaded, writable: true, configurable: true })];
  for (let i = 0; i < 300; i++) {
    process.emit = processEmit;
    restore[i % 3]();
    if (i % 20 > 2) continue;
    for (const path of ['/late', '/child', '/during']) child.push(await get(`${path}?q=too-long`));
    await sleep(15);
  }
  result.child = [...new Set(child)];
  // A tool that wraps what it finds and puts that back, any number of times, leaves nothing behind.
  process.emit = loaded;
  await get('/late?q=too-long');
  const before = process.emit;
  for (let i = 0; i < 50; i++) {
    const found = process.emit;
    process.emit = function (...args) { return found.apply(this, args); };
    await get('/late?q=too-long');
    process.emit = found;
  }
  result.same = process.emit === before;
  if (process.argv[2] !== 'none') await get('/other');
  await new Promise((resolve) => setTimeout(resolve, 20));
  console.log(JSON.stringify({ ...result, others }));
  process.exit(0);
});
