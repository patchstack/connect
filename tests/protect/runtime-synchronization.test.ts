import { afterEach, expect, it, vi } from 'vitest';
import { createProtection } from '../../src/protect/runtime.js';
import { requestRefresh } from '../../src/protect/rules/request-refresh.js';
import { clearPulseToken } from '../../src/pulse-token.js';

const build = 'a'.repeat(64);
const rule = {id:'synthetic',build_scope:build,rule_v2:[{parameter:'get.q',match:{type:'contains',value:'attack'}}]};
const options = {siteUuid:'11111111-1111-4111-8111-111111111111',pulseAuth:'synthetic-credential-1234',pulseRulesUrl:'https://api.example.test/monitor/pulse',buildId:build,cache:false,reportManifest:false,reportDetections:false,mode:'block',onError:()=>{}};
afterEach(() => {vi.useRealTimers();vi.unstubAllGlobals();vi.unstubAllEnvs();clearPulseToken();});

function service() {
  let rules: unknown[] = [];
  let readiness = 'pending';
  let offline = false;
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('/token')) return Response.json({access_token:'synthetic-token',expires_in:3600});
    if (offline) return new Response('',{status:503});
    return Response.json({firewall:rules},{headers:{'X-Patchstack-Build-Match':'match','X-Patchstack-Build-ID':build,'X-Patchstack-Map-Rules':readiness}});
  });
  vi.stubGlobal('fetch',fetch);
  return {fetch, publish:()=>{rules=[rule];readiness='ready';},offline:()=>{offline=true;}};
}

it('refreshes before evaluating resumed Fetch requests and shares a concurrent burst', async () => {
  vi.useFakeTimers();
  const api = service();
  const p = await createProtection({...options,requestRefreshMs:1000});
  try {
    expect(p.synchronization.mapRules).toBe('pending');
    const before = api.fetch.mock.calls.length;
    api.publish(); await vi.advanceTimersByTimeAsync(2000);
    const results = await Promise.all(Array.from({length:20},()=>p.fetchGuard()(new Request('https://app.example.test/?q=attack'))));
    expect(results.every(response=>response?.status===403)).toBe(true);
    expect(api.fetch.mock.calls.length-before).toBe(1);
    expect(p.synchronization).toMatchObject({buildId:build,matched:true,mapRules:'ready',rules:{scoped:1,scopedBlocking:1}});
    api.offline();
    await p.refresh();
    expect(p.synchronization).toMatchObject({buildId:build,matched:false,mapRules:'unknown',source:{ok:false,origin:'cache'}});
    await p.stopRefresh();
    const stopped = api.fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(100000);
    await p.fetchGuard()(new Request('https://app.example.test/'));
    expect(api.fetch.mock.calls.length).toBe(stopped);
    await p.refresh();
    expect(api.fetch.mock.calls.length).toBe(stopped+1);
  } finally { await p.stop(); }
});

it.each(['express','node'] as const)('refreshes a resumed %s request before screening', async adapter => {
  vi.useFakeTimers(); const api=service();
  const p = await createProtection({...options,requestRefreshMs:1000});
  try {
    api.publish(); await vi.advanceTimersByTimeAsync(2000);
    const req = {method:'GET',url:'/?q=attack',originalUrl:'/?q=attack',headers:{},query:{q:'attack'},body:{},socket:{remoteAddress:'127.0.0.1'}};
    const response: any = {statusCode:200,setHeader:vi.fn()};
    const end = new Promise<void>(resolve=> {response.end=()=>resolve();response.json=()=>resolve();response.send=()=>resolve();});
    response.status=(code:number)=>{response.statusCode=code;return response;};response.type=()=>response;
    const next=vi.fn(); p[adapter]()(req,response,next);
    await end;
    expect(response.statusCode).toBe(403);expect(next).not.toHaveBeenCalled();
  } finally {await p.stop();}
});

