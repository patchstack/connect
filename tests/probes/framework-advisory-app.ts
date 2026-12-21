// One framework advisory case as it is deployed: its dependencies instrumented on disk by the build
// script, then plain `node`, with no preload and no NODE_OPTIONS. The guard is created with default
// options: it applies probe rules because instrumented code has loaded, and installs the Node server
// seam. Bundled for the test; the case and its dependencies come from the app's own folder at run time.
import { pathToFileURL } from 'node:url';
import { createProtection } from '../../src/protect/runtime.js';

const kase = (await import(pathToFileURL(process.argv[2]!).href)).default;
const server = await kase.start();
const errors: string[] = [];
const protection = await createProtection({
  rules: { firewall: [], experimental_probes: [{ id: kase.ghsa, kind: 'probe', action: 'block', mode: 'block', ...kase.rule }] } as never,
  mode: 'block',
  onError: (error: Error) => errors.push(error.message),
});
server.listen(0, '127.0.0.1', () => {
  console.log(JSON.stringify({ port: server.address().port, status: protection.probeStatus(), errors }));
});
