// The snippet a Next.js build adds to its compiled server entries, so a probe rule can answer a request
// with 403 where a hosting platform calls an entry's `handler(req, res)` itself: Vercel's and Netlify's
// functions and AWS adapters do, and no request passes Node's HTTP server events there. The runtime's side
// is `src/protect/probes/entry-requests.js`.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, isAbsolute, sep } from 'node:path';
import { STARTER_FILE } from '../protect/probes/stub.js';
import { startedApps } from './starter.js';

/** Says that an entry carries the snippet: a build may leave an entry of the build before as it is. */
const MARK = '/* @patchstack/connect: Next.js entry */';

/**
 * Wraps the entry's `handler`: it runs with the request and its response in an AsyncLocalStorage that every
 * entry of the process shares. Nothing else happens on a request, whatever the rules. An entry's exports
 * are getters a bundler defined for good, so the entry exports an object of its own with the same ones.
 *
 * `hold(request, context)`, null until something sets it, is called before the handler, which waits for a
 * promise it returns: the first sign of a request in a function that has no HTTP server.
 *
 * `starter`, the way from the entry to the starter (`starter.ts`), is loaded before the first request, so the
 * probe rules start there too where no guard does. With `late`, the build has a guard, which Next.js loads
 * inside the first request: the starter is loaded only where none came by the time a request was served, or in
 * two seconds. With no `starter`, the snippet loads nothing but Node's own modules.
 */
export const nextEntrySource = (starter: string | null = null, late = false): string =>
  `;${MARK}(function(S,L){try{var g=globalThis,K=Symbol.for("@patchstack/connect.nextRequests"),b=g.process.getBuiltinModule;if(typeof b!="function")return;` +
  'var H=b("node:async_hooks"),s=g[K];' +
  'if(!s)Object.defineProperty(g,K,{value:s={requests:new H.AsyncLocalStorage,byRequest:new WeakMap,hold:null},configurable:true});' +
  'function start(){var k=g[Symbol.for("@patchstack/connect.probeStart")],P=g.process;try{if(k&&k.ready){s.started=1;return}' +
  'if(k&&k.building||P.env.NEXT_PHASE=="phase-production-build")return;if(L&&!s.served&&Date.now()-(s.since=s.since||Date.now())<2e3)return;' +
  's.started=1;s.starting=1;b("node:module").createRequire(__filename)(S).start()}catch(e){}s.starting=0}' +
  'function served(){s.served=1}' +
  'function w(m){var h=m&&m.handler,d;if(typeof h!="function")return m;d=Object.getOwnPropertyDescriptors(m);' +
  'd.handler={enumerable:true,configurable:true,value:function(q,r){var t=this,a=arguments,c=s.requests.getStore(),p;' +
  'function run(){return h.apply(t,a)}' +
  'function go(){var e={request:q,response:r,entry:H.executionAsyncResource()};s.byRequest.set(q,e);var v=s.requests.run(e,run);if(L&&!s.served){if(v&&typeof v.then=="function")v.then(served,served);else served()}return v}' +
  'if(!q||typeof q!="object"||!r||typeof r.setHeader!="function"||c&&c.response===r)return run();' +
  'if(S&&!s.started)start();try{p=s.hold&&s.hold(q,a[2])}catch(e){}return p&&typeof p.then=="function"?p.then(go,go):go()}};' +
  'return Object.create(m,d)}' +
  'var m=module.exports;module.exports=m&&typeof m.then=="function"?m.then(w):w(m)' +
  `}catch(e){}})(${JSON.stringify(starter)},${late});\n`;

/** The snippet with no starter to load. */
export const NEXT_ENTRY_SOURCE = nextEntrySource();

/**
 * Added to the compiled `instrumentation` file: in a hosted function, whose first request runs `register()`, that
 * request waits for a guard `register()` starts and does not wait for, as the one `protect` wrote before 0.6.6 does.
 * A server listens at once, and a guard in it is ready by the time requests come.
 */
export const INSTRUMENTATION_SOURCE = ';/* @patchstack/connect: Next.js instrumentation */(function(){try{' +
  'function w(m){var f=m&&m.register,d;if(typeof f!="function")return m;d=Object.getOwnPropertyDescriptors(m);' +
  'd.register={enumerable:true,configurable:true,value:function(){var v=f.apply(this,arguments),E=process.env;' +
  'if(!E.VERCEL&&!E.AWS_LAMBDA_FUNCTION_NAME)return v;' +
  'return Promise.resolve(v).then(function(r){var k=globalThis[Symbol.for("@patchstack/connect.probeStart")];function t(){return r}' +
  'return k&&k.pending?k.pending.then(t,t):r})}};return Object.create(m,d)}' +
  'var m=module.exports;module.exports=m&&typeof m.then=="function"?m.then(w):w(m)}catch(e){}})();\n';

/** Add that to the build's compiled `instrumentation` file, where it has one. */
function wrapInstrumentation(server: string): void {
  const file = join(server, 'instrumentation.js');
  try {
    if (!existsSync(file)) return;
    const source = readFileSync(file, 'utf8');
    if (!source.includes(INSTRUMENTATION_SOURCE)) writeFileSync(file, `${source}\n${INSTRUMENTATION_SOURCE}`);
  } catch (error) {
    console.warn(`[patchstack] dormant probes: could not add to instrumentation.js (${(error as Error)?.message ?? error}); in a hosted function the first request may pass before the rules arrive.`);
  }
}

/**
 * Add the snippet to every server entry of the build in `<dist>/server`: the files its manifests list that
 * run on Node, which are the ones Next.js traced (an edge route has no trace). After the starter is
 * written, which it names; `late` as for the snippet. Returns how many carry it.
 */
export function wrapNextEntries(server: string, late = false): number {
  wrapInstrumentation(server);
  const files = new Set<string>();
  for (const manifest of ['app-paths-manifest.json', 'pages-manifest.json']) {
    try {
      for (const file of Object.values(JSON.parse(readFileSync(join(server, manifest), 'utf8')) as Record<string, unknown>)) {
        if (typeof file === 'string' && file.endsWith('.js')) files.add(resolve(server, file));
      }
    } catch {
      // An app without that router.
    }
  }
  const starter = join(server, 'chunks', STARTER_FILE);
  const apps = existsSync(starter) ? startedApps(readFileSync(starter, 'utf8')) ?? [] : [];
  let wrapped = 0;
  for (const file of files) {
    const inside = relative(server, file);
    if (inside.startsWith('..') || isAbsolute(inside) || !existsSync(`${file}.nft.json`)) continue;
    try {
      const source = readFileSync(file, 'utf8');
      const at = source.indexOf(`\n;${MARK}`);
      const way = relative(dirname(file), starter).split(sep).join('/');
      const snippet = nextEntrySource(apps.length > 0 ? way.startsWith('.') ? way : `./${way}` : null, late);
      const text = `${at === -1 ? source : source.slice(0, at)}\n${snippet}`;
      if (text !== source) writeFileSync(file, text);
      wrapped++;
    } catch (error) {
      console.warn(`[patchstack] dormant probes: could not add the request seam to ${inside} (${(error as Error)?.message ?? error}); in a hosted function a blocking rule only reports there.`);
    }
  }
  return wrapped;
}