it('bounds a hung request refresh, backs off and stops without holding subsequent app requests', async () => {
  vi.useFakeTimers();
  const tick = vi.fn(()=>new Promise(()=>{}));
  const scheduler = requestRefresh(tick,{intervalMs:1000,timeoutMs:100});
  expect(scheduler.check()).toBeNull();
  await vi.advanceTimersByTimeAsync(1000);
  const first=scheduler.check(); expect(first?.wait).toBe(true); expect(scheduler.check()?.promise).toBe(first?.promise);
  await vi.advanceTimersByTimeAsync(101);await first?.promise;
  expect(scheduler.check()).toBeNull(); expect(tick).toHaveBeenCalledOnce();
  scheduler.stop();await vi.advanceTimersByTimeAsync(100000);expect(scheduler.check()).toBeNull();
});

it('lets a sync request fetch before the interval, at most once per gap, and not past a backoff otherwise', async () => {
  vi.useFakeTimers();
  const tick = vi.fn(async () => ({ok:true}));
  const scheduler = requestRefresh(tick,{intervalMs:300000,timeoutMs:100,forceGapMs:15000});
  expect(scheduler.check()).toBeNull();
  await scheduler.check(true)?.promise; expect(tick).toHaveBeenCalledTimes(1);
  expect(scheduler.check(true)).toBeNull(); expect(tick).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(15000);
  await scheduler.check(true)?.promise; expect(tick).toHaveBeenCalledTimes(2);
  expect(scheduler.check()).toBeNull();
});

it('applies a rule published since the last fetch on a request carrying the sync header, within the interval', async () => {
  vi.useFakeTimers(); const api=service();
  const p = await createProtection({...options,requestRefreshMs:300000});
  try {
    api.publish();
    // Within the interval an ordinary request keeps the rules it has.
    expect(await p.fetchGuard()(new Request('https://app.example.test/?q=attack'))).toBeNull();
    const before = api.fetch.mock.calls.length;
    const synced = await p.fetchGuard()(new Request('https://app.example.test/?q=attack',{headers:{'x-patchstack-sync':'1'}}));
    expect(synced?.status).toBe(403);
    expect(api.fetch.mock.calls.length-before).toBe(1);
    // A second sync inside the gap does not fetch again.
    await p.fetchGuard()(new Request('https://app.example.test/',{headers:{'x-patchstack-sync':'1'}}));
    expect(api.fetch.mock.calls.length-before).toBe(1);
  } finally { await p.stop(); }
});

it('applies a newly published rule on an express request carrying the sync header', async () => {
  vi.useFakeTimers(); const api=service();
  const p = await createProtection({...options,requestRefreshMs:300000});
  try {
    api.publish();
    const req = {method:'GET',url:'/?q=attack',originalUrl:'/?q=attack',headers:{'x-patchstack-sync':'1'},query:{q:'attack'},body:{},socket:{remoteAddress:'127.0.0.1'}};
    const response: any = {statusCode:200,setHeader:vi.fn()};
    const end = new Promise<void>(resolve=> {response.end=()=>resolve();response.json=()=>resolve();response.send=()=>resolve();});
    response.status=(code:number)=>{response.statusCode=code;return response;};response.type=()=>response;
    const next=vi.fn(); p.express()(req,response,next);
    await end;
    expect(response.statusCode).toBe(403);
  } finally {await p.stop();}
});

it('re-checks in the background every 30 seconds, so no request waits, and applies the change next', async () => {
  vi.useFakeTimers(); const api=service();
  const p = await createProtection({...options,refreshMs:300000});
  try {
    const before = api.fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10000);
    await p.fetchGuard()(new Request('https://app.example.test/'));
    expect(api.fetch.mock.calls.length).toBe(before);
    api.publish(); await vi.advanceTimersByTimeAsync(21000);
    // The request that starts the check is answered with the rules it has; it does not wait for the fetch.
    const waitUntil = vi.fn();
    expect(await p.fetch(()=>new Response('ok'))(new Request('https://app.example.test/?q=attack'),{},{waitUntil}).then(r=>r.status)).toBe(200);
    expect(waitUntil).toHaveBeenCalled();
    await Promise.all(waitUntil.mock.calls.map(([work])=>work));
    expect(api.fetch.mock.calls.length-before).toBe(1);
    // The next request runs on the new rules.
    expect((await p.fetchGuard()(new Request('https://app.example.test/?q=attack')))?.status).toBe(403);
  } finally { await p.stop(); }
});

