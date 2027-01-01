// The probe registry as instrumented code first sees it.
//
// Every instrumented module registers itself with `__patchstack_probes.r(key, count, prefix, flags[, names,
// fingerprints])`, which defines the module's probe globals (`$ps<key><k>`, each 0) before any of its
// functions can run. The registry must exist before the first instrumented module runs, which is before any
// application code can install the full runtime — so a build puts this stub at the top of every output
// chunk. The stub can only define flags and record registrations; `runtime.js` upgrades the same object in
// place, keeping what it recorded, when an application turns probe rules on.
//
// The stub keeps out of the way of anything it does not recognise as itself. It only adopts an own
// property of the global object holding its own version — a DOM element whose id is the registry name is a
// property of the window's prototype chain, not an own property — and a global scope that refuses new
// properties (frozen, or locked down) leaves it undefined, so every probe stays dormant.
//
// The source below is the stub exactly as it is emitted into bundles, and `ensureRegistry` evaluates the
// same logic without code generation, for runtimes that forbid it.

import { PROBE_CONTRACT_VERSION } from './probe-version.js';

export const REGISTRY = '__patchstack_probes';
export const REGISTRY_VERSION = 2;
export const FLAG_PREFIX = '$ps';

/**
 * Where an evaluated probe runtime offers itself (`{ installProbeRuntime, validateProbeRules }`) to the guards
 * in its global scope, per probe contract: a guard only uses a runtime that reads its own rule format.
 */
export const PROVIDED_RUNTIME = Symbol.for(`@patchstack/connect.probeRuntime:${PROBE_CONTRACT_VERSION}`);

// It runs at the top of a dependency's own file, or of a bundle chunk, so every name it looks up resolves
// in that scope first: a module that declares its own `Object` (TypeBox) or `globalThis` (global-agent),
// or a polyfill that declares them before assigning them (core-js), would hand it that value or throw. So
// it takes `Object` from an object literal and makes strings by concatenation, and reads `globalThis`, the
// one name it looks up, inside a `try`: where that is a declaration not yet initialised, or not an
// object, the stub does nothing and the file's probes stay dormant. The transform also leaves a file that
// declares `globalThis` without probes.
export const STUB_SOURCE =
  '(function(){var g;try{g=globalThis}catch(e){return}if(!g||typeof g!="object"||g.globalThis!==g)return;var O={}.constructor,o=O.prototype.hasOwnProperty,d=O.defineProperty,' +
  'p=o.call(g,"__patchstack_probes")?g.__patchstack_probes:null;if(p&&typeof p=="object"&&p.v===2)return;' +
  'p={v:2,m:[],k:{},l:[],' +
  'r:function(k,c,x,f,n,h){k=""+k;var s=x+" "+c;if(o.call(this.k,k)){if(this.k[k]!==s)this.m.push([k,c,x,-1]);return}this.k[k]=s;' +
  'try{for(var i=0;i<c;i++){var q="$ps"+k+i.toString(36);if(!o.call(g,q))d(g,q,{value:0,writable:true,configurable:true})}}catch(e){return}' +
  'this.m.push([k,c,x,f|0,n,h])},' +
  'u:function(u){this.l.push(""+u)}};' +
  'try{d(g,"__patchstack_probes",{value:p,writable:true,configurable:true})}catch(e){}})();';

/** The registry, or null when this global scope already holds something else under its name. */
export function currentRegistry() {
  const g = globalThis;
  if (!Object.hasOwn(g, REGISTRY)) return null;
  const p = g[REGISTRY];
  return p && typeof p === 'object' && p.v === REGISTRY_VERSION ? p : null;
}

/** The registry object, creating the stub when no instrumented module has run yet. Null if it cannot be. */
export function ensureRegistry() {
  const existing = currentRegistry();
  if (existing) return existing;
  const g = globalThis;
  const p = {
    v: REGISTRY_VERSION,
    m: [],
    k: {},
    l: [],
    r(k, c, x, f, n, h) {
      k = String(k);
      const s = x + ' ' + c;
      if (Object.hasOwn(this.k, k)) {
        // Another file under the same key: recorded so the runtime can keep both off.
        if (this.k[k] !== s) this.m.push([k, c, x, -1]);
        return;
      }
      this.k[k] = s;
      try {
        for (let i = 0; i < c; i++) {
          const q = FLAG_PREFIX + k + i.toString(36);
          if (!Object.hasOwn(g, q)) Object.defineProperty(g, q, { value: 0, writable: true, configurable: true });
        }
      } catch {
        return;
      }
      this.m.push([k, c, x, f | 0, n, h]);
    },
    u(u) {
      this.l.push(""+u);
    },
  };
  try {
    Object.defineProperty(g, REGISTRY, { value: p, writable: true, configurable: true });
  } catch {
    return null;
  }
  return currentRegistry();
}

