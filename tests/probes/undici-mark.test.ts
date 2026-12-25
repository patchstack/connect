import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInThisContext } from 'node:vm';
import { ProbeBuildSession } from '../../src/probes/build.js';
import { isUndiciFetchFile, undiciRedirectMark } from '../../src/probes/undici-mark.js';
import { renderInsertions } from '../../src/probes/transform.js';

const KEY = Symbol.for('@patchstack/connect.undiciRedirectStep');
const FILE = '/app/node_modules/undici/lib/web/fetch/index.js';

/** A stand-in for undici's fetch module: a redirect step that makes the next request, and a caller. */
const fetchModule = (asyncStep = false) => `'use strict'
const made = []
function mainFetch (fetchParams, again) { made.push(again); return Promise.resolve(fetchParams.url) }
${asyncStep ? 'async ' : ''}function httpRedirectFetch (fetchParams, response) {
  if (response.status === 0) throw new Error('no status')
  return mainFetch(fetchParams, true)
}
async function httpFetch (fetchParams) { return httpRedirectFetch(fetchParams, { status: 302 }) }
module.exports = { httpFetch, httpRedirectFetch, made }
`;

function load(code: string) {
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${code}\n})`)(module, module.exports);
  return module.exports;
}

afterEach(() => {
  delete (globalThis as any)[KEY];
});

describe("fetch's redirect step, marked in undici's source", () => {
  it('runs through the function the guard holds, and as it was without one', async () => {
    for (const asyncStep of [false, true]) {
      const source = fetchModule(asyncStep);
      const marked = renderInsertions(source, undiciRedirectMark(source)!).code;
      // Every original line keeps its place.
      expect(marked.split('\n')).toHaveLength(source.split('\n').length);
      const plain = load(marked);
      expect(await plain.httpFetch({ url: 'u' })).toBe('u');
      expect(plain.made).toEqual([true]);
      const seen: number[] = [];
      const step = Object.assign(function (fn: Function, self: unknown, args: IArguments) {
        step.running++;
        try {
          seen.push(step.running);
          return Reflect.apply(fn, self, args);
        } finally {
          step.running--;
        }
      }, { running: 0 });
      (globalThis as any)[KEY] = step;
      const held = load(marked);
      expect(await held.httpFetch({ url: 'v' })).toBe('v');
      expect(seen).toEqual([1]);
      // A throw in the step reaches its caller as before.
      if (asyncStep) await expect(held.httpRedirectFetch({}, { status: 0 })).rejects.toThrow('no status');
      else expect(() => held.httpRedirectFetch({}, { status: 0 })).toThrow('no status');
      expect(step.running).toBe(0);
      delete (globalThis as any)[KEY];
    }
  });

  it('marks only a step found exactly once, and a file once', () => {
    const source = fetchModule();
    expect(undiciRedirectMark(source)).toHaveLength(2);
    expect(undiciRedirectMark(source + source)).toBeNull();
    expect(undiciRedirectMark(source.replace('fetchParams, response', 'request, response'))).toBeNull();
    expect(undiciRedirectMark('module.exports = 1')).toBeNull();
    const marked = renderInsertions(source, undiciRedirectMark(source)!).code;
    expect(undiciRedirectMark(marked)).toBeNull();
  });

  it("is undici's fetch file only", () => {
    expect(isUndiciFetchFile({ name: 'undici', rel: 'lib/fetch/index.js' })).toBe(true);
    expect(isUndiciFetchFile({ name: 'undici', rel: 'lib/web/fetch/index.js' })).toBe(true);
    expect(isUndiciFetchFile({ name: 'undici', rel: 'lib/web/fetch/request.js' })).toBe(false);
    expect(isUndiciFetchFile({ name: 'not-undici', rel: 'lib/web/fetch/index.js' })).toBe(false);
    expect(isUndiciFetchFile(null)).toBe(false);
  });

  it('is marked in a Node build whatever it instruments, unless undici is excluded', () => {
    const source = fetchModule();
    const narrow = new ProbeBuildSession({ include: ['some-other-package'], cacheDir: false });
    expect(narrow.wants(FILE)).toBe(FILE);
    const out = narrow.transform(source, FILE, 'register', true)!;
    expect(out.record).toBeNull();
    expect(out.code).toContain('@patchstack/connect.undiciRedirectStep');
    expect(out.map?.sources).toEqual(['index.js']);
    expect(narrow.count).toBe(0);
    // Instrumented as well where its probes are wanted.
    const dir = mkdtempSync(join(tmpdir(), 'ps-undici-mark-'));
    try {
      const installed = join(dir, 'node_modules', 'undici');
      mkdirSync(join(installed, 'lib', 'web', 'fetch'), { recursive: true });
      writeFileSync(join(installed, 'package.json'), '{"name":"undici","version":"7.0.0"}');
      const file = join(installed, 'lib', 'web', 'fetch', 'index.js');
      writeFileSync(file, source);
      const both = new ProbeBuildSession({ cacheDir: false }).transform(source, file, 'inline', false)!;
      expect(both.record).not.toBeNull();
      expect(both.code).toContain('@patchstack/connect.undiciRedirectStep');
      expect(load(both.code).made).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(new ProbeBuildSession({ exclude: ['undici'], include: ['some-other-package'], cacheDir: false }).wants(FILE)).toBeNull();
    expect(new ProbeBuildSession({ include: ['some-other-package'], cacheDir: false }, 'browser').wants(FILE)).toBeNull();
    expect(new ProbeBuildSession({ include: ['some-other-package'], cacheDir: false }, 'edge').wants(FILE)).toBeNull();
  });
});