it('still makes the request wait once the rules are past the full interval', async () => {
  vi.useFakeTimers(); const api=service();
  const p = await createProtection({...options,refreshMs:300000});
  try {
    api.publish(); await vi.advanceTimersByTimeAsync(301000);
    expect((await p.fetchGuard()(new Request('https://app.example.test/?q=attack')))?.status).toBe(403);
  } finally { await p.stop(); }
});

it('waits once past an explicit requestRefreshMs', async () => {
  vi.useFakeTimers(); const api=service();
  const p = await createProtection({...options,refreshMs:300000,requestRefreshMs:60000});
  try {
    api.publish(); await vi.advanceTimersByTimeAsync(61000);
    expect((await p.fetchGuard()(new Request('https://app.example.test/?q=attack')))?.status).toBe(403);
  } finally { await p.stop(); }
});

it('keeps the stale deadline when a background check fails or is cut off', async () => {
  vi.useFakeTimers();
  const tick = vi.fn(async () => { throw new Error('cut off'); });
  const scheduler = requestRefresh(tick,{intervalMs:300000,backgroundMs:30000,timeoutMs:100});
  await vi.advanceTimersByTimeAsync(31000);
  const background = scheduler.check();
  expect(background?.wait).toBe(false);
  await background?.promise;
  // A host with no waitUntil cuts every background check off; the refresh a request waits for still comes due.
  await vi.advanceTimersByTimeAsync(270000);
  expect(scheduler.check()?.wait).toBe(true);
});

it('hands a background check to Vercel\'s request context when the request is the only argument', async () => {
  vi.useFakeTimers(); service();
  const kept: Promise<unknown>[] = [];
  const key = Symbol.for('@vercel/request-context');
  (globalThis as any)[key] = { get: () => ({ waitUntil: (work: Promise<unknown>) => { kept.push(work); } }) };
  const p = await createProtection({...options,refreshMs:300000});
  try {
    await vi.advanceTimersByTimeAsync(31000);
    // As a Next.js middleware calls it: the request alone.
    expect(await p.fetchGuard()(new Request('https://app.example.test/'))).toBeNull();
    expect(kept).toHaveLength(1);
  } finally { delete (globalThis as any)[key]; await p.stop(); }
});

/**
 * A request whose host ends all it began with its response, as a Worker given no `waitUntil` does: the
 * fetches `held` names never settle, and its timers never fire.
 */
async function cutOff(api: ReturnType<typeof service>, held: (url: string) => boolean, request: () => Promise<unknown>) {
  vi.stubGlobal('fetch', (url: string) => (held(url) ? new Promise(() => {}) : api.fetch(url)));
  const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => 0) as unknown as typeof setTimeout);
  await request();
  for (let i = 0; i < 50; i++) await Promise.resolve();
  timers.mockRestore();
  vi.stubGlobal('fetch', api.fetch);
}

it.each([
  ['the rules request', (url: string) => !url.endsWith('/token')],
  ['the credential exchange', (url: string) => url.endsWith('/token')],
])('fetches again after the host ended %s of a background check, its timers included', async (_name, held) => {
  vi.useFakeTimers(); const api=service();
  const p = await createProtection({...options,refreshMs:300000});
  try {
    clearPulseToken();
    await vi.advanceTimersByTimeAsync(31000);
    await cutOff(api, held, async () => expect(await p.fetchGuard()(new Request('https://app.example.test/?q=attack'))).toBeNull());
    api.publish();
    // Its own timeout is past, so the next checks start afresh: one of them applies the published rule.
    let status: number | undefined;
    for (let i = 0; i < 12 && status !== 403; i++) {
      await vi.advanceTimersByTimeAsync(10000);
      status = (await p.fetchGuard()(new Request('https://app.example.test/?q=attack')))?.status;
    }
    expect(status).toBe(403);
  } finally { await p.stop(); }
});

