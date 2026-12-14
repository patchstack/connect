import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { createProtection } from '../../src/protect/runtime.js';
import {
  leastReferrer,
  referrerPoliciesAfterRedirect,
  referrerPolicyFromHeader,
  requestReferrer,
} from '../../src/protect/egress.js';

// Following redirects on the caller's behalf sends each hop as a request of its own, so the Referer
// Fetch would send on a redirect, and the response it would hand back, are rebuilt by the guard. These
// compare both with native fetch over real loopback servers: 127.0.0.1 and localhost are two origins.

const BODY = 'final body';
const sri = `sha256-${createHash('sha256').update(BODY).digest('base64')}`;
const nativeFetch = globalThis.fetch;
const seen: Array<[string, string, string | undefined]> = [];
let protection: any;
let first: Server;
let second: Server;
let a: string; // http://127.0.0.1:port
let b: string; // http://localhost:port

// /r redirects to the other server's /final, or to its own with ?to=same, or to ?next instead of
// /final. ?rp sets the 3xx's Referrer-Policy. /widen redirects to its own /final with unsafe-url, and
// /back redirects to the first server's /final with unsafe-url.
function handler(name: string) {
  return (req: any, res: any) => {
    seen.push([name, req.url.split('?')[0], req.headers.referer]);
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/r') {
      const headers: Record<string, string> = {
        location: `${url.searchParams.get('to') === 'same' ? '' : name === 'a' ? b : a}/${url.searchParams.get('next') ?? 'final'}`,
      };
      if (url.searchParams.has('rp')) headers['referrer-policy'] = url.searchParams.get('rp')!;
      res.writeHead(302, headers);
      res.end('redirect body');
      return;
    }
    if (url.pathname === '/widen') {
      res.writeHead(302, { location: '/final', 'referrer-policy': 'unsafe-url' });
      res.end();
      return;
    }
    if (url.pathname === '/back') {
      res.writeHead(302, { location: `${a}/final`, 'referrer-policy': 'unsafe-url' });
      res.end();
      return;
    }
    res.writeHead(200, { 'x-custom': 'v', 'content-type': 'text/plain' });
    res.end(BODY);
  };
}

const listen = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
};

beforeAll(async () => {
  first = createServer(handler('a'));
  second = createServer(handler('b'));
  a = `http://127.0.0.1:${await listen(first)}`;
  b = `http://localhost:${await listen(second)}`;
});

