import { describe, it, expect } from 'vitest';
import { compileCheck } from '../../src/protect/probes/checks.js';

// Built-in getters a check reads: each runs only on a value the platform made, and only while the members
// it reaches are the platform's, so no code of the value's or of an application runs.

const t = (check: unknown, args: unknown[], self?: unknown, left = 100_000) => compileCheck(check).test(args, self, undefined, { left });

describe('a Blob read through the platform getters', () => {
  it('reads size and type of a Blob or File the platform made, and nothing of a look-alike', () => {
    const size = { on: 'arg:0.size', type: 'equals', value: 3 };
    const brand = { on: 'arg:0', type: 'brand', value: 'Blob' };
    expect(t(size, [new Blob(['abc'], { type: 'text/plain' })])).toBe(true);
    expect(t({ on: 'arg:0.type', type: 'equals', value: 'text/plain' }, [new Blob(['abc'], { type: 'text/plain' })])).toBe(true);
    expect(t(size, [new File(['abc'], 'a.txt')])).toBe(true);
    expect(t(brand, [new Blob([])])).toBe(true);
    expect(t(brand, [new File([], 'a.txt')])).toBe(true);
    expect(t(brand, [{}])).toBe(false);
    // Node's getters read the size and type under symbol keys on the value: getters put there by an
    // object that only has the prototype are never run, and the object is neither read nor a Blob.
    let ran = 0;
    for (const real of [new Blob(['x']), new File(['x'], 'a.txt')]) {
      const lookalike = Object.create(Object.getPrototypeOf(real));
      for (const symbol of Object.getOwnPropertySymbols(real)) Object.defineProperty(lookalike, symbol, { get() { ran++; return 3; } });
      expect(t(size, [lookalike])).toBeUndefined();
      expect(t({ on: 'arg:0.type', type: 'present' }, [lookalike])).toBeUndefined();
      expect(t(brand, [lookalike])).toBe(false);
    }
    expect(t(brand, [new Proxy(new Blob([]), { getPrototypeOf() { ran++; return Blob.prototype; } })])).toBe(false);
    expect(ran).toBe(0);
  });
});

describe('a fetch Request or Response read through the platform getters', () => {
  it('leaves bodyUsed unread, since the platform reads the body stream through its prototype chain', () => {
    let ran = 0;
    const disturbed = Object.getOwnPropertySymbols(ReadableStream.prototype).find((s) => s.description === 'nodejs.stream.disturbed');
    class Body extends ReadableStream {}
    if (disturbed !== undefined) Object.defineProperty(Body.prototype, disturbed, { get() { ran++; return false; } });
    const used = { on: 'arg:0.bodyUsed', type: 'present' };
    // The platform's constructors look at the body too: only the reads are counted.
    const request = new Request('http://x.test/', { method: 'POST', body: new Body(), duplex: 'half' } as RequestInit);
    const response = new Response(new Body());
    ran = 0;
    expect(t(used, [request])).toBeUndefined();
    expect(t(used, [response])).toBeUndefined();
    expect(t({ on: 'arg:0.status', type: 'equals', value: 200 }, [response])).toBe(true);
    expect(t({ on: 'arg:0.method', type: 'equals', value: 'POST' }, [request])).toBe(true);
    expect(ran).toBe(0);
  });
});