it('fetches in the request that finds the rules stale, soon after the host ended a background check', async () => {
  vi.useFakeTimers(); const api=service();
  const p = await createProtection({...options,refreshMs:40000});
  try {
    await vi.advanceTimersByTimeAsync(31000);
    await cutOff(api, () => true, () => p.fetchGuard()(new Request('https://app.example.test/')));
    api.publish();
    await vi.advanceTimersByTimeAsync(10000);
    expect((await p.fetchGuard()(new Request('https://app.example.test/?q=attack')))?.status).toBe(403);
  } finally { await p.stop(); }
});

it('does not leave an explicit refresh waiting for a check the host ended', async () => {
  vi.useFakeTimers(); const api=service();
  const p = await createProtection({...options,refreshMs:300000});
  try {
    await vi.advanceTimersByTimeAsync(31000);
    await cutOff(api, () => true, () => p.fetchGuard()(new Request('https://app.example.test/')));
    api.publish();
    const refreshed = p.refresh();
    await vi.advanceTimersByTimeAsync(61000);
    expect(await refreshed).toMatchObject({ok:true});
  } finally { await p.stop(); }
});

it('hands a background check to the Workers runtime when no execution context was passed', async () => {
  vi.useFakeTimers(); service();
  const kept: Promise<unknown>[] = [];
  const builtin = process.getBuiltinModule;
  vi.spyOn(process, 'getBuiltinModule').mockImplementation(((id: string) =>
    id === 'cloudflare:workers' ? { waitUntil: (work: Promise<unknown>) => { kept.push(work); } } : builtin.call(process, id)) as typeof builtin);
  const p = await createProtection({...options,refreshMs:300000});
  try {
    await vi.advanceTimersByTimeAsync(31000);
    expect(await p.fetchGuard()(new Request('https://app.example.test/'))).toBeNull();
    expect(kept).toHaveLength(1);
  } finally { vi.restoreAllMocks(); await p.stop(); }
});

it('does not create request-driven traffic for a manual-only guard', async () => {
  vi.useFakeTimers();const api=service();const p=await createProtection({...options,refreshMs:0});
  try {const before=api.fetch.mock.calls.length;await vi.advanceTimersByTimeAsync(1000000);await p.fetchGuard()(new Request('https://app.example.test/'));expect(api.fetch.mock.calls.length).toBe(before);}
  finally {await p.stop();}
});

it('queues an explicit refresh behind a request refresh without overlapping or losing it', async () => {
  vi.useFakeTimers(); const api=service();
  const p=await createProtection({...options,requestRefreshMs:1000});
  let release!:()=>void;
  const paused=new Promise<void>(resolve=>{release=resolve;});
  let attempts=0;
  vi.stubGlobal('fetch',async(url:string)=>{attempts++;if(attempts===1)await paused;return api.fetch(url);});
  try {
    await vi.advanceTimersByTimeAsync(2000);
    const request=p.fetchGuard()(new Request('https://app.example.test/'));
    await vi.advanceTimersByTimeAsync(0);expect(attempts).toBe(1);
    const manual=p.refresh();await vi.advanceTimersByTimeAsync(0);expect(attempts).toBe(1);
    release();await Promise.all([request,manual]);expect(attempts).toBe(2);
  } finally {release();await p.stop();}
});

it('does not adopt a newly written stamp through a mutable bundled rules object', async () => {
  const api=service();
  const rules:any={firewall:[],_patchstack:{build_id:build}};
  const p=await createProtection({...options,buildId:undefined,rules});
  try {
    rules._patchstack.build_id='b'.repeat(64);
    await p.refresh();
    expect(p.synchronization.buildId).toBe(build);
    expect(p.synchronization.matched).toBe(true);
    expect(api.fetch).toHaveBeenCalled();
  } finally {await p.stop();}
});

