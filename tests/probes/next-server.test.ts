import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as http from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { installNextServerSeam } from '../../src/probes/next-server.js';
import { activateProbeRules, configureProbes, deactivateProbeRules } from '../../src/protect/probes/runtime.js';
import { resetProbeGlobals } from './helpers.js';

// A server that handles requests the way Next.js does: in promise continuations, catching what its
// handlers throw and answering 500 itself, and destroying an upgrade socket on an error. With the seam,
// a probe block anywhere in that work answers 403 and what the server writes afterwards is discarded.
function load(source: string): any {
  const dir = '/app/node_modules/lib';
  const out = transformProbes(source, { file: `${dir}/index.js`, package: { name: 'lib', version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true })!;
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
  return module.exports;
}

const rule = { id: 'R1', kind: 'probe', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block' };

let lib: any;
let server: http.Server;
let port: number;
const events: any[] = [];

let lastHeaders: http.IncomingHttpHeaders = {};
let endCallbacks = 0;
function get(path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http.get({ port, path, agent: false }, (res) => {
      let body = '';
      lastHeaders = res.headers;
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    }).on('error', reject);
  });
}

function upgrade(path: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`GET ${path} HTTP/1.1\r\nhost: x\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n`);
    });
    let text = '';
    socket.on('data', (c) => (text += c));
    socket.on('close', () => resolve(text));
    socket.on('error', () => resolve(text));
  });
}

describe('Next.js server seam', () => {
  beforeAll(() => {
    installNextServerSeam();
  });

  beforeEach(async () => {
    resetProbeGlobals();
    events.length = 0;
    configureProbes({ report: (e) => events.push(e) });
    lib = load('exports.parse = function parse(s) { return String(s); };');
    server = http.createServer((req, res) => {
      const input = new URL(req.url!, 'http://x').searchParams.get('q') ?? '';
      if (req.url!.startsWith('/timer')) {
        // A timer callback is not part of the handler's chain: a throw there would end the process.
        setTimeout(() => res.end(`ok ${lib.parse(input)}`), 1);
        return;
      }
      if (req.url!.startsWith('/sync')) {
        // A handler that lets the error reach the server.
        res.end(lib.parse(input));
        return;
      }
      // Next.js awaits its handlers: the work runs in promise continuations.
      Promise.resolve()
        .then(() => Promise.resolve())
        .then(() => {
          res.setHeader('content-type', 'text/plain');
          // Set before the block: must not go out with the 403.
          res.setHeader('set-cookie', 'session=1');
          res.setHeader('cache-control', 'public, s-maxage=600');
          res.end(`ok ${lib.parse(input)}`);
        })
        .catch(() => {
          res.statusCode = 500;
          res.end('server error page', () => (endCallbacks += 1));
        });
    });
    server.on('upgrade', (req, socket) => {
      const input = new URL(req.url!, 'http://x').searchParams.get('q') ?? '';
      Promise.resolve()
        .then(() => {
          lib.parse(input);
          socket.end('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n');
        })
        .catch(() => socket.destroy());
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    deactivateProbeRules();
    await new Promise((r) => server.close(r));
  });

  it('changes nothing while probes are dormant', async () => {
    expect(await get('/page?q=too-long')).toEqual({ status: 200, body: 'ok too-long' });
    const text = await upgrade('/socket?q=too-long');
    console.log(JSON.stringify(events));
    expect(text).toMatch(/^HTTP\/1\.1 101/);
  });

  it('answers 403 for a block the server catches, and passes other requests', async () => {
    activateProbeRules([rule]);
    expect(await get('/page?q=ok')).toEqual({ status: 200, body: 'ok ok' });
    const blocked = await get('/page?q=too-long');
    expect(blocked.status).toBe(403);
    expect(blocked.body).toContain('blocked by Patchstack');
    expect(lastHeaders['set-cookie']).toBeUndefined();
    expect(lastHeaders['cache-control']).toBe('no-store');
    // What the server writes afterwards is discarded, and its callbacks still run.
    await new Promise((r) => setTimeout(r, 20));
    expect(endCallbacks).toBeGreaterThan(0);
    expect(events.at(-1)).toMatchObject({ ruleId: 'R1', blocked: true, request: { method: 'GET', path: '/page' } });
    expect(events.at(-1).outsideRequest).toBeUndefined();
  });

  it('answers 403 for a block thrown while the server dispatches the request', async () => {
    activateProbeRules([rule]);
    expect((await get('/sync?q=too-long')).status).toBe(403);
    expect(await get('/sync?q=ok')).toEqual({ status: 200, body: 'ok' });
  });

  it('does not throw in a timer callback, and reports the block instead', async () => {
    activateProbeRules([rule]);
    expect(await get('/timer?q=too-long')).toEqual({ status: 200, body: 'ok too-long' });
    expect(events.at(-1)).toMatchObject({ ruleId: 'R1', blocked: false, outsideRequest: true });
  });

  it('answers 403 on an upgrade socket before the server closes it', async () => {
    activateProbeRules([rule]);
    expect(await upgrade('/socket?q=ok')).toMatch(/^HTTP\/1\.1 101/);
    expect(await upgrade('/socket?q=too-long')).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n[\s\S]*blocked by Patchstack/);
  });

  it('installs once', () => {
    const emit = http.Server.prototype.emit;
    installNextServerSeam();
    expect(http.Server.prototype.emit).toBe(emit);
  });
});