/** Calls the registry if it is there, for code that runs whether or not the stub could install. */
const GUARD = `typeof ${REGISTRY}=="object"&&${REGISTRY}&&${REGISTRY}.v===${REGISTRY_VERSION}`;

/** The starter a build plugin writes beside its probe map, and the one `probes instrument` writes. */
export const STARTER_FILE = 'patchstack-probes-start.cjs';
export const DISK_STARTER = 'node_modules/.patchstack-probes/start.cjs';
/** The one Connect ships, with nothing recorded in it. */
const INSTALLED_STARTER = 'node_modules/@patchstack/connect/dist/probes-start.cjs';

/** Where Next.js output has the plugin's, for its own server files, which load before any chunk of the app. */
const NEXT_STARTER = `.next/server/chunks/${STARTER_FILE}`;

/**
 * What follows the stub in code Node runs, so probe rules apply where no guard does (`self-start.js`): the
 * first instrumented file to load listens on Node's own diagnostics channels for the first connection to a
 * server that takes requests, or its first request (a file loaded after the connection was made), and loads
 * the starter then. Until then it opens nothing and calls nothing, so a build, a script or a CLI runs as it
 * did; not under NODE_ENV=test at all, where each test file can have a global scope of its own.
 *
 * `rel` is the starter's path from this file's folder. It is written as a literal beside `__dirname` or
 * `import.meta.url`, the form a file tracer (nft) reads, so traced output has the file. `locate` null leaves it out: an
 * ES module on disk may be read by a tool that makes it CommonJS (Jest's transforms), which refuses
 * `import.meta`. The starter is also looked for once from the working directory and the main script up; one
 * that knows nothing of this application gives way to the next. Where there is none yet, the next
 * connection looks again if more code has loaded since.
 * `map`, the probe map's path from there, is named for the tracer alone: without it no probe has a name.
 */
export function startSource(locate, rel, map = null) {
  if (locate === null) return startWith('');
  const at = (file) => (locate === 'esm' ? `import.meta.url+${JSON.stringify(`/../${file}`)}` : `__dirname+${JSON.stringify(`/${file}`)}`);
  return startWith(map === null ? at(rel) : `${at(map)},${at(rel)}`);
}

/**
 * `startSource`, given the expression for the starter's path or `file:` URL. Only the first file runs the
 * function that listens; it stands without parentheses of its own, so the others do not compile it.
 */
export function startWith(at) {
  return `${GUARD}&&(${REGISTRY}.z||function(p){try{p.z=[];var P=globalThis.process,B=P.getBuiltinModule,c=B("node:diagnostics_channel"),w=0,` +
    'n=["net.server.socket","http.server.request.start"];if(P.env.NODE_ENV=="test"){p.z={push:n.at};return}' +
    'n.forEach(function(h){c.subscribe(h,f)});' +
    'function f(m){try{if(!p.z.length)return;var s=m.server||m.socket.server,q=p.z,h=B("node:path"),i,d;if(!s||!(s.listenerCount("request")||s.listenerCount("upgrade")))return;p.z=[];' +
    `if(!w++)["${DISK_STARTER}","${NEXT_STARTER}","${INSTALLED_STARTER}"].forEach(function(k){for(i=0,d="./";i<8;i++,d+="../")q.push(h.resolve(P.cwd(),d,k),h.resolve(P.argv[1]||"/",d,k),h.resolve(P.env.pm_exec_path||"/",d,k))});` +
    // The files of one node_modules all point at one starter: each path is tried once.
    'i={};q.forEach(function(d){if(p.z.push==n.at)return;try{if(d.call)d=d();d=h.resolve(/^file:/.test(d)?B("node:url").fileURLToPath(d):d);if(i[d])return;i[d]=1;' +
    'if(/start\.cjs$/.test(d)&&B("node:fs").existsSync(d)&&B("node:module").createRequire(d)(d).start()){' +
    'p.z={push:n.at};n.forEach(function(h){c.unsubscribe(h,f)})}}catch(e){}})}catch(e){}}' +
    `}catch(e){}}(${REGISTRY}),${REGISTRY}.z&&${REGISTRY}.z.push(function(){${at === '' ? '' : `return ${at}`}}));`;
}

/**
 * Chunk banner: the stub, then — for a chunk Node loads from disk — where the chunk is, so the runtime can
 * find the probe map written next to the build. `locate` is `'esm'` (`import.meta.url`), `'cjs'`
 * (`__filename`) or null.
 */
export function bannerSource(locate = null) {
  const where = locate === 'esm' ? 'import.meta.url' : locate === 'cjs' ? '__filename' : null;
  return where ? `${STUB_SOURCE}${GUARD}&&${REGISTRY}.u(${where});` : STUB_SOURCE;
}