it('fetches before the handler of a Next.js entry a host calls itself, where no guard screens the request', async () => {
  vi.useFakeTimers();
  const api = service();
  const p = await createProtection({...options,requestRefreshMs:1000,probes:true});
  const entries = () => (globalThis as any)[Symbol.for('@patchstack/connect.nextRequests')];
  try {
    const rules = () => api.fetch.mock.calls.filter(([url]) => String(url).includes('/rules/')).length;
    const before = rules();
    await entries().hold({headers:{}}, {});
    expect(rules()).toBe(before);
    await vi.advanceTimersByTimeAsync(1500);
    await entries().hold({headers:{}}, {});
    expect(rules()).toBe(before+1);
  } finally {
    p.stop();
  }
  expect(entries().hold).toBeNull();
});

it('waits 2 seconds for the first rules in a hosted function, asks again in the background, and 5 seconds elsewhere', async () => {
  vi.useFakeTimers();
  for (const [name, limit] of [['VERCEL', 2000], ['AWS_LAMBDA_FUNCTION_NAME', 2000], [null, 5000]] as const) {
    vi.stubEnv('VERCEL', '');
    vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', '');
    if (name) vi.stubEnv(name, '1');
    clearPulseToken();
    let hang = true;
    const fetch = vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/token')) return Promise.resolve(Response.json({access_token:'synthetic-token',expires_in:3600}));
      if (!hang) return Promise.resolve(Response.json({firewall:[rule]},{headers:{'X-Patchstack-Build-Match':'match','X-Patchstack-Build-ID':build,'X-Patchstack-Map-Rules':'ready'}}));
      return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort',()=>reject(init!.signal!.reason),{once:true}));
    });
    vi.stubGlobal('fetch',fetch);
    const waits: Promise<unknown>[] = [];
    vi.stubGlobal(Symbol.for('@vercel/request-context') as never, {get:()=>({waitUntil:(p: Promise<unknown>)=>waits.push(p)})});
    let made: Awaited<ReturnType<typeof createProtection>> | null = null;
    void createProtection(options).then((p)=>{made=p;});
    await vi.advanceTimersByTimeAsync(limit-300);
    expect([name, made]).toEqual([name, null]);
    hang = false;
    await vi.advanceTimersByTimeAsync(600);
    expect([name, made === null]).toEqual([name, false]);
    expect([name, waits.length]).toEqual([name, name ? 1 : 0]);
    if (name) {
      await Promise.all(waits);
      expect(made!.ruleSource).toMatchObject({ok:true,origin:'api'});
    }
    await made!.stop();
  }
});

it('builds one guard for the copies of a guard module in a Next.js function, and hands its reports to the host', async () => {
  const entries = Symbol.for('@patchstack/connect.nextRequests');
  vi.stubGlobal(entries as never, {});
  const fetch = vi.fn((url: string) => Promise.resolve(url.endsWith('/token')
    ? Response.json({access_token:'synthetic-token',expires_in:3600})
    : Response.json({firewall:[rule]},{headers:{'X-Patchstack-Build-Match':'match','X-Patchstack-Build-ID':build,'X-Patchstack-Map-Rules':'ready'}})));
  vi.stubGlobal('fetch',fetch);
  const guard = {siteUuid:options.siteUuid,pulseAuth:'1-synthetic',mode:'block',refreshMs:300_000,rules:{firewall:[]}} as const;
  const copy = () => createProtection(structuredClone(guard) as never);
  const [apart, other] = await Promise.all([copy(), copy()]);
  expect(apart).not.toBe(other);
  await Promise.all([apart.stop(), other.stop()]);
  vi.stubEnv('VERCEL','1');
  const [one, two] = await Promise.all([copy(), copy()]);
  expect(two).toBe(one);
  expect(await copy()).toBe(one);
  const own = await createProtection({...structuredClone(guard),onError:()=>{}} as never);
  expect(own).not.toBe(one);
  await Promise.all([own.stop(), one.stop()]);
  const next = await copy();
  expect(next).not.toBe(one);
  await next.stop();
});
