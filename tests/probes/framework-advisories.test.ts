import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, readdirSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { bundleForNode, fixturesRoot, repoRoot, scratchDir } from './helpers.js';
import { instrumentOnDisk } from '../../src/probes/disk.js';

// Advisories in framework code and the parsers frameworks hand requests to, each on a server wired the
// way its framework runs the patched code: synchronously in the `request` event (Fastify, Express 4's
// query parser and router), in an `upgrade` listener (ws), as the request body streams in (body-parser,
// multer), in the route's promise chain (h3, React Router), and on an upgraded socket long after its
// request (socket.io). Each app is deployed as is: dependencies instrumented on disk, then plain `node`,
// with no preload and no NODE_OPTIONS, and the guard created with default options. The input the upstream
// fix rejects is answered 403 (or its connection closed), normal input passes, and the server keeps
// running. The packages are simplified reimplementations in the published file layout.
const fixture = join(fixturesRoot, 'framework-advisories');
const shared = join(fixturesRoot, 'advisories', 'node_modules');
const cases = readdirSync(join(fixture, 'cases')).filter((f) => f.endsWith('.mjs')).sort();

interface Sent {
  status: number;
  ms: number;
}

function send(port: number, r: { method: string; path: string; body?: string; headers?: Record<string, string> }): Promise<Sent> {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const req = request({ port, host: '127.0.0.1', path: r.path, method: r.method, headers: r.headers, agent: false }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode!, ms: performance.now() - started }));
    });
    req.on('error', reject);
    req.end(r.body);
  });
}

/** Write `text`, then `after` once the server has answered the handshake, and read until `until`. */
function raw(port: number, text: string, until: RegExp, after?: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(text));
    let out = '';
    let sent = after === undefined;
    const done = () => {
      socket.destroy();
      resolve(out);
    };
    socket.on('data', (c) => {
      out += c;
      if (!sent && out.includes('\r\n\r\n')) {
        sent = true;
        socket.write(after!);
      }
      if (until.test(out)) done();
    });
    socket.on('close', done);
    socket.on('error', done);
    setTimeout(done, 5000);
  });
}

describe.each(cases)('%s, instrumented on disk and started without a preload', (file) => {
  const scratch = scratchDir('framework-advisories');
  const app = join(scratch.dir, 'app');
  let child: ChildProcess;
  let port = 0;
  let kase: any;
  let ready: any;

  beforeAll(async () => {
    cpSync(fixture, app, { recursive: true });
    for (const name of ['qs', 'ws', 'path-to-regexp']) cpSync(join(shared, name), join(app, 'node_modules', name), { recursive: true });
    kase = (await import(join(fixture, 'cases', file))).default;
    // What `probes instrument` does in the app's build script: the default set, the production dependencies.
    const result = instrumentOnDisk(app, {});
    expect(result.instrumented).toBeGreaterThan(0);
    const server = await bundleForNode(join(repoRoot, 'tests', 'probes', 'framework-advisory-app.ts'), 'framework-advisory-app');
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    child = spawn(process.execPath, [server, join(app, 'cases', file)], { cwd: app, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    ready = await new Promise((resolve, reject) => {
      child.stdout!.on('data', (c) => {
        output += c;
        const line = output.split('\n').find((l) => l.startsWith('{'));
        if (line) resolve(JSON.parse(line));
      });
      child.stderr!.on('data', (c) => (output += c));
      child.on('exit', () => reject(new Error(output)));
    });
    port = ready.port;
  }, 60_000);

  afterAll(() => {
    if (child?.pid) child.kill('SIGTERM');
    scratch.remove();
  });

  it('applies the rule by default, to the instrumented target', () => {
    expect(ready.errors).toEqual([]);
    expect(ready.status.rules).toEqual([expect.objectContaining({ id: kase.ghsa, probes: expect.any(Number) })]);
    expect(ready.status.rules[0].probes).toBeGreaterThan(0);
  });

  it('refuses the input the fix rejects, passes normal input, and keeps running', async () => {
    for (const r of kase.requests) {
      if (r.upgrade) {
        const reply = await raw(port, `GET /ws HTTP/1.1\r\nHost: x\r\n${r.upgrade.join('\r\n')}\r\n\r\n`, /\r\n\r\n/);
        // `orNode`: the status Node answers with where it refuses the request itself.
        expect([String(r.status), ...(r.orNode ? [String(r.orNode)] : [])], r.name).toContain(reply.slice(9, 12));
      } else if (r.packets) {
        const opened = 'GET /socket HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n';
        // Packets arrive on the upgraded socket after the handshake, as socket.io's do.
        const reply = await raw(port, opened, /ack \d+\n|closed\n/, `${r.packets.join('\n')}\n`);
        expect(reply, r.name).toContain(r.reply);
      } else {
        const sent = await send(port, r);
        expect(sent.status, r.name).toBe(r.status);
        if (r.within) expect(sent.ms, r.name).toBeLessThan(r.within);
      }
      expect(child.exitCode, `${r.name}: the server keeps running`).toBeNull();
    }
    // And normal traffic still passes afterwards.
    const first = kase.requests[0];
    if (!first.upgrade && !first.packets) expect((await send(port, first)).status).toBe(first.status);
  }, 30_000);
});
