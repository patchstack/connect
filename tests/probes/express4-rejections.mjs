// Run by request-steps.test.ts in a child process of its own: an Express 4 app whose own
// `unhandledRejection` listener ends the process on a block.
import { createRequire } from 'node:module';
import { runInThisContext } from 'node:vm';
import { installNodeServerSeam, transformProbes } from '../../dist/probes.js';
import { activateProbeRules, configureProbes } from '../../dist/protect.js';

const others = [];
process.on('unhandledRejection', (error) => {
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
app.get('/other', async (_req, res) => { res.send('sent'); throw new Error('route failure'); });
const server = app.listen(0, '127.0.0.1', async () => {
  const get = async (path) => (await fetch(`http://127.0.0.1:${server.address().port}${path}`)).status;
  // The very first request: the async route is reached before any other request showed the application.
  const first = await get('/late?q=too-long');
  const result = { first, sync: await get('/sync?q=too-long'), async: await get('/async?q=too-long'), late: await get('/late?q=too-long') };
  await get('/other');
  await new Promise((resolve) => setTimeout(resolve, 20));
  console.log(JSON.stringify({ ...result, others }));
  process.exit(0);
});
