// An Express app as it is deployed: started with plain `node`, no preload. Its dependency `lib` was
// instrumented on disk by the build script, and the guard applies probe rules because instrumented code
// has loaded. Bundled for the test; `lib` and `express` come from the app's own folder at run time.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createProtection } from '../../src/protect/runtime.js';

const require = createRequire(join(process.cwd(), 'package.json'));
const lib = require('lib');
const express = require(process.env.PS_TEST_EXPRESS ?? 'express');

const rule = {
  id: 'P1',
  kind: 'probe',
  probe: { package: 'lib', function: 'exports.parse' },
  check: { on: 'arg:0', type: 'maxLength', value: 5 },
  action: 'block',
  mode: 'block',
};

const protection = await createProtection({ rules: { firewall: [], experimental_probes: [rule] } as never, mode: 'block' });
const app = express();
app.use(protection.express());
app.get('/sync', (req: any, res: any) => {
  res.send(`ok ${lib.parse(String(req.query.q ?? ''))}`);
});
app.get('/async', async (req: any, res: any) => {
  await new Promise((r) => setImmediate(r));
  await null;
  res.send(`ok ${lib.parse(String(req.query.q ?? ''))}`);
});
app.get('/caught', async (req: any, res: any) => {
  await null;
  try {
    res.send(`ok ${lib.parse(String(req.query.q ?? ''))}`);
  } catch {
    res.status(500).set('cache-control', 'public, max-age=600').send('error page');
  }
});
const server = app.listen(0, '127.0.0.1', () => {
  console.log(JSON.stringify({ port: (server.address() as any).port, probes: protection.probeStatus()?.rules ?? null }));
});
