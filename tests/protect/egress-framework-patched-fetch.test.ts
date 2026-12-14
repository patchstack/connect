import { afterEach, describe, expect, it } from 'vitest';
import { createProtection } from '../../src/protect/runtime.js';

// Next.js 14 patches the global fetch before each request unless the fetch it finds there carries its
// mark. With the guard on top of an already patched fetch, the framework has to find that mark, or it
// patches again and every call then goes through the framework's fetch twice.

const originalFetch = globalThis.fetch;
const TARGET = 'http://93.184.216.34/api';
const store = { name: 'request store' };
let protection: any;
let throughFramework = 0;

afterEach(async () => {
  await protection?.stop();
  protection = undefined;
  globalThis.fetch = originalFetch;
  throughFramework = 0;
});

// The framework's rule, as its published source has it: patch unless the global fetch is marked.
function patchAsNext14Does() {
  const found: any = globalThis.fetch;
  if ('__nextPatched' in found && found.__nextPatched === true) return;
  const patched: any = async (input: unknown, init: unknown) => {
    throughFramework++;
    return found(input, init);
  };
  patched.__nextPatched = true;
  patched.__nextGetStaticStore = () => store;
  patched._nextOriginalFetch = found;
  globalThis.fetch = patched;
}

const stubNetwork = () => {
  globalThis.fetch = (async () => new Response('stub')) as any;
};

describe('the guard over a fetch the framework has patched', () => {
  it('is left on top when the framework looks again, so a call passes the framework once', async () => {
    stubNetwork();
    patchAsNext14Does();
    protection = await createProtection({ egress: true, mode: 'block' });
    const guarded = globalThis.fetch;

    patchAsNext14Does();

    expect(globalThis.fetch).toBe(guarded);
    expect(await (await fetch(TARGET, { method: 'POST', body: 'payload' })).text()).toBe('stub');
    expect(throughFramework).toBe(1);
  });

  it('answers for the request store the framework keeps on its fetch', async () => {
    stubNetwork();
    patchAsNext14Does();
    protection = await createProtection({ egress: true, mode: 'block' });

    expect((globalThis.fetch as any).__nextGetStaticStore()).toBe(store);
  });

  it('does not hand out the fetch beneath it', async () => {
    stubNetwork();
    patchAsNext14Does();
    protection = await createProtection({ egress: true, mode: 'block' });

    expect((globalThis.fetch as any)._nextOriginalFetch).toBeUndefined();
    await expect(fetch('http://127.0.0.1/admin')).rejects.toThrow(/Patchstack blocked/);
  });
});

describe('the guard over a fetch the framework has not patched yet', () => {
  it('is patched over, and still refuses a disallowed destination', async () => {
    stubNetwork();
    protection = await createProtection({ egress: true, mode: 'block' });
    const guarded = globalThis.fetch;

    patchAsNext14Does();

    expect(globalThis.fetch).not.toBe(guarded);
    await expect(fetch('http://127.0.0.1/admin')).rejects.toThrow(/Patchstack blocked/);
    expect(await (await fetch(TARGET)).text()).toBe('stub');
    expect(throughFramework).toBe(2);
  });
});
