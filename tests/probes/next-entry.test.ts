import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { runInThisContext } from 'node:vm';
import { NEXT_ENTRY_SOURCE, wrapNextEntries } from '../../src/probes/next-entry.js';
import { installNodeServerSeam } from '../../src/probes/next-server.js';
import { transformProbes } from '../../src/probes/transform.js';
import { holdEntryRequests } from '../../src/protect/probes/entry-requests.js';
import { activateProbeRules, configureProbes, probeStatus } from '../../src/protect/probes/runtime.js';
import { recordSelfTest } from '../../src/protect/probes/self-test-result.js';
import { resetProbeGlobals, scratchDir } from './helpers.js';

// A hosting platform's function calls a compiled Next.js entry's `handler(req, res, context)` itself: no
// HTTP server sees the request. Each test calls an entry the same way.
function run(code: string, scope: Record<string, unknown> = {}): any {
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports, ${Object.keys(scope).join(',')}) {${code}\n})`)(module, module.exports, ...Object.values(scope));
  return module.exports;
}

function library(): any {
  const dir = '/app/node_modules/lib';
  return run(transformProbes('exports.parse = function parse(s) { return String(s); };', {
    file: `${dir}/index.js`, package: { name: 'lib', version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true,
  })!.code);
}

const rule = { id: 'R1', kind: 'probe', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block' };
const LONG = 'long-enough';

/** An entry as a bundler writes it: the exports are getters that cannot be redefined. */
function entry(handler: (...args: any[]) => unknown): any {
  return run(`Object.defineProperty(exports, 'handler', { enumerable: true, get: () => handler }); Object.defineProperty(exports, 'routeModule', { enumerable: true, get: () => 'module' });${NEXT_ENTRY_SOURCE}`, { handler });
}

function pair(url = '/api/a') {
  const req = Object.assign(new IncomingMessage(new Socket()), { url, method: 'GET', headers: { host: 'app.example' } });
  return { req, res: new ServerResponse(req) };
}

let lib: any;
let reports: any[];

beforeEach(() => {
  resetProbeGlobals();
  reports = [];
  configureProbes({ report: (event: any) => reports.push(event) });
  lib = library();
});

afterEach(() => {
  delete (globalThis as any)[Symbol.for('@vercel/request-context')];
  vi.restoreAllMocks();
});

describe('a Next.js entry a hosted function calls', () => {
  it('answers a blocked call with 403, before and after an await', async () => {
    activateProbeRules([rule]);
    for (const wait of [false, true]) {
      const { req, res } = pair();
      const { handler } = entry(async (_req, response) => {
        if (wait) await new Promise((resolve) => setTimeout(resolve, 2));
        response.setHeader('set-cookie', 'a=1');
        response.end(lib.parse(LONG));
      });
      await expect(handler(req, res, {})).rejects.toMatchObject({ code: 'PATCHSTACK_PROBE_BLOCKED' });
      expect([res.statusCode, res.getHeader('set-cookie')]).toEqual([403, undefined]);
    }
  });

  it('keeps the 403 where the server catches the block and writes a page of its own', async () => {
    activateProbeRules([rule]);
    const { req, res } = pair();
    const { handler } = entry(async (_req, response) => {
      try {
        lib.parse(LONG);
      } catch {
        response.statusCode = 500;
        response.end('Internal Server Error');
      }
    });
    await handler(req, res, {});
    expect(res.statusCode).toBe(403);
  });

  it('blocks by a rule that arrives while the request runs, as the first request of a function has it', async () => {
    const { req, res } = pair();
    const { handler } = entry(async () => {
      await Promise.resolve();
      activateProbeRules([rule]);
      await Promise.resolve();
      return lib.parse(LONG);
    });
    await expect(handler(req, res, {})).rejects.toMatchObject({ code: 'PATCHSTACK_PROBE_BLOCKED' });
    expect(res.statusCode).toBe(403);
  });

  it('answers a block in a listener on the request body', async () => {
    installNodeServerSeam();
    activateProbeRules([rule]);
    const { req, res } = pair();
    const { handler } = entry((request) => {
      request.on('data', (chunk: unknown) => lib.parse(String(chunk)));
    });
    handler(req, res, {});
    // Delivered from outside the request's own chain, as a platform's body reader does.
    await new Promise<void>((resolve) => setImmediate(() => { req.push(LONG); req.push(null); setTimeout(resolve, 5); }));
    expect(res.statusCode).toBe(403);
  });

  it('only reports work that runs once the response has ended', async () => {
    activateProbeRules([rule]);
    const { req, res } = pair();
    const { handler } = entry(async (_req, response) => {
      response.end('done');
      await new Promise((resolve) => setTimeout(resolve, 2));
      return lib.parse(LONG);
    });
    await expect(handler(req, res, {})).resolves.toBe(LONG);
    expect(res.statusCode).toBe(200);
    expect(reports.length).toBeGreaterThan(0);
  });

  it('hands the handler its own `this`, arguments and result, and keeps the other exports', () => {
    const seen: unknown[] = [];
    const made = entry(function (this: unknown, ...args: unknown[]) {
      seen.push(this, ...args);
      return 'result';
    });
    const { req, res } = pair();
    const context = { waitUntil() {} };
    expect(made.handler(req, res, context)).toBe('result');
    expect(seen).toEqual([made, req, res, context]);
    expect([made.routeModule, Object.keys(made)]).toEqual(['module', ['handler', 'routeModule']]);
    // An edge handler, and anything else that is not given a Node response, runs as it is.
    expect(made.handler(new Request('https://app.example/'), {})).toBe('result');
  });

  it('waits for what `hold` returns before the handler, once per response', async () => {
    const order: string[] = [];
    const inner = entry(() => order.push('handler'));
    const outer = entry((...args) => inner.handler(...args));
    const release = holdEntryRequests(async (request: any, context: any) => {
      order.push(`hold ${request.url} ${context.id}`);
      await Promise.resolve();
      order.push('ready');
    });
    const { req, res } = pair();
    await outer.handler(req, res, { id: 7 });
    expect(order).toEqual(['hold /api/a 7', 'ready', 'handler']);
    release();
    const next = pair();
    outer.handler(next.req, next.res, {});
    expect(order).toHaveLength(4);
  });
});

describe('a hosted function with no request seam', () => {
  it('is said once, from the second request on, and in the status', () => {
    recordSelfTest({ status: 'working' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    activateProbeRules([rule]);
    const request = () => {
      const context = { waitUntil() {} };
      (globalThis as any)[Symbol.for('@vercel/request-context')] = { get: () => context };
      expect(lib.parse(LONG)).toBe(LONG);
    };
    const said = () => warn.mock.calls.filter(([line]) => String(line).includes('outside Patchstack\'s request seam'));
    request();
    expect([probeStatus().requestContext, said().length]).toEqual([true, 0]);
    request();
    request();
    expect([probeStatus().requestContext, said().length]).toEqual([false, 1]);
  });
});

describe('the build step', () => {
  it('adds the seam to each traced entry of either router, once', async () => {
    const { dir, remove } = scratchDir('next-entry');
    try {
      const put = (file: string, text: string) => {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), text);
      };
      put('app-paths-manifest.json', JSON.stringify({ '/api/a/route': 'app/api/a/route.js', '/edge/page': 'app/edge/page.js', '/gone/page': 'app/gone/page.js', '/out': '../out.js' }));
      put('pages-manifest.json', JSON.stringify({ '/old': 'pages/old.js', '/static': 'pages/static.html' }));
      put('app/api/a/route.js', 'module.exports = { handler: () => "a" };');
      put('app/api/a/route.js.nft.json', '{}');
      put('app/edge/page.js', 'edge');
      put('pages/old.js', 'module.exports = Promise.resolve({ handler: () => "old" }); //# sourceMappingURL=old.js.map');
      put('pages/old.js.nft.json', '{}');
      expect(wrapNextEntries(dir)).toBe(2);
      const once = readFileSync(join(dir, 'app/api/a/route.js'), 'utf8');
      expect(wrapNextEntries(dir)).toBe(2);
      expect(readFileSync(join(dir, 'app/api/a/route.js'), 'utf8')).toBe(once);
      expect(readFileSync(join(dir, 'app/edge/page.js'), 'utf8')).toBe('edge');
      expect(existsSync(join(dir, 'app/gone/page.js'))).toBe(false);
      const require = createRequire(join(dir, 'x.js'));
      const { req, res } = pair();
      expect(require('./app/api/a/route.js').handler(req, res)).toBe('a');
      // An entry with top-level await exports a promise.
      expect((await require('./pages/old.js')).handler(req, res)).toBe('old');
    } finally {
      remove();
    }
  });

  it('makes a function wait for a guard its instrumentation file starts, and a server not', async () => {
    const { dir, remove } = scratchDir('next-instrumentation');
    const state = Symbol.for('@patchstack/connect.probeStart');
    try {
      const file = join(dir, 'instrumentation.js');
      const guard = 'globalThis[Symbol.for("@patchstack/connect.probeStart")] = { pending: new Promise((done) => setTimeout(() => { globalThis.guardReady = true; done(); }, 20)) }';
      const plain = `Object.defineProperty(exports, 'register', { enumerable: true, get: () => async () => { ${guard}; return 'registered'; } }); exports.onRequestError = 'kept';`;
      const load = (text: string) => {
        writeFileSync(file, text);
        wrapNextEntries(dir);
        const once = readFileSync(file, 'utf8');
        wrapNextEntries(dir);
        expect(readFileSync(file, 'utf8')).toBe(once);
        const require = createRequire(join(dir, 'x.js'));
        delete require.cache[require.resolve('./instrumentation.js')];
        return require('./instrumentation.js');
      };
      const ready = async (register: () => unknown) => {
        (globalThis as any).guardReady = false;
        expect(await register()).toBe('registered');
        return (globalThis as any).guardReady;
      };
      for (const name of ['VERCEL', 'AWS_LAMBDA_FUNCTION_NAME']) {
        vi.stubEnv('VERCEL', '');
        vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', '');
        const loaded = load(plain);
        expect(loaded.onRequestError).toBe('kept');
        expect(await ready(loaded.register)).toBe(false);
        vi.stubEnv(name, '1');
        expect(await ready(loaded.register)).toBe(true);
        expect(await ready((await load(`module.exports = (async () => { const exports = {}; ${plain} return exports; })();`)).register)).toBe(true);
      }
      expect(load('exports.other = 1;')).toEqual({ other: 1 });
    } finally {
      vi.unstubAllEnvs();
      delete (globalThis as any)[state];
      delete (globalThis as any).guardReady;
      remove();
    }
  });
});
