import { describe, it, expect } from 'vitest';
import { compileCheck } from '../../src/protect/probes/checks.js';

const test = (check: object, value: unknown) => compileCheck(check as any).test([value], undefined, undefined, { left: 100_000 });

/**
 * A proxy over `target` whose `ownKeys` trap lists `listed`, and whose `get` trap answers from `got`: what
 * a function reading through it receives, which need not be what its descriptors describe.
 */
function proxyOver(target: object, got: Record<string, unknown>, asked: string[], listed?: string[]) {
  return new Proxy(target, {
    getOwnPropertyDescriptor(t, k) {
      asked.push(`describe ${String(k)}`);
      return Reflect.getOwnPropertyDescriptor(t, k);
    },
    ownKeys(t) {
      asked.push('keys');
      return listed ?? Reflect.ownKeys(t);
    },
    getPrototypeOf(t) {
      asked.push('prototype');
      return Reflect.getPrototypeOf(t);
    },
    get(t, k, r) {
      asked.push(`get ${String(k)}`);
      return typeof k === 'string' && k in got ? got[k] : Reflect.get(t, k, r);
    },
  });
}

describe('checks read what the function will read, or say they cannot', () => {
  it('takes no answer from a proxy: a check that reaches one is inconclusive and runs none of its traps', () => {
    const asked: string[] = [];
    const value = proxyOver({ path: 'a/b' }, { path: '../../x' }, asked);
    // The function reads `path` through the proxy and gets what the check never saw.
    expect(test({ on: 'arg:0.path', type: 'regex', value: '/\\.\\./' }, value)).toBeUndefined();
    expect(test({ on: 'arg:0.*', type: 'regex', value: '/\\.\\./' }, value)).toBeUndefined();
    // Keys a proxy leaves out of its list are still there for the function.
    const hiding = proxyOver({ polluted: 1 }, {}, asked, []);
    expect(test({ on: 'arg:0', type: 'deniedKeys', value: ['polluted'] }, hiding)).toBeUndefined();
    expect(test({ on: 'arg:0', type: 'maxKeys', value: 0 }, hiding)).toBeUndefined();
    expect(test({ on: 'arg:0', type: 'maxLength', value: 2 }, proxyOver(['a', 'b', 'c'], {}, asked))).toBeUndefined();
    expect(test({ on: 'arg:0', type: 'maxLength', value: 2 }, proxyOver(new ArrayBuffer(8), {}, asked))).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('still finds a denied key beside a proxy, and is inconclusive where only the proxy could hold one', () => {
    const asked: string[] = [];
    const hiding = proxyOver({ polluted: 1 }, {}, asked, []);
    expect(test({ on: 'arg:0', type: 'deniedKeys', value: ['polluted'] }, { a: hiding, b: { polluted: 1 } })).toBe(true);
    expect(test({ on: 'arg:0', type: 'deniedKeys', value: ['polluted'] }, [hiding, { polluted: 1 }])).toBe(true);
    expect(test({ on: 'arg:0', type: 'deniedKeys', value: ['polluted'] }, { a: hiding, b: { other: 1 } })).toBeUndefined();
    expect(test({ on: 'arg:0', type: 'deniedKeys', value: ['polluted'] }, { a: { b: 1 } })).toBe(false);
    expect(asked).toEqual([]);
  });

  it('reads an ArrayBuffer\'s length by the platform\'s getter only, never one the value carries', () => {
    let ran = 0;
    const shaped = Object.create(ArrayBuffer.prototype);
    Object.defineProperty(shaped, 'byteLength', { get: () => (ran++, 100) });
    expect(test({ on: 'arg:0', type: 'maxLength', value: 2 }, shaped)).toBe(false);
    expect(ran).toBe(0);
    expect(test({ on: 'arg:0', type: 'maxLength', value: 2 }, new ArrayBuffer(3))).toBe(true);
    expect(test({ on: 'arg:0', type: 'maxLength', value: 2 }, new ArrayBuffer(2))).toBe(false);
  });

  it('reads no key of a proxy for ownKeyOf or count, and a walk shared by several leaves still finds a key beside one', () => {
    const asked: string[] = [];
    const hiding = proxyOver({ polluted: 1 }, {}, asked, []);
    const run = (check: object, args: unknown[]) => compileCheck(check as any).test(args, undefined, undefined, { left: 100_000 });
    expect(run({ on: 'arg:0', type: 'ownKeyOf', ref: 'arg:1' }, ['polluted', hiding])).toBeUndefined();
    expect(run({ on: 'arg:0', type: 'count', value: 0, where: { on: 'item', type: 'present' } }, [hiding])).toBeUndefined();
    expect(run({ on: 'arg:0', type: 'count', value: 0 }, [hiding])).toBeUndefined();
    // Two leaves on one target share one walk of it.
    const shared = { any: [{ on: 'arg:0', type: 'deniedKeys', value: ['polluted'] }, { on: 'arg:0', type: 'deniedKeys', value: ['other'] }] };
    expect(run(shared, [{ a: hiding, b: { polluted: 1 } }])).toBe(true);
    expect(run(shared, [{ a: hiding, b: { c: 1 } }])).toBeUndefined();
    expect(run(shared, [{ a: { b: 1 } }])).toBe(false);
    expect(asked).toEqual([]);
  });
});
