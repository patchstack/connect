import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { transformProbes } from '../../src/probes/transform.js';
import { repoRoot, scratchDir } from './helpers.js';

// A blocking probe rule throws only where the throw reaches the request's own handler. Anywhere else it
// reports: a throw in a timer, in startup code or in a queue callback would end the process. These run in
// a child process of their own, with no test runner listening for uncaught exceptions, so a throw that
// escapes ends it, as it would end a server.

const runtime = pathToFileURL(join(repoRoot, 'src/protect/probes/runtime.js')).href;

/** The child: an instrumented package, one rule on it, and the case named on its command line. */
const CHILD = `
import { createRequire } from 'node:module';
import { AsyncResource } from 'node:async_hooks';
import { activateProbeRules, configureProbes, runInProbeRequest, ProbeBlockedError } from ${JSON.stringify(runtime)};
const require = createRequire(import.meta.url);
const events = [];
const out = { results: [], appHeard: 0 };
configureProbes({ blockOutsideRequests: false, report: (e) => events.push({ blocked: e.blocked, outsideRequest: e.outsideRequest === true }) });
const lib = require('./node_modules/lib/index.js');
activateProbeRules([{ id: 'R1', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block' }]);
const BAD = 'too long';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const call = (input) => { try { return lib.parse(input); } catch (error) { return error instanceof ProbeBlockedError ? 'thrown' : 'error'; } };
// A request as a server runs it: 403 for a block, 500 for any other error.
const request = (fn) => runInProbeRequest({ method: 'GET', path: '/x' }, fn).then((body) => ({ status: 200, body }), (error) => ({ status: error instanceof ProbeBlockedError ? 403 : 500 }));
const nestRoute = (input) => async () => { await Promise.resolve(); return new AsyncResource('nest-route').runInAsyncScope(() => lib.parse(input)); };
const mode = process.argv[2];
if (mode.startsWith('app-listener')) process.on('uncaughtException', () => { out.appHeard++; });

if (mode === 'outside' || mode === 'app-listener-outside') {
  out.results.push(call(BAD)); // startup code
  await new Promise((resolve) => setTimeout(() => { out.results.push(call(BAD)); resolve(); }, 5)); // a timer
  await new Promise((resolve) => setImmediate(() => { out.results.push(call(BAD)); resolve(); })); // a queue callback
  await new Promise((resolve) => { const job = new AsyncResource('queue-job'); setTimeout(() => job.runInAsyncScope(() => { out.results.push(call(BAD)); resolve(); }), 5); });
} else if (mode === 'app-listener-request') {
  out.results.push(await request(nestRoute(BAD)));
  out.results.push(await request(nestRoute('ok')));
} else if (mode === 'request') {
  out.results.push(await request(nestRoute(BAD)));
  out.results.push(await request(nestRoute('ok')));
} else if (mode === 'after-response') {
  // Started in the request, run after it has answered: through an AsyncResource, and through a timer.
  out.results.push(await request(async () => {
    const job = new AsyncResource('fire-and-forget');
    setTimeout(() => job.runInAsyncScope(() => lib.parse(BAD)), 20);
    setTimeout(() => lib.parse(BAD), 20);
    return 'answered';
  }));
} else if (mode === 'while-open') {
  // The same, where the callbacks run while the request is still open: they are not its handler's chain.
  out.results.push(await request(async () => {
    const job = new AsyncResource('fire-and-forget');
    setTimeout(() => job.runInAsyncScope(() => lib.parse(BAD)), 5);
    setTimeout(() => lib.parse(BAD), 5);
    await sleep(60);
    return 'answered';
  }));
}
await sleep(100);
out.events = events;
out.alive = true;
console.log(JSON.stringify(out));
`;

let dir: string;
let remove: () => void;
beforeAll(() => {
  ({ dir, remove } = scratchDir('throw-safety'));
  const pkg = join(dir, 'node_modules', 'lib');
  mkdirSync(pkg, { recursive: true });
  const source = 'exports.parse = function parse(s) { return s; };\n';
  const out = transformProbes(source, { file: join(pkg, 'index.js'), package: { name: 'lib', version: '1.0.0', dir: pkg }, prelude: 'inline', trivialFunctions: true })!;
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
  writeFileSync(join(pkg, 'index.js'), out.code);
  writeFileSync(join(dir, 'child.mjs'), CHILD);
});
afterAll(() => remove());

function run(mode: string): { results: unknown[]; events: Array<{ blocked: boolean; outsideRequest: boolean }>; appHeard: number; alive: boolean } {
  const child = spawnSync(process.execPath, [join(dir, 'child.mjs'), mode], { cwd: dir, encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH } });
  expect(child.status, `${mode}: ${child.stderr}`).toBe(0);
  return JSON.parse(child.stdout.trim().split('\n').at(-1)!);
}

describe('a blocking probe rule never ends the process', () => {
  it('reports, and never throws, outside any request: startup code, a timer, a queue callback', () => {
    const out = run('outside');
    expect(out.results).toEqual(['too long', 'too long', 'too long', 'too long']);
    expect(out.events).toHaveLength(4);
    expect(out.events.every((e) => !e.blocked && e.outsideRequest)).toBe(true);
    expect(out.alive).toBe(true);
  });

  it("reports where the application has its own uncaughtException listener, outside a request and in a router's scope", () => {
    const outside = run('app-listener-outside');
    expect(outside.results).toEqual(['too long', 'too long', 'too long', 'too long']);
    expect(outside.events.every((e) => !e.blocked)).toBe(true);
    const inRequest = run('app-listener-request');
    expect(inRequest.results).toEqual([{ status: 200, body: 'too long' }, { status: 200, body: 'ok' }]);
    expect(inRequest.events).toEqual([{ blocked: false, outsideRequest: true }]);
    for (const out of [outside, inRequest]) {
      expect(out.appHeard).toBe(0);
      expect(out.alive).toBe(true);
    }
  });

  it("blocks in a router's runInAsyncScope inside a request, and serves the next request", () => {
    const out = run('request');
    expect(out.results).toEqual([{ status: 403 }, { status: 200, body: 'ok' }]);
    expect(out.events).toEqual([{ blocked: true, outsideRequest: false }]);
    expect(out.alive).toBe(true);
  });

  it('stays up for a callback the request started and that runs after its response, through an AsyncResource or a timer', () => {
    const out = run('after-response');
    expect(out.results).toEqual([{ status: 200, body: 'answered' }]);
    expect(out.events).toHaveLength(2);
    expect(out.events.every((e) => !e.blocked)).toBe(true);
    expect(out.alive).toBe(true);
  });

  it('stays up for the same callbacks run while the request is still open', () => {
    const out = run('while-open');
    // The request is not answered for them. The call in the AsyncResource's scope is stopped: its throw
    // is an uncaught exception that the runtime's own listener contains, with no listener of the
    // application's attached. The plain timer only reports.
    expect(out.results).toEqual([{ status: 200, body: 'answered' }]);
    expect(out.events).toEqual([{ blocked: true, outsideRequest: false }, { blocked: false, outsideRequest: true }]);
    expect(out.alive).toBe(true);
  });
});