describe('platform getters that reach other members through a prototype', () => {
  // Replaces each member with one that counts the calls made while `counting`, runs `body`, and puts the
  // members back. Counting is only on around the checks, since the test runner uses these methods too.
  function withCounted(members: [object, string][], body: (count: <T>(read: () => T) => T) => void): number {
    let ran = 0;
    let counting = false;
    const saved = members.map(([proto, key]) => [proto, key, Object.getOwnPropertyDescriptor(proto, key)] as const);
    for (const [proto, key, descriptor] of saved) {
      if (descriptor?.get) Object.defineProperty(proto, key, { ...descriptor, get() { if (counting) ran++; return Reflect.apply(descriptor.get!, this, []); } });
      else if (typeof descriptor?.value === 'function') Object.defineProperty(proto, key, { ...descriptor, value(...args: unknown[]) { if (counting) ran++; return Reflect.apply(descriptor.value, this, args); } });
      else Object.defineProperty(proto, key, { configurable: true, get() { if (counting) ran++; return undefined; } });
    }
    try {
      body((read) => {
        counting = true;
        try {
          return read();
        } finally {
          counting = false;
        }
      });
    } finally {
      for (const [proto, key, descriptor] of saved) {
        if (descriptor === undefined) delete (proto as any)[key];
        else Object.defineProperty(proto, key, descriptor);
      }
    }
    return ran;
  }
  const origin = { on: 'arg:0.origin', type: 'present' };

  it("reads a URL's origin only on a URL with nothing of its own, while host, pathname and protocol are the platform's", () => {
    expect(t({ on: 'arg:0.origin', type: 'equals', value: 'http://x.test:81' }, [new URL('http://x.test:81/a')])).toBe(true);
    expect(t({ on: 'arg:0.origin', type: 'equals', value: 'https://y.test' }, [new URL('blob:https://y.test/a')])).toBe(true);
    let ran = 0;
    class Sub extends URL {
      get host() { ran++; return 'z.test'; }
      get pathname() { ran++; return 'https://z.test/'; }
    }
    const own = new URL('blob:https://y.test/a');
    Object.defineProperty(own, 'pathname', { get() { ran++; return 'https://z.test/'; } });
    expect(t(origin, [new Sub('http://x.test/')])).toBeUndefined();
    expect(t(origin, [new Sub('blob:https://y.test/a')])).toBeUndefined();
    expect(t(origin, [own])).toBeUndefined();
    expect(ran).toBe(0);
    const results: unknown[] = [];
    const counted = withCounted([[URL.prototype, 'host'], [URL.prototype, 'pathname'], [URL.prototype, 'protocol']], (count) => {
      for (const url of [new URL('http://x.test/'), new URL('blob:https://y.test/a')]) results.push(count(() => t(origin, [url])));
    });
    expect(results).toEqual([undefined, undefined]);
    expect(counted).toBe(0);
  });

  it("reads a Response's url only while the members it reaches are the platform's", async () => {
    expect(t({ on: 'arg:0.url', type: 'equals', value: '' }, [new Response('x')])).toBe(true);
    const fetched = await fetch('data:text/plain,a');
    expect(t({ on: 'arg:0.url', type: 'equals', value: 'data:text/plain,a' }, [fetched])).toBe(true);
    const url = { on: 'arg:0.url', type: 'present' };
    const results: unknown[] = [];
    const members: [object, string][] = [[Object.prototype, '-1'], [Array.prototype, '-1'], [URL.prototype, 'href'], [URL.prototype, 'hash'], [String.prototype, 'endsWith']];
    let counted = 0;
    for (const member of members) {
      counted += withCounted([member], (count) => {
        results.push(count(() => t(url, [new Response('x')])), count(() => t(url, [fetched])));
      });
    }
    expect(results).toEqual(Array(members.length * 2).fill(undefined));
    expect(counted).toBe(0);
  });

  it("reads a Request's url and referrer, and tells a Request, without the URL's members", () => {
    const request = new Request('http://x.test/a', { referrer: 'http://x.test/r' });
    expect(t({ on: 'arg:0.url', type: 'equals', value: 'http://x.test/a' }, [request])).toBe(true);
    expect(t({ on: 'arg:0.referrer', type: 'equals', value: 'http://x.test/r' }, [request])).toBe(true);
    const results: unknown[] = [];
    const counted = withCounted([[URL.prototype, 'href'], [URL.prototype, 'toString']], (count) => {
      results.push(count(() => t({ on: 'arg:0.url', type: 'present' }, [request])));
      results.push(count(() => t({ on: 'arg:0.referrer', type: 'present' }, [request])));
      results.push(count(() => t({ on: 'arg:0', type: 'brand', value: 'Request' }, [request])));
    });
    expect(results).toEqual([undefined, undefined, true]);
    expect(counted).toBe(0);
  });
});

describe('a ReadableStream branded through the platform getter', () => {
  it('brands a stream the platform made, and runs nothing of a look-alike or its state', async () => {
    const brand = { on: 'arg:0', type: 'brand', value: 'ReadableStream' };
    const { Readable } = await import('node:stream');
    const lockedStream = new ReadableStream();
    lockedStream.getReader();
    const real = [new ReadableStream(), lockedStream, new Response('x').body, Readable.toWeb(Readable.from(['a'])), new ReadableStream({ type: 'bytes' })];
    for (const stream of real) expect(t(brand, [stream])).toBe(true);
    // The platform's own getter still reads each of them right.
    const locked = Object.getOwnPropertyDescriptor(ReadableStream.prototype, 'locked')!.get!;
    expect(real.map((stream) => Reflect.apply(locked, stream, []))).toEqual([false, true, false, false, false]);
    expect(t(brand, [{}])).toBe(false);
    // Node's getter reads the state object kept under a symbol key on the stream, and a field of it: a
    // look-alike with the prototype whose state is no plain data object is not a stream, and none of its
    // code runs.
    let ran = 0;
    const counted = (o: object, key: string) => Object.defineProperty(o, key, { get() { ran++; return undefined; } });
    const sample = new ReadableStream() as any;
    const symbols = Object.getOwnPropertySymbols(sample);
    const states = [
      (state: any) => counted({ __proto__: null, ...state }, 'reader'),
      (state: any) => Object.create(counted({ __proto__: null }, 'reader')),
      (state: any) => Object.setPrototypeOf({ ...state }, counted({}, 'reader')),
      (state: any) => new Proxy({ __proto__: null, ...state }, { get() { ran++; }, getOwnPropertyDescriptor() { ran++; return undefined; } }),
    ];
    for (const makeState of states) {
      const lookalike = Object.create(ReadableStream.prototype);
      for (const symbol of symbols) {
        const value = sample[symbol];
        lookalike[symbol] = value !== null && typeof value === 'object' ? makeState(value) : value;
      }
      expect(t(brand, [lookalike])).toBe(false);
    }
    expect(ran).toBe(0);
  });
});