afterAll(async () => {
  for (const server of [first, second]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

afterEach(() => {
  protection?.uninstallEgress?.();
  protection?.stop?.();
  protection = undefined;
  globalThis.fetch = nativeFetch;
});

const guard = async () => {
  protection = await createProtection({ egress: true, mode: 'block', allowHosts: ['127.0.0.1', 'localhost'] });
  expect(globalThis.fetch).not.toBe(nativeFetch);
};

// The Referer each hop of a call arrived with.
async function referers(call: () => Promise<Response>) {
  seen.length = 0;
  const response = await call();
  expect(await response.text()).toBe(BODY);
  return seen.splice(0).map(([, , referer]) => referer);
}

// Whether a Referer sends no more than another: none, the same, or the other's origin.
const atMost = (sent: string | undefined, native: string | undefined) =>
  sent === undefined || sent === native || (native !== undefined && sent === `${new URL(native).origin}/`);

const unsafeInit = () => ({ referrer: `${a}/page?q=1#frag`, referrerPolicy: 'unsafe-url' as ReferrerPolicy });
const full = () => `${a}/page?q=1`;

describe('egress redirect following sends the referrer Fetch sends', () => {
  it('applies a Referrer-Policy the redirect names to the next hop, as native fetch does', async () => {
    const cases: Array<[string, string | undefined]> = [
      ['origin', `${a}/`],
      ['unsafe-url', full()],
      ['same-origin', undefined],
      ['strict-origin-when-cross-origin', `${a}/`],
      ['origin-when-cross-origin', `${a}/`],
      // The last token naming a policy wins; one naming none is ignored.
      ['origin, not-a-policy', `${a}/`],
      ['no-referrer,unsafe-url', full()],
    ];
    const native = [];
    for (const [rp] of cases) native.push(await referers(() => nativeFetch(`${a}/r?rp=${encodeURIComponent(rp)}`, unsafeInit())));
    // No header leaves the request's own policy.
    const nativeNone = await referers(() => nativeFetch(`${a}/r`, unsafeInit()));
    await guard();
    for (const [i, [rp, expected]] of cases.entries()) {
      const guarded = await referers(() => fetch(`${a}/r?rp=${encodeURIComponent(rp)}`, unsafeInit()));
      expect(guarded, rp).toEqual([full(), expected]);
      expect(guarded, rp).toEqual(native[i]);
    }
    expect(await referers(() => fetch(`${a}/r`, unsafeInit()))).toEqual([full(), full()]);
    expect(nativeNone).toEqual([full(), full()]);
  });

  it('sends no referrer after a redirect that says no-referrer', async () => {
    const native = await referers(() => nativeFetch(`${a}/r?rp=no-referrer`, unsafeInit()));
    await guard();
    const guarded = await referers(() => fetch(`${a}/r?rp=no-referrer`, unsafeInit()));
    expect(guarded).toEqual([full(), undefined]);
    // Node 24 sends none too; Node 20 and 22 send the referrer's origin, which the guard does not.
    expect(native[0]).toBe(full());
    expect([undefined, `${a}/`]).toContain(native[1]);
    // On a same-origin redirect as well.
    expect(await referers(() => fetch(`${a}/r?to=same&rp=no-referrer`, unsafeInit()))).toEqual([full(), undefined]);
  });

  it('works each hop out from the previous one, so a later policy cannot widen it', async () => {
    const init = () => ({ referrer: `${a}/page?q=1`, referrerPolicy: 'origin' as ReferrerPolicy });
    const native = await referers(() => nativeFetch(`${a}/r?next=back`, init()));
    await guard();
    const guarded = await referers(() => fetch(`${a}/r?next=back`, init()));
    expect(guarded).toEqual([`${a}/`, `${a}/`, `${a}/`]);
    expect(guarded).toEqual(native);
  });

  it('never sends more than native when a later redirect widens the policy', async () => {
    // Node's fetch sends less than the standard under these policies; a later unsafe-url redirect
    // must not bring back what an earlier hop left out. Node 24 sends the full referrer to the same
    // origin under no-referrer-when-downgrade, where Node 20 and 22 and the guard send its origin.
    const policies: ReferrerPolicy[] = [
      'same-origin',
      'origin-when-cross-origin',
      'no-referrer-when-downgrade',
      'strict-origin',
      'strict-origin-when-cross-origin',
    ];
    const starts = () => [`${a}/r?to=same&next=widen`, `${b}/r?to=same&next=widen`];
    const init = (referrerPolicy: ReferrerPolicy) => ({ referrer: `${a}/page?q=1`, referrerPolicy });
    const native: Array<Array<string | undefined>> = [];
    for (const policy of policies) {
      for (const start of starts()) native.push(await referers(() => nativeFetch(start, init(policy))));
    }
    await guard();
    let i = 0;
    for (const policy of policies) {
      for (const start of starts()) {
        const guarded = await referers(() => fetch(start, init(policy)));
        const expected = native[i++];
        expect(guarded, `${policy} ${start}`).toHaveLength(expected.length);
        guarded.forEach((sent, hop) => expect(atMost(sent, expected[hop]), `${policy} ${start} hop ${hop}`).toBe(true));
      }
    }
  });

  it('reads a Referrer-Policy padded with other whitespace the way that sends less', async () => {
    const path = `/r?rp=${encodeURIComponent('no-referrer\u00a0')}`;
    const native = await referers(() => nativeFetch(a + path, unsafeInit()));
    await guard();
    const guarded = await referers(() => fetch(a + path, unsafeInit()));
    // Node 24 reads it as no-referrer; Node 20 and 22 then send the origin. The standard ignores it.
    expect(guarded).toEqual([full(), undefined]);
    expect([undefined, `${a}/`]).toContain(native[1]);
  });

  it('keeps both readings of a Referrer-Policy that tie on one hop for the hops after it', async () => {
    // The standard reads this header as unsafe-url, Node's fetch as strict-origin-when-cross-origin.
    // Both send the full referrer on the same-origin hop it names; the cross-origin hop after it, with
    // no header of its own, must send the origin only, as native fetch does.
    const path = `/r?to=same&next=r&rp=${encodeURIComponent('unsafe-url, \u00a0strict-origin-when-cross-origin')}`;
    const native = await referers(() => nativeFetch(a + path, unsafeInit()));
    await guard();
    const guarded = await referers(() => fetch(a + path, unsafeInit()));
    expect(native).toEqual([full(), full(), `${a}/`]);
    expect(guarded).toEqual(native);
  });

  it('keeps a Request referrer and a redirect policy on every hop', async () => {
    const request = (rp?: string) =>
      new Request(`${a}/r${rp ? `?rp=${rp}` : ''}`, { referrer: `${a}/from`, referrerPolicy: 'unsafe-url' });
    const nativeNone = await referers(() => nativeFetch(request()));
    const nativeNo = await referers(() => nativeFetch(request('no-referrer')));
    await guard();
    // Node 20 and 22 keep the Request's referrer; Node 24 copies a Request without it and sends none.
    expect(await referers(() => fetch(request()))).toEqual(nativeNone);
    const guardedNo = await referers(() => fetch(request('no-referrer')));
    expect(guardedNo[0]).toBe(nativeNo[0]);
    expect(guardedNo[1]).toBeUndefined();
    // With the Request's default policy, the cross-origin hop carries the origin only.
    const plain = () => new Request(`${a}/r`, { referrer: `${a}/from?x=1` });
    const nativePlain = await referers(() => nativeFetch(plain()));
    expect(await referers(() => fetch(plain()))).toEqual(nativePlain);
  });

  it('sends no referrer when the caller set none', async () => {
    await guard();
    expect(await referers(() => fetch(`${a}/r?rp=unsafe-url`))).toEqual([undefined, undefined]);
    expect(await referers(() => fetch(`${a}/r?rp=unsafe-url`, { referrer: '' }))).toEqual([undefined, undefined]);
  });
});

describe('requestReferrer', () => {
  const ref = 'https://user:pw@a.example/p?q=1#frag';

  it('strips credentials and the fragment, and keeps the origin only where the policy says so', () => {
    expect(requestReferrer(ref, 'unsafe-url', 'http://b.example/')).toBe('https://a.example/p?q=1');
    expect(requestReferrer(ref, 'origin', 'http://b.example/')).toBe('https://a.example/');
    expect(requestReferrer(ref, 'no-referrer', 'https://a.example/')).toBeNull();
    expect(requestReferrer(ref, 'same-origin', 'https://b.example/')).toBeNull();
    expect(requestReferrer(ref, 'origin-when-cross-origin', 'https://b.example/')).toBe('https://a.example/');
  });

  it('sends no more than Node sends where Node sends less than the standard', () => {
    // The standard sends the full referrer to the same origin under all three.
    expect(requestReferrer(ref, 'same-origin', 'https://a.example/x')).toBeNull();
    expect(requestReferrer(ref, 'origin-when-cross-origin', 'https://a.example/')).toBe('https://a.example/');
    expect(requestReferrer(ref, 'no-referrer-when-downgrade', 'https://a.example/')).toBe('https://a.example/');
    // Hosts some Node versions trust count as trustworthy for the referrer, not for the destination.
    expect(requestReferrer('http://app.localhost./p', 'strict-origin', 'http://b.example/')).toBeNull();
    expect(requestReferrer('http://a.example/p', 'strict-origin', 'http://app.localhost./')).toBe('http://a.example/');
  });

  it('sends nothing from a trustworthy referrer to an untrustworthy destination under the strict policies', () => {
    for (const policy of ['strict-origin', 'strict-origin-when-cross-origin', '', 'no-referrer-when-downgrade']) {
      expect(requestReferrer(ref, policy, 'http://b.example/'), policy).toBeNull();
    }
    expect(requestReferrer(ref, 'strict-origin', 'https://b.example/')).toBe('https://a.example/');
    expect(requestReferrer(ref, 'strict-origin-when-cross-origin', 'https://b.example/')).toBe('https://a.example/');
    expect(requestReferrer(ref, 'strict-origin-when-cross-origin', 'https://a.example/z')).toBe('https://a.example/p?q=1');
    expect(requestReferrer(ref, 'no-referrer-when-downgrade', 'https://b.example/')).toBe('https://a.example/');
    // Loopback and localhost are potentially trustworthy, so http to them is no downgrade.
    expect(requestReferrer(ref, 'strict-origin', 'http://127.0.0.1:8080/')).toBe('https://a.example/');
    expect(requestReferrer(ref, 'strict-origin', 'http://app.localhost/')).toBe('https://a.example/');
    expect(requestReferrer(ref, 'strict-origin', 'http://[::1]/')).toBe('https://a.example/');
    // An http referrer is never downgraded from.
    expect(requestReferrer('http://a.example/p', 'strict-origin', 'http://b.example/')).toBe('http://a.example/');
  });

  it('sends nothing for no referrer, the client, or a referrer that is not http(s)', () => {
    expect(requestReferrer('', 'unsafe-url', 'https://a.example/')).toBeNull();
    expect(requestReferrer('about:client', 'unsafe-url', 'https://a.example/')).toBeNull();
    expect(requestReferrer('data:text/plain,x', 'unsafe-url', 'https://a.example/')).toBeNull();
    expect(requestReferrer(null, 'unsafe-url', 'https://a.example/')).toBeNull();
  });

  it('falls back to the origin for a referrer longer than 4096 characters', () => {
    const long = `https://a.example/${'x'.repeat(5000)}`;
    expect(requestReferrer(long, 'unsafe-url', 'https://a.example/')).toBe('https://a.example/');
    // Measured after credentials and the fragment are taken off.
    const atLimit = `https://a.example/${'x'.repeat(4096 - 'https://a.example/'.length)}`;
    expect(requestReferrer(`https://u:p@a.example/${atLimit.slice(18)}#${'f'.repeat(100)}`, 'unsafe-url', 'https://b.example/')).toBe(atLimit);
  });

  it('parses a Referrer-Policy header as Fetch does', () => {
    expect(referrerPolicyFromHeader('no-referrer')).toBe('no-referrer');
    expect(referrerPolicyFromHeader('unsafe-url, origin')).toBe('origin');
    expect(referrerPolicyFromHeader('origin, unknown')).toBe('origin');
    expect(referrerPolicyFromHeader(' \tsame-origin\t ')).toBe('same-origin');
    expect(referrerPolicyFromHeader('no-referrer\u00a0')).toBe('');
    expect(referrerPolicyFromHeader('no-referrer\u00a0', true)).toBe('no-referrer');
    expect(referrerPolicyFromHeader('Origin')).toBe('');
    expect(referrerPolicyFromHeader('')).toBe('');
    expect(referrerPolicyFromHeader(null)).toBe('');
  });
});

describe('referrerPoliciesAfterRedirect', () => {
  it('keeps every policy either reading of the header leaves until a later header names one', () => {
    const tie = 'unsafe-url, \u00a0strict-origin-when-cross-origin';
    let policies = referrerPoliciesAfterRedirect(new Set(['origin']), tie);
    expect([...policies]).toEqual(['unsafe-url', 'strict-origin-when-cross-origin']);
    // No header leaves the set as it is.
    policies = referrerPoliciesAfterRedirect(policies, null);
    expect([...policies]).toEqual(['unsafe-url', 'strict-origin-when-cross-origin']);
    // A reading that names nothing keeps the earlier ones beside the policy the other names.
    expect([...referrerPoliciesAfterRedirect(policies, 'no-referrer\u00a0')]).toEqual([
      'unsafe-url',
      'strict-origin-when-cross-origin',
      'no-referrer',
    ]);
    // A header both read alike replaces the set.
    expect([...referrerPoliciesAfterRedirect(policies, 'origin')]).toEqual(['origin']);
  });

  it('sends the least any kept policy sends, on every hop', () => {
    const policies = referrerPoliciesAfterRedirect(new Set(['']), 'unsafe-url, \u00a0strict-origin-when-cross-origin');
    const ref = 'https://a.example/p?q=1';
    // Same origin: both send the full referrer, and the first is named.
    expect(leastReferrer(ref, policies, 'https://a.example/x')).toEqual({ policy: 'unsafe-url', sent: ref });
    // Cross origin: the origin only, whichever was named on the hop before.
    expect(leastReferrer(ref, policies, 'https://b.example/')).toEqual({
      policy: 'strict-origin-when-cross-origin',
      sent: 'https://a.example/',
    });
    // Native caps apply under every kept policy.
    expect(leastReferrer(ref, new Set(['unsafe-url', 'same-origin']), 'https://a.example/').sent).toBeNull();
    expect(leastReferrer(null, policies, 'https://a.example/')).toEqual({ policy: 'unsafe-url', sent: null });
  });
});

describe('egress redirect following hands back the response native fetch would', () => {
  // What a caller can observe of a response without reading it twice.
  async function observe(response: Response) {
    const clone = response.clone();
    let setError: string | null = null;
    try {
      response.headers.set('x-added', '1');
    } catch (error) {
      setError = (error as Error).constructor.name;
    }
    const text = await response.text();
    let rereadError: string | null = null;
    try {
      await response.text();
    } catch (error) {
      rereadError = (error as Error).constructor.name;
    }
    return {
      url: response.url,
      redirected: response.redirected,
      type: response.type,
      status: response.status,
      custom: response.headers.get('x-custom'),
      setError,
      text,
      rereadError,
      bodyUsed: response.bodyUsed,
      clone: { url: clone.url, redirected: clone.redirected, type: clone.type, text: await clone.text() },
    };
  }

  const calls: Array<[string, RequestInit]> = [
    ['/r', {}],
    ['/r?to=same', {}],
    ['/final', {}],
    ['/r', { integrity: sri }],
    ['/r?to=same', { integrity: sri }],
    ['/final', { integrity: sri }],
    ['/r?next=back', { integrity: sri }],
  ];

  it('matches url, redirected, type, read-only headers, clone and a body read once', async () => {
    const native = [];
    for (const [path, init] of calls) native.push(await observe(await nativeFetch(a + path, init)));
    await guard();
    for (const [i, [path, init]] of calls.entries()) {
      const guarded = await observe(await fetch(a + path, init));
      expect(guarded, `${path} ${JSON.stringify(init)}`).toEqual(native[i]);
    }
    expect(native[3]).toMatchObject({ url: `${b}/final`, redirected: true, type: 'cors', setError: 'TypeError' });
  });

  it('hands back the response of the underlying fetch when integrity holds', async () => {
    let returned: Response | undefined;
    const underlying = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      returned = await underlying(input, init);
      return returned;
    }) as any;
    await guard();
    const response = await fetch(`${a}/r`, { integrity: sri });
    expect(response).toBe(returned);
    expect(await response.text()).toBe(BODY);
  });
});
