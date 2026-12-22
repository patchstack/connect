# Dormant probes (experimental)

Dormant probes let a probe rule check the arguments of one function inside a dependency, and block or
report the call, without an upgrade, a restart or a redeploy. The rule can target the function an advisory
names, so a fix that lives inside a library can be applied in front of that library while the upgrade waits.

The feature is **experimental**. The library changes nothing in an application until it adds one of the
integrations below, and nothing is checked until a probe rule arrives. The installer (`protect`, `setup`)
adds an integration by default (`--no-probes` leaves it out).

## How it works

At build time (a bundler plugin) or load time (a Node module hook), Connect inserts one statement at the
start of every function in `node_modules` that can do something by itself:

```js
function parse(str, opts) {var __psr,__psf=typeof $ps_1x8k2q0a30=="function"&&$ps_1x8k2q0a30;if(__psf&&(__psr=__psf.p(new.target?"-11":"R11",this,str,opts))){if(__psr.r)return __psr.v;__psr=__psr.a;str=__psr[0];opts=__psr[1]}
  // the original body, unchanged
}
```

`$ps_1x8k2q0a30` is a global that holds `0`. While it is `0` the branch is never taken, and the JIT compiles
it down to a load and a test that predicts perfectly: the probe is dormant. Every probe has its own global,
so a probe that is on costs nothing in any other function. The `typeof` keeps a function that is
stringified and evaluated somewhere the flag does not exist (another realm, a browser page) running as if it
had no probe. Dropping it was measured and saves nothing once V8 optimises the function.

What the probe takes back is data, for a patch rule: nothing (the usual case), new values for the
parameters, or a value to return without running the body. The quoted descriptor says what this site can
take: `R` where the function may return early (not a generator, not a constructor, and not a `function`
called with `new`), then a character per parameter, `1` for one that can be given a new value, `0` for one
that cannot (destructured, or one with a default where `arguments` is passed), `+` for a rest parameter
(given back as one array), and `*` where the body reads `arguments`. New values are read back by index, not
by destructuring, so the site uses no iterator and stays small in bytecode.

The site has no fallback for a runtime from before patch sites, which has no `p`. The installed package
provides both the code that instruments and the runtime, so they normally match. Where they do not, the key
in the global's name (`_` then ten base-36 characters) is one that an older runtime refuses, so it leaves the
file dormant rather than give the probe a hook it cannot call: the function runs as written, unprotected,
and nothing breaks. Rebuilding with the installed version fixes it. The other way round, a newer runtime
accepts the keys of earlier builds and runs block and report rules on them; patch rules aimed at them are
reported as unsupported, and the coverage header counts them (`legacy=N`), so the service can ask for a
rebuild.

A function passes its parameters. A function that reads `arguments` itself (or calls `eval`), or whose
parameters are destructured, passes `arguments` instead (`$ps….q(site, this, arguments)`). Naming `arguments` in a
sloppy-mode function with plain parameters would make V8 keep them in a heap context, which costs something
even while dormant, so this is only done where the function already pays for it.

Functions of at most 120 characters with plain parameters whose body is empty or a single `return` of an
expression without calls, assignments, computed-key reads, `in`, `instanceof`, `++`/`--` or `arguments`
are left without a probe: a getter, an identity function, `a + b`. They cannot reach anything by
themselves, their callers keep their probes, and leaving them as they are keeps them small enough for V8 to
inline. The build lists them (`skipped` in the probe map) so a rule can target the caller instead.
`trivialFunctions: true` keeps a probe in them as well.

### Naming probes

A probe global is `$ps` + an 8-character file key + the probe's index in the file. The key is a hash of the
transform version, the file's probe ID prefix (package, version, file) and its source, so the same file
always gets the same globals: in any build order, in any process or worker, from webpack's cache, in each
environment of a Vite build, and when a framework bundles a build that already carries probes. Two copies of
the same file share their probes. Two different files that hash to the same key are detected when the second
registers; the runtime reports it through `onError` and keeps those probes off.

Each instrumented file registers itself with one call that the registry stub defines:

```js
__patchstack_probes.r("1x8k2q0a", 3, "qs@6.10.2:lib/parse.js:", 0);
```

The probe names and fingerprints go in the build's probe map, `patchstack-probes.json`, written beside the
server output (version 2: `modules`, by file key, each with `prefix`, `returnProbes`, `names`,
`fingerprints` and `skipped`). The runtime finds it by looking beside the bundle and in up to six folders
above it, or takes it from `probes: { manifest }`. Edge builds, the webpack loader used without its plugin
and the load-time hooks keep the names in the code instead, since there is no file to read beside them.
Browser builds get no probe map.

Probe IDs look like

```
qs@6.10.2:lib/parse.js:parseObject
handlebars@4.7.6:dist/cjs/handlebars/runtime.js:template.strict
```

Anonymous functions are named by position (`anon@12:4`). Each probe also has an 8-character fingerprint of
its source as normalised tokens, which stays the same when a bundler renames locals or reformats code, so a
rule can target a function in any build that contains it.

Nothing here generates code from strings: no `eval`, no `new Function`. The runtime is part of
`@patchstack/connect/protect` and runs on Workers and other edge runtimes.

### What the transform handles

Function declarations and expressions, arrows (a concise arrow becomes a block body), class methods,
constructors (a derived constructor passes no `this`, since it may not be read before `super()`), getters and
setters, static members, generators, async functions and async generators, object methods, default, rest and
destructured parameters (a check sees the values passed), `new.target`, `super`, and sloppy-mode `arguments`
(read, never written). Inserted code never adds a line, so line numbers in stack traces stay the same;
bundler plugins emit source maps for the columns, naming each file relative to the output as the bundler
does for application files. A file that does not parse, that belongs to no package, or that already
carries probes is left unchanged. Hashbangs and `'use strict'` stay first in every bundle.

What does change: `Function.prototype.toString()` shows the probe (evaluated elsewhere, the probe does
nothing), and stack trace columns shift on the first line of a function body unless source maps are
applied.

## Turning it on

### Probe rules at runtime

```js
import { createProtection } from '@patchstack/connect/protect';

const protection = await createProtection({ token, probes: true });
```

With `probes: true`, probe rules delivered in the rule bundle's `experimental_probes` field are applied with
the rest of the rules. Left unset, they are applied once instrumented code has loaded when the protection
is created: instrumenting dependencies (a build plugin, the load-time hooks, `probes instrument`) is the
opt-in, so a guard needs no change to apply probe rules. Where nothing is instrumented, and with
`probes: false`, the field is not read at all: not validated and not reported. One protection per process
applies probe rules: a protection created while another one applies them, with `probes` unset, leaves
them to it, so no rule runs twice.

A blocking rule throws only while a request is being handled, and only where the error reaches code that
answers it; everywhere else the call is reported with `outsideRequest: true` and continues. A request is
being handled inside the protection's seams (`express()`, `node()`, `fetch(handler)` and
`probeRequest(request, fn)`) and, on Node, inside every request and upgrade a Node HTTP server receives:
with probes on, `createProtection` installs the Node server seam (below), so routing, header, query and
body parsing that run before any guard are part of the request too. A block must never stop the process:

- While the handler runs synchronously, a throw always reaches it. `express()` and `node()` answer a
  block that comes back out of the next handler, thrown or as a rejected promise, with 403 themselves;
  `fetch(handler)` answers it like any other block. `express()` and `node()` answer 403 the moment a
  probe blocks, without the headers set before it, and discard what the app writes afterwards, so an app
  or framework that catches the error (Express 5 passes it to its error handler) cannot answer it with a
  page of its own.
- After that, in Node, a throw is allowed only in the request's own continuation: the resource the
  request began in, or a promise continuation where the caller awaits the handler: `fetch(handler)`,
  `express()` under Express 5 (whose router passes a rejected handler to its error handling), the
  Node and Next.js server seams, and `express()` and `node()` under Express 4 inside the Node server
  seam: there the guard's middleware keeps the request the seam opened for the same response, so a
  block in an `async` handler's continuation, or in a body parser registered after the guard, is
  answered 403 wherever the guard stands in the middleware order. Since Express 4 ignores a handler's
  promise, such a block becomes an unhandled rejection that only the runtime's own listener answers; it
  is thrown only while that listener is the process's only `unhandledRejection` listener and
  `--unhandled-rejections` is not `strict`, and reported otherwise, since an application's own listener
  may end the process (under `--unhandled-rejections=strict`, while its own `uncaughtException`
  listener is the only one). A plain Node handler with no guard, which Node does not await either, keeps
  the seam's request and throws there. Without the seam (`serverSeam: false`), `node()` and Express 4's `express()`
  report there. A throw there rejects that promise, never stops the process. A timer or
  stream callback the request started, an event listener, code still running after the response went
  out, and a promise nobody awaits get a report instead.
- A block that still ends up as an unhandled rejection (an Express 4 async route, whose promise Express
  never looks at) is answered with 403 on its request. Other unhandled rejections in the same moment are
  left to the application's own `unhandledRejection` listeners or, without any, handled the way Node's
  `--unhandled-rejections` mode says. `--unhandled-rejections=strict` raises before any listener runs, so
  under it such a block stops the process: do not combine it with blocking probe rules. Nor with an
  `unhandledRejection` listener of the app's own that exits the process: Node calls it as well.
- A block whose error nothing catches is contained: from each block until that turn of the event loop
  is over, an `uncaughtException` listener catches a `ProbeBlockedError`, answers its request with 403
  where one is known, counts it (`probeStatus().stats.contained`) and reports it through `onError`, once
  per rule. Any other uncaught error in that moment goes to the application's own listeners or, without
  any, ends the process with that error, raised again on the next tick rather than where it was thrown
  (so `--abort-on-uncaught-exception` reports that stack). The call the block stopped does not go on: an
  event listener stops there, for that event. The containing listener runs first, but Node calls every
  `uncaughtException` listener: an application listener that exits the process on any error still does
  so on a contained block, as with `unhandledRejection` above.
- Where `async_hooks.executionAsyncResource` gives the same object everywhere (Bun, Deno) or does not
  exist, the request's continuation cannot be told apart: a throw is allowed only while the handler runs
  synchronously, and later calls are reported. On Cloudflare Workers and Vercel Edge, where an uncaught
  error ends only the request, a throw is allowed while the request is open.

In monitor mode rules only report. While no rule can block (none is active, all are in monitor mode, or
`forceMonitor` is set), requests run without a request context or any listener, so they cost nothing; the
events those rules report then carry no request method or path, and the runtime turns its request
context off (`AsyncLocalStorage.disable()`), so an `await` costs what it costs without the guard. On Node 22,
while a rule that can block is active, the context makes every `await` inside a request dearer (about three
times, in a loop of nothing but awaits, see Cost); on Node 24 and later it costs nothing measurable. The
egress guard keeps its own context only on Node 24 and later, for the same reason.

The first time a probe rule is active on instrumented code that has loaded, the guard says so once per
process in the app's log: `[patchstack] probe rules active (N instrumented modules)`, counting the
modules loaded by then. Nothing is logged otherwise.

`probes: { onProbe(event) {} }` receives every probe event; `protection.probeStatus()` lists the active rules,
the request-context support, and any key conflicts. Probe hits also travel the detection path request
rules use, at most once a minute per rule and probe.

An authenticated rules fetch carries these probe headers unless probes are off (`probes: false` or
`PATCHSTACK_PROBES=0`):

- `X-Patchstack-Probes: experimental-9`, the probe rule format the guard reads: a capability, the same on
  every fetch. It is sent with no instrumented code loaded too. A client rejects an action it does not
  know, so rule delivery sends `action: "configuration"` only to `experimental-2` and later, and
  `action: "patch"` only to `experimental-3` and later, and the comparing, counting, kind and state checks
  and the `experimental_site` field (below) only to `experimental-4` and later, `fromRequest` only to
  `experimental-5` and later, and the `class` field and `where` on `fromRequest` (so the shell and path class rules) only to
  `experimental-6` and later, the `inconclusive` and `outsideRequest` fields only to `experimental-7`
  and later, the `inherited` check and the `$env.<NAME>` and `$now` variables only to
  `experimental-8` and later, and `noProxy`, `bytes`, `inherited` with `{functions: true}`, the
  `npm_config_*` proxy variables, ISO-8601 dates against `$now`, `**` in a path, `maxNodes`, `maxBytes`,
  `callDepth`, `countMatches`, `read` on a leaf, `$request.method`, `$request.query.<name>` and the
  `random_words` and `random_bytes` generators only to `experimental-9` and later.
  An `experimental-8` client also rejects a rule whose pattern is outside the
  linear-time subset (below), so every pattern delivered to it should be in that subset. The claim is
  part of the rule variant a cached bundle is stored with, so the bundle is revalidated (`If-None-Match`)
  only by a fetch with the same claim: a cache written without probes, or for an older format, never earns
  a 304 that keeps probe rules from the guard. The coverage and rule-state headers below are not part of
  the variant: they change with every load and activation, and do not change which rules are served.
- `X-Patchstack-Probe-Coverage`, which instrumented code the process has loaded:
  `modules=N;packages=K;digest=…;site=…;list=express@4.21.2,qs@6.13.0,…` (the list cut at 2 KB, the digest
  over all of it), or `modules=0;reason=no-instrumented-code` (`reason=setup` from `setup`, which runs
  no app code). `legacy=N` counts modules instrumented by an earlier version, and `blockonly=N` modules
  the build left out of its patch set (see Patch rules): the probes of either take no patch rules until
  a rebuild. `site=` names the sources that gave the site its hostnames and values (`site=bundle+vercel+local`,
  `values:bundle`, `values:local`), or `site=none`: with none, a check on `$site.hosts` is inconclusive.
  A guard created with `reportDetections: false` sends the counts and the digest without the list.
- An update the guard refuses for its request rules still applies its probe rules (validated one by one),
  its site values and its `experimental_probes_off` switch. They hold while the same refused update is
  revalidated and while the service cannot be reached; an update that says nothing of probe rules leaves
  the running ones as they are. What a refused update said is held in memory: a guard that restarts
  fetches it again.
- The token-authenticated rules service is not sent the probe headers. A guard that reads probe rules
  notes that on the variant it stores, so a cache written without them is fetched in full, not
  revalidated.
- `X-Patchstack-Probe-Rules`, once the guard runs probe rules (not on its first fetch), where each
  delivered probe rule stands, read at the fetch so modules loaded since count: `active=…;uninstrumented=…;unaffected=…;missing=…;pending=…;rebuild=…;unsupported=…;rejected=…`.
  `uninstrumented`: no instrumented code of the rule's package has loaded (it was not instrumented, so a
  rebuild with probes is needed, or it has not loaded yet). `unaffected`: the package is loaded at a version
  outside the rule's range. `missing`: the file the rule names is loaded and has no such function.
  `pending`: a rule without a file whose function may be in a file not loaded yet. `rebuild`: the rule
  needs probes the build did not write (patch sites, or return probes), which a rebuild adds.
  `rejected`: the rule is not valid for this version (the reason goes to `onError`).
  `restart=…` follows `active` where an active patch or configuration rule first arrived after its
  package loaded (objects built before keep their state until a restart). `nonlinear=…` comes before `rejected`, only when there are any, naming the rejected rules whose pattern is outside the
  linear-time subset below: the rule needs rewriting, not a newer client.

The coverage and the rule states change from fetch to fetch and do not choose which rules are served; the
capability does.

A guard built before any instrumented code loaded (a dependency required lazily, a worker that loads
its dependencies on first use) holds the probe rules it is sent and links them at the next refresh after
instrumented code appears (a guard that never refreshes never does). Held rules run nothing and report no
rejections. Probe rules are validated one by one, apart from the request rules: an update
whose request rules the guard refuses still applies the valid probe rules it carries, and an invalid probe
rule never holds back request rules. `setup` writes the site's probe rules into the guard's rules file
(`experimental_probes`), so a guard that has fetched nothing yet applies its configuration rules as it
loads; `setup --no-probes` and `PATCHSTACK_PROBES=0` leave them out.

`activateProbeRules` reports a rule whose package has not loaded as `uninstrumented`; before
`experimental-3` it was `pending`, which now means only a rule without a file whose function may still load.

Several protections in one process each keep their own probe rules; the runtime applies all of them, and
stopping one removes only its rules.

The same API is available directly, for tests and for applications that manage rules themselves:
`activateProbeRules(rules, { owner })`, `deactivateProbeRules({ owner })`, `probeStatus()`,
`configureProbes({ report, onError, forceMonitor, blockOutsideRequests, manifest, site, trustProxy })`,
`runInProbeRequest(request, fn)` and `findProbes(idOrFingerprint)`, all exported from
`@patchstack/connect/protect`. The probe runtime behind them is loaded only when it is used, so a guard
without instrumented code or probe rules does not carry it; on Node it loads as one of them is called.
Where it cannot be loaded without waiting (the edge build, before its import has landed), the calls that
change probes apply once it has loaded, `installProbeRuntime()` and `probeStatus()` answer null, and
`findProbes()` an empty list. `runInProbeRequest` takes it that the caller handles what `fn` returns, so
a block may reject `fn`'s promise in its own promise chain; pass `awaited: false` in `request` where the
caller does not. `onBlock(error)` in `request` is called before a block is thrown inside the request, for a
server that catches errors itself and would otherwise answer something else.

### The Node server seam

`installNodeServerSeam()` runs every `request` and `upgrade` event of Node's HTTP and HTTPS servers as a
probe request whose handler awaits what it starts, and the request stream's `data` and `end` events
inside that same request (`readable` too). A stream the request is piped into (busboy, under multer and
express-fileupload) is bound to the request too: its events, including the `finish` and `close` it emits
in a tick of its own after the body ends, run inside the request, so a `scope: "request"` rule on code that
runs in those listeners (express-fileupload's `processNested`) blocks with 403 rather than reporting
`outsideRequest`. A parser that reads the request with its own `data` and `end` listeners (formidable) is
covered for what it does in them; what it does later, in a file write's callback, is outside the request
and needs `scope: "caller"`. Requests with `Expect: 100-continue` (`checkContinue`,
`checkExpectation`) and `CONNECT` requests are not covered. It is installed:

- by `createProtection` on Node whenever probe rules apply (`probes: { serverSeam: false }` leaves it
  out);
- by `@patchstack/connect/probes/register`, `@patchstack/connect/probes/next`, and
  `@patchstack/connect/register` with `PATCHSTACK_PROBES=1`;
- from application code, with no NODE_OPTIONS: `installNodeServerSeam()` from
  `@patchstack/connect/probes/next-server` (or `@patchstack/connect/probes`).

Nothing in it is specific to a framework. A block anywhere in a request is answered 403 at once (an
upgrade gets a raw 403 on its socket, or is closed where something was already written to it), and what
the server writes to that request afterwards is discarded. Where the server catches nothing — Fastify's
router and content-type lookup, a ws or engine.io `upgrade` listener, a body parser's `end` listener —
the seam catches the block, so the process keeps running. It wraps the servers' prototype `emit`, which
servers created before it also use, so it can be installed after the server has started. Not covered:
HTTP/2 servers (`http2.createServer`), and data that arrives on a socket after its upgrade (socket.io
packets), which belongs to no request: rules there need `scope: "caller"` (below).

### Fetch-style frameworks, edge and serverless

The guard templates for Astro, SvelteKit and React Router screen the request with `fetchGuard()` and then
run the route as a probe request, `protection.probeRequest(request, () => next())`; TanStack Start's
generated guard does the same, and `fetch(handler)` (Hono, Workers, the fetch guard) always did. A block
inside the route becomes a 403 response, even where the framework catches the error and renders its own
page (Hono answers 500, SvelteKit its error page): the block is noted when it happens and replaces what
the route returns. This works on every runtime, Workers and serverless functions included, wherever
`AsyncLocalStorage` exists.

`patchstackProbesNitro()` and `patchstackProbesNuxt()` add a Nitro runtime plugin
(`@patchstack/connect/probes/nitro-runtime`) that wraps the h3 app's `handler`, which every preset calls
for each request, so a block in Nitro or Nuxt server code answers 403 on the Node server, serverless and
edge presets alike (`requestSeam: false` leaves it out). The Fastify plugin runs each request from its
`onRequest` hook on as a probe request on the raw response, for Fastify started through `inject` or a
serverless adapter rather than a Node server.

### A server that is an installed package

Some servers are a dependency started from its bin (a CMS such as Directus or d9, a tile or proxy
server, a tool server): the application has no entry file for `protect` to wire. Start the bin's script
with the preload instead, in the start script, with `PATCHSTACK_SITE_UUID`, `PATCHSTACK_API_KEY` and
`PATCHSTACK_PROBES=1` in the environment:

```bash
npx @patchstack/connect probes start-line terriajs-server -- --port 3001
# prints: node --import @patchstack/connect/register ./node_modules/terriajs-server/<its bin script> --port 3001
```

`probes start-line` resolves the bin in `node_modules/.bin` to the script it links to and prints the line;
a bin that is not a Node script cannot take the preload, and it says so. This is a start line, not a
wrapper that starts the server for you: no process sits between the platform and the server, so signals,
the exit code and stdin reach it as before and a process manager watches the real server; and the preload
is on the command line, not in `NODE_OPTIONS`, so the processes the server starts (workers, image tools,
child servers) start without it. `protect` does not rewrite such a start script itself: it cannot tell a
script that starts a dependency's server from one that runs a dependency's tool.

### Next.js servers (`next start`, standalone `server.js`)

`next start` and a standalone build's `server.js` run Next.js's own server from `node_modules`, which a
build plugin never sees. Two things make probes work there: Next.js's server files must carry probes,
and each request must run as a probe request whose block is answered 403. Without NODE_OPTIONS or a
preload, which many hosts do not let an app set:

- `npx @patchstack/connect probes instrument --include "*,profile:nextjs"` before `next build` writes
  probes into Next.js's server and request runtimes (`profile:nextjs`, see below) and into the app's
  production dependencies. `output: 'standalone'` copies the instrumented files into
  `.next/standalone/node_modules` as they are. The Next.js config wrapper puts the originals back in
  browser bundles.
- `instrumentation.ts` installs the request seam from `register()`:

  ```ts
  export async function register() {
    if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
      (await import("@patchstack/connect/probes/next-server")).installNodeServerSeam();
      void (await import("./patchstack.next")).getPatchstackProtection();
    }
  }
  ```

  The second line creates the guard in the server's own process, where Next.js's instrumented files
  run, so probe rules apply to them; it is not awaited, so the server does not wait for its first rules
  fetch. `protect` writes all three for a Next.js app (see the installer row below).

The seam is the Node server seam above. Next.js catches what its handlers throw and would answer a block with its own 500
page, or close an upgrade socket; the seam answers 403 the moment a probe blocks instead, and discards
what Next.js writes to that response afterwards. It wraps the servers' prototype `emit`, which servers
created before it also use: Next.js has already opened its server when `register()` runs. It covers
every request the Node server handles: pages and server components, App Router routes, Pages API
routes, server actions and requests that end inside Next.js itself.

Where a preload can be set, it does both at once, instrumenting as files load instead of on disk:

```sh
NODE_OPTIONS="--import @patchstack/connect/probes/next" next start
node --import @patchstack/connect/probes/next .next/standalone/server.js
```

It installs the load-time hooks with `include: ['*', 'profile:nextjs']` (the default set plus Next.js's
Node server and request runtimes) and the seam. `installNextServerSeam` is the seam's earlier name and
still works.

### Instrumentation

| Environment | How |
|---|---|
| Node, no build step | `node --import @patchstack/connect/probes/register app.js`, or `PATCHSTACK_PROBES=1` with `@patchstack/connect/register`. What they instrument comes from `PATCHSTACK_PROBES_INCLUDE` and `PATCHSTACK_PROBES_EXCLUDE` (comma-separated entries, as for `include` below), or the `probes` object of `.patchstackrc.json` in the working directory (`{ "probes": { "include": ["profile:nextjs"], "exclude": [], "returnProbes": false } }`); the environment wins. `PATCHSTACK_PROBES_RETURN=1` compiles return-value probes in. For Next.js, see the Next.js preload above. Node 24 and later: `module.registerHooks`. Node 22: CommonJS files (and ES modules loaded with `require()`) as Node's own loader compiles them, ES modules through an off-thread `module.register` loader. Plans (where the probes go, never code) are cached in `node_modules/.cache/patchstack-probes/` (`plans-v<N>.json`, N the transform version, and `plans-v<N>-esm.json` for the loader thread, written shortly after its last new plan); a cached plan is used only if it fits the file, and TypeScript is loaded only for files the cache does not have. |
| Vite, SvelteKit, Astro, Remix, TanStack Start | `patchstackProbes()` from `@patchstack/connect/probes` in `plugins`. Server and edge environments only (`client: true` to include the browser). It never changes what the build bundles by default: a dependency Vite leaves external gets its probes where it is installed, from `probes instrument` (which `protect` adds to the build or postinstall script) or the load-time hooks. With `bundleDependencies: true`, `vite build` lists the packages in `include` (by default those with published advisories, `ADVISORY_PACKAGES`) in `ssr.noExternal`, so they are bundled and get probes, unless the config sets `ssr.noExternal` itself; packages in `ssr.external` stay external. Not every dependency survives being bundled. If a build that bundled dependencies fails, the plugin says how to turn that off. Works under plain Rollup. |
| Nuxt, Nitro | `modules: [patchstackProbesNuxt()]` in the Nuxt config, or `modules: [patchstackProbesNitro()]` in the Nitro config. Adds the plugin to Nitro's own Rollup build, and the runtime plugin that runs each request as a probe request (above); presets that run outside Node get the edge target. Node presets copy their dependencies beside the output unbundled; once the build is written, the module instruments that copy on disk (`.output/server/node_modules`), as `probes instrument` would. `bundleDependencies: true` bundles them instead (`noExternals`), where the config says nothing about externals. |
| esbuild | `patchstackProbesEsbuild()` in `plugins`. Node and neutral platforms; `client: true` for `platform: 'browser'`, or `target: 'edge'` for a Worker built as a browser bundle. Put it before plugins that load files themselves: it instruments files in the `file` namespace only. |
| Bun | `Bun.build({ plugins: [patchstackProbesEsbuild()] })`: the same plugin. The banner goes through Bun's `banner` option and the probe map beside `outdir`. |
| Deno, Supabase Edge Functions | Pre-bundle with esbuild and the plugin (`target: 'edge'`, `conditions: ['deno']`, `platform: 'neutral'`); files in Deno's npm cache (`<DENO_DIR>/npm/<registry>/<name>/<version>/`) count as dependencies, as do files in a `node_modules` folder (`nodeModulesDir`). Hand `Deno.serve` the handler wrapped in `protection.fetch(handler)`, so each request runs as a probe request and a block answers 403, and deploy the bundle as the function's entry point. |
| webpack | `new PatchstackProbesWebpackPlugin()` in `plugins`. Server targets only unless `client: true`. Instrumented modules are cached by webpack like any other. On webpack 4, each module carries its own stub and names. |
| Next.js | `export default withPatchstackProbes(nextConfig)`, where `nextConfig` is an object, a function of the phase (sync or async) or a promise. Server and edge builds, with webpack or Turbopack (`turbopack.rules`, on by default from Next.js 16, beside rules the config already has; `turbopack: false` to leave it out). With `bundleDependencies: true`, sets `bundlePagesRouterDependencies: true` unless the config sets it; otherwise external dependencies get probes from `probes instrument`. Lists the probe map in `outputFileTracingIncludes` so standalone output carries it. Packages in `serverExternalPackages` stay external. |
| No build plugin and no hooks (Node before 18.19, Bun or Deno running `node_modules`, Lambda zips, Docker images, unbundled serverless functions, nft-traced output) | `npx @patchstack/connect probes instrument [dir]` after install, and after any build step, rewrites the scripts of the production dependencies in `dir/node_modules` (or in `dir`, when it is a `node_modules` folder): the packages `dependencies`, `optionalDependencies` and `peerDependencies` of the package.json beside it reach, not build tools. `--all` instruments every package, `--include` the listed entries (`--include profile:nextjs` for a Next.js server). Each file carries its own stub and names, so nothing needs to load first. Running it again skips instrumented files. A file is replaced, never written through, so a hard link into pnpm's store is not changed, and it keeps its mode and owner. Every original is kept as bytes in `node_modules/.patchstack-probes/` and journalled before its file changes, so `probes restore [dir]` puts back every file byte for byte, even after an interrupted run; a lock file keeps two runs apart. Files that are not valid UTF-8 are left alone. A bundler that later reads these files for the browser would carry the probes: the Vite, esbuild, webpack and Next.js plugins put the originals back in browser builds; with any other bundler, build first. `--exclude`, `--return-probes`, `--dry-run`. |
| Any of the above, from the installer | `npx @patchstack/connect protect` (and `setup`) adds dormant probes by default, choosing what needs no NODE_OPTIONS and never the load-time hooks (on the benchmarks they cost 0.5-1 s at start-up and 45-120 MB): the plugin or module for a Vite or Nuxt config it can read; for Next.js the config wrapper, `probes instrument` before `next build` in the build script, and the `instrumentation.ts` hook (created, or merged into an existing `register()` function); for React Router and SvelteKit also `probes instrument` before the build (React Router's runtime stays external to the server build; adapter-node's bundler copies the instrumented `@sveltejs/kit/node` into `build/handler.js`); for Astro, Express, Fastify, NestJS and other servers without a bundler (Hono, Koa), `probes instrument` in the build script, or in `postinstall` where there is none. The step goes before the build only where a Connect build plugin is in the config (it puts the originals back in browser bundles); anywhere else it goes after the build, so no other bundler reads an instrumented file, and a server bundled without the plugin gets probes in the packages it keeps external. What `probes instrument` covers: on a Node server whose dependencies stay in `node_modules` (Express, Fastify, NestJS, Koa, Hono with `@hono/node-server` and other servers without a bundler; SvelteKit with `@sveltejs/adapter-node`, Astro with `@astrojs/node`, React Router with its Node server), `*` (every production dependency, framework internals left out), `profile:advisories` and the framework's profile, so a dependency carries probes before an advisory for it is published; for Next.js, `profile:advisories`, `profile:nextjs`, `profile:next-externals` (the production dependencies Next.js keeps out of its server build, such as mongoose, mongodb, pg and firebase-admin, and what they load) and the packages the config lists in `serverExternalPackages`; anywhere the server may run on an edge runtime (a `wrangler` config or dependency, a Cloudflare, Vercel or Netlify adapter, Hono without its Node server), only `profile:advisories` and the framework's profile. `profile:realtime` is added where the app depends on `ws`, `socket.io`, `engine.io`, `@fastify/websocket` or `express-ws`. The step it writes carries `--best-effort`: where it cannot instrument (no `node_modules`, a read-only folder, Yarn Plug'n'Play, another run holding the lock) it warns and exits 0, so it never fails a build or an install, and an `--include` entry this version does not know (a profile a newer installer wrote) is left out with a warning while the rest is instrumented; in a workspace package it also instruments the workspace root's `node_modules`, where the package manager hoists dependencies. `--no-probes` leaves probes out; `--probes` is accepted and changes nothing. Running it again changes nothing; `protect --remove-probes` takes out what it added (the step wherever it now stands in the script, the Vite plugin, the Nuxt module, the Next.js wrapper and hook), in the app and in each workspace package, including what earlier versions wrote. Where a file has a shape it cannot edit, it prints the line to add. |

TypeScript and JSX sources in dependencies (`.ts`, `.tsx`, `.mts`, `.cts`, `.jsx`; never `.d.ts`) are
instrumented by the build plugins, each parsed as its extension says. The load-time and on-disk paths
instrument JavaScript only.

Options common to every integration: `include` (what to instrument, below, or `'*'`), `exclude`,
`returnProbes` (`true` or a list of packages; crypto-js, node-forge and nodemailer, `RETURN_PROBE_PACKAGES`, get them
unless it is `false`, as their fixes can only be checked on what a helper returns), `trivialFunctions`, `names` (`'inline'` or `'manifest'`) and
`manifest` (file name, or `false`), and for the build plugins `cacheDir` (the plan cache they share with
the load-time hooks, `plans-v<N>-build.json`; `false` turns it off). Edge targets instrument by default only
packages with published advisories (`ADVISORY_PACKAGES`) and the profiles of the frameworks that deploy
to edge runtimes (`EDGE_FRAMEWORK_PROFILES`: Hono, Nitro and h3, Astro, SvelteKit, React Router, TanStack
Start's server core, and `@clerk/shared`, whose route matching runs in Next.js middleware), since each probe costs a global and bundle bytes where both are scarce;
`include: '*'` instruments everything. Measured on minified Worker bundles of the framework alone, the
framework profiles add 7.2 KB gzip to Hono 4 (478 probe references), 4.0 KB to h3 1 (182) and 19.5 KB to
React Router 7 (988); an application's own code and dependencies come on top of the base size. Everywhere, framework internals are
left out unless `include` names them or is `'*'`: `next`, `react`, `react-dom`, `react-server-dom-webpack`,
`react-server-dom-turbopack`, `scheduler`, `@swc/helpers` and `styled-jsx` (`FRAMEWORK_PACKAGES`). They are
most of a Next.js server build and rarely where an advisory's fix lands.

An `include` or `exclude` entry is one of:

- a package name (`qs`, `@scope/name`): every script in it;
- a file pattern, a package name followed by a path inside it, where `*` matches within one path segment
  and `**` across segments: `next/dist/server/**`, `next/dist/compiled/next-server/*.prod.js`;
- a profile, `profile:<name>`, for a curated list of patterns (`PROBE_PROFILES`);
- `*`, the path's default set: every package but framework internals for the build plugins and the
  hooks, the packages with advisories and the edge frameworks' profiles on edge targets, the production
  dependencies on disk. So
  `['*', 'profile:nextjs']` adds to the default rather than replace it.

Naming a framework package, by name, pattern or profile, takes it in. `exclude` wins over `include`. The
Vite plugin bundles the packages the entries name (a pattern bundles its package); by default it bundles
the packages with advisories, less those that load drivers, dialects or optional parts by name at run
time (mongoose, sequelize, `@mikro-orm/core`, `@payloadcms/drizzle`, protobufjs, jspdf, next-auth,
`@adonisjs/bodyparser`), which `probes instrument` covers where they are installed.

Profiles, each limited to the files where a framework's security fixes land and the parsers it hands
requests to:

| Profile | Entries |
|---|---|
| `advisories` | the packages with published advisories (`ADVISORY_PACKAGES`) |
| `nextjs` | `next/dist/server/**`, `next/dist/compiled/next-server/*.prod.js` |
| `next-externals` | on disk only: the app's production dependencies on Next.js's default `serverExternalPackages` list (read from the installed Next.js, and known to this version), with the packages they load; build, lint and test tools on that list are left out |
| `express` | `express/lib/**`, `express/index.js`, `router`, `qs`, `body-parser`, `path-to-regexp`, `send`, `serve-static`, `cookie`, `multer`, `append-field`, `busboy`, `dicer`, `proxy-addr` |
| `fastify` | `fastify/fastify.js`, `fastify/lib/**`, `find-my-way`, `fast-querystring`, `secure-json-parse`, `@fastify/static`, `@fastify/multipart`, `@fastify/busboy`, `@fastify/express`, `@fastify/reply-from`, `@fastify/formbody`, `@fastify/cookie`, `@fastify/jwt`, `fast-jwt`, `get-jwks` |
| `hono` | `hono/dist/**` |
| `nitro` | `h3`, `nitropack/dist/runtime/**`, `nitro/dist/runtime/**`, `nuxt/dist/app/**`, `nuxt/dist/core/runtime/**` |
| `astro` | `astro/dist/core/**`, `astro/dist/runtime/**`, `astro/dist/assets/**`, `astro/dist/actions/runtime/**`, `astro/dist/i18n/**`, `@astrojs/internal-helpers`, `@astrojs/node` |
| `sveltekit` | `@sveltejs/kit/src/runtime/**`, `@sveltejs/kit/src/exports/node/**` |
| `react-router` | `react-router/dist/**`, `@react-router/node`, `@react-router/express`, `@remix-run/server-runtime`, `@remix-run/node`, `@remix-run/express` |
| `realtime` | `ws`, `engine.io`, `engine.io-parser`, `socket.io`, `socket.io-parser`, `busboy`, `dicer`, `multer`, `append-field`, `@fastify/busboy` |

`profile:nextjs` is `next/dist/server/**` and `next/dist/compiled/next-server/*.prod.js`: the Node server
`next start` and standalone servers run, and the bundled request runtimes that carry the React server,
where Next.js's security fixes land; not its build tooling, compilers or client code. On Next.js 16.5,
`next start` loads about 190 of those files (about 5,700 probes, against about 155,000 for all of
`next`); on disk the profile covers 445 files (about 23,000 probes).

Return-value probes also let a rule check what a function returns. They rewrite every `return`, so they are
off by default and can be switched on per package.

**Existing installs.** Running `protect` (or `setup`) again on an app installed before probes were on by
default adds them: the build plugin, wrapper or module, the `probes instrument` step and, for Next.js,
the `instrumentation.ts` hook. The guard files it wrote before are left as they are, or upgraded through
their checksums as on any run; a guard file the app changed is never touched. A `probes instrument`
step this or an earlier version wrote from profiles alone (with or without `*`) is brought up to today's
include where it stands in the script (an Express app's `--include "profile:advisories,profile:express"`
becomes `"*,profile:advisories,profile:express"`, and narrows again when an edge deploy target appears);
one that names packages (changed by hand, or carrying the `serverExternalPackages` a Next.js config
listed) is kept as it is, and the installer says what it would choose now. Nothing changes in an app
until it is rebuilt with the new build step; a guard applies probe rules only once instrumented code has
loaded, so an app that is not rebuilt runs as before. `protect --no-probes` on an install leaves its
probe wiring in place; `protect --remove-probes` takes it out.

`PATCHSTACK_PROBES=off` switches everything off: the plugins and hooks leave code unchanged, `probes
instrument` instruments nothing, and the runtime refuses rules. An unknown value is warned about once and
read as the default.

A bundle with `experimental_probes_off: true` switches every probe rule off, whatever the bundle, the local
mode or the environment says: the service's way to stop them everywhere at once. The guard says so once
in the log. It holds for a refused update and for the configuration rules a guard starts as it loads.

A guard that falls back to its bundled rules (no cached bundle, the service unreachable) runs patch rules,
`caller` rules and `outsideRequest: "block"` rules from them in monitor mode: a rule withdrawn since the
build must not come back enforcing.

## Probe rules

Probe rules are **not part of the rule contract** (`rule-contract.json` is unchanged). Their schema is in
[`src/protect/probes/probe-contract.json`](../src/protect/probes/probe-contract.json), pending a contract version
that adopts it, and they travel in the bundle field `experimental_probes`, which current consumers ignore.

```json
{
  "id": "qs-proto-segment",
  "kind": "probe",
  "probe": { "package": "qs", "versions": ">= 6.10.0, < 6.10.3", "file": "lib/parse.js", "function": "parseObject" },
  "check": { "on": "arg:0.*", "type": "regex", "value": "/^\\[?__proto__\\]?$/" },
  "action": "block",
  "mode": "block"
}
```

- `probe`: `package` (required), `versions` (npm or advisory range), `file`, `function` (the qualified name),
  `fingerprint`. At least one of `function` and `fingerprint`.
- `check`: a leaf `{ on, type, value }`, `{ on, match }` with any request-engine match, or `all` / `any` /
  `not` of checks. `on` is `arg:<n>` with an optional path (`arg:1.options.depth`, `*` for every element,
  `**` once for the value there and every value under it at any depth), `args` (the parameters, or every
  argument where the function reads `arguments`), `this`, or `return`.
  Types: `maxLength`, `maxDepth`, `maxKeys`, `maxNodes` and `maxBytes` (below), `deniedKeys` (keys
  anywhere in an object, a path array or a dotted path string), `typeof`, `absent`, `present`, `falsy`,
  `truthy`, `equals`, `regex`, `countMatches`, `callDepth`, and the types below. `regex` and the request-engine matches compare one
  scalar, so an object never matches them and a check never calls an application object's `toString`;
  `deep_key` takes a single `key`.
- Checks read own data properties, as the request engine does: no application getter, no `toString`,
  nothing inherited. Values of built-in types are read through the platform's own accessors, taken when
  the runtime loads: a Node request's `headers` (as Node combines repeated names), `headersDistinct`
  (every value of a name, so `arg:0.headersDistinct.transfer-encoding.*` pairs each value with its
  name) and `trailers`, read from `rawHeaders` without running Node's getter, or the object that getter
  made, changes included; a fetch `Request`'s, `Response`'s and `URL`'s fields (`method`, `url`,
  `headers`, `status`, `pathname`, `searchParams`, ...); a `Headers` or `URLSearchParams` entry by name,
  and all their values with `*`; a regular expression's `source`; a `Map`'s or `Set`'s `size` (and a
  `URLSearchParams`'s: its `size` is the count, not a parameter named `size`). A server's
  `joinDuplicateHeaders` is honoured. Any other accessor is unreadable: a check that reaches one is
  inconclusive, never "absent" or "falsy". So a rule on a framework's own getters (Express 5's
  `req.query` and `req.path`, Fastify's `request.headers`) never blocks: target the Node request's
  fields, or the function the framework hands the value to. One
  evaluation has one budget (100,000 steps) across every walk it makes, and a string longer than 65,536
  characters is matched only by `regex`, which reads the whole value up to 1 MiB (1,048,576 characters);
  past that it is inconclusive. A check that runs out of budget
  or meets a value it cannot read is **inconclusive**: it is reported (`inconclusive: true`) and does not
  block, unless the rule says `inconclusive: "block"` (below). `all`, `any` and `not` follow three-valued logic, so a definite answer from one branch still
  decides where it can.
- `inherited` (no value, or `{"functions": true}`) holds where the last key of `on` is not an own property of the object before
  it, but is found as data (not a function, not `undefined`) on `Object.prototype` (the end of the
  object's prototype chain), `Array.prototype` or `Function.prototype`: what a polluted prototype gives a
  read like `config.proxy`. An absent key, an own one, defaults inherited from another object
  (`Object.create(defaults)`), and a class's methods and getters do not hold; a proxy on the way leaves
  it inconclusive. `{any: [{on: "arg:0.proxy", type:
  "inherited"}, {on: "arg:0.baseURL", type: "inherited"}]}` on the function that reads a client's options
  blocks a request whose options a polluted prototype filled in. With `value: {"functions": true}` a
  function there holds too (a polluted `adapter` or `transformRequest`), except one the prototype had
  when the runtime loaded (`toString`, `push`), compared by identity, so a built-in replaced later holds.
  Pollution that happened before Connect loaded is part of what it takes as built in.
- `noProxy` (a NO_PROXY list as `value`, or a ref such as `$env.NO_PROXY`) holds where `on`, a host,
  `host:port`, origin or URL, is one the list sends direct, read as the corrected clients read it: names
  compared lowercase, without a trailing dot or brackets, IDN as punycode, IPv6 in canonical form and an
  IPv4-mapped IPv6 address as its IPv4 address; `localhost`, `127.0.0.0/8`, `::1`, `0.0.0.0` and `::` as
  one host; `.name` and `*.name` the name and every host under it; CIDR ranges (`10.0.0.0/8`,
  `fd00::/8`); `:port` that port only; `*` every host. `hostIn` with `$env.NO_PROXY` keeps the reading the
  vulnerable clients had, so `{all: [{on: "arg:2", type: "noProxy", ref: "$env.NO_PROXY"}, {not: {on:
  "arg:2", type: "hostIn", ref: "$env.NO_PROXY"}}]}` on the client's proxy step holds for a request the
  fix sends direct and the old reading sent through the proxy.
- `**` reads the rest of the path at the value and at each value under it, through own keys, array
  elements and `Map`/`Set` entries, each object once (a cycle is walked once), at most 64 levels down,
  every step charged to the budget; deeper or past the budget is inconclusive. `arg:0.**.original` with
  `equals "constructor"` finds a node of a template AST anywhere in it; `arg:0.**` with `count` and a
  `where` on `item.key` reads the field names at every level of a filter's `and`/`or`.
- `maxNodes` and `maxBytes` (a number) total a whole value: every value in it, each object once, counted
  as one node, or as its bytes (a string's UTF-8 bytes, binary data's bytes, 8 for anything else, plus
  each key's bytes), `Map` and `Set` entries included, and hold once the total passes the number. Every
  value is charged to the budget, so a value of more than 100,000 nodes is inconclusive rather than
  passed, and so is one holding a proxy or an accessor, which could hold any amount. The size of a JSON-RPC message
  made of many small values, which no one length or depth limit catches.
- `callDepth` (`on: "args"`, a number) holds where more calls of the probed function than the number are
  running in the chain of calls the call is in, this one included: the function's own frames on the
  stack, through any helpers between them and through the `async` functions awaiting it. Another
  request's calls, running at the same time, are in another chain and do not count. Read from V8's
  structured stack, up to 16 frames per level counted (4,096 at most): a stack that ends first, or a
  runtime without it (or with `Error` frozen), is inconclusive. At most 256. A decoder's nesting limit
  (protobufjs), at the decoder itself.
- `countMatches` (`{"pattern": "/…/", "max": n}`) holds where a string holds more than `max` matches of
  the pattern, counted without overlap, one step of budget each; the pattern is in the linear-time subset
  (below), and a string longer than 1 MiB is inconclusive. `{"pattern": "/\\*\\*/", "max": 64}` limits
  globstars in a glob (minimatch).
- `read` on a comparing leaf (`equals`, `notEquals`, `in`, `lessThan`, ...) compares a field of binary data
  instead of the value: `uint8`, `uint16le`, `uint16be`, `uint32le` or `uint32be`, `@` and a byte offset
  (`"read": "uint32le@18"`, a zip local header's compressed size). The value is a Buffer, typed array,
  `DataView` or `ArrayBuffer`; anything else, or data that ends before the field, has no field to
  compare, so the leaf does not hold, `notEquals` included.
- Patterns (`regex`, a `regex` match, and the `strip` and `replace` steps of a patch) must run in time
  proportional to the text they read, which is what lets a check read a whole value. A rule with any other
  pattern is rejected, with the reason, at delivery and by `probes lint`; it never runs in a reduced form.
  Refused: a backreference; a lookaround that holds a repetition or is itself repeated; a repetition inside
  a repeated group (`(a+)+`), a repeated group that can match nothing, and a repeated alternation whose
  branches can start with the same character (`(a|ab)+`); and a repetition that can read what comes after
  it (`^\d+\w+$`), unless what follows is at most 64 fixed characters (`^\s*\[`). A search tries the
  pattern from every position, so a repetition the search could start inside of must have something in
  front of it that it cannot read: `/a+b/` is refused, `/(?:^|[^a])a+b/` and `/^a+b/` are accepted, and a
  fixed count needs the same (`\/[^\/]{256}`, not `[^\/]{256}`). Under `m`, a `^` counts only for a
  repetition that cannot read a line terminator. A repetition that ends the pattern and needs at most 64
  characters (`\s{16,}`) is free. A pattern the screen refuses can usually be written so it passes:
  unroll a repeated group (`(?:ab?){3}` as
  `ab?ab?ab?`), put the boundary in front of a run (`(?:^|\S)\s{64,}\S` for `\s{64,}\S`), or split the
  check into an `all` of two simpler patterns.
- Comparing two values. `equals`, `notEquals`, `lessThan`, `lessThanOrEqual`, `greaterThan`,
  `greaterThanOrEqual`, `startsWith`, `within` (a path that is the other value or under it, with either
  separator: `/srv/out-other` is not within `/srv/out`; a path with `.` or `..` segments is not resolved
  yet, so it is inconclusive: target the call that receives the resolved path), `in` (one of a list), `hostIn` (a hostname, a
  `Host` value or a URL's host in a list of hostnames and `*.` patterns, or, through a ref, equal to one
  host, origin or URL read from the call: `{not: {on: "arg:0.host", type: "hostIn", ref: "this._currentUrl"}}`
  says a redirect leaves the host it started from) take their second value from
  `value` or `ref`; `ownKeyOf` takes it from `ref` (an own key of that object or `Map`, never an inherited
  one). A ref is read like `on`, one value, no `*` (`{on: "arg:0.num", type: "greaterThanOrEqual", ref:
  "arg:1.length"}`), or names a variable. A numeric comparison with a ref takes a `factor` (the bound is
  the ref times the factor), and a string of decimal digits (a header's value) compares as its number.
  An operand that is absent, unreadable or, for `equals` and `notEquals`, not a scalar leaves the leaf
  inconclusive. A list read through a ref is walked as data, at most 64 elements; `$site.hosts` goes
  only with `hostIn` and `in`.
- Variables. `$site.hosts` is the site's own hostnames; `$site.<name>` a value the site sets (an expected
  JWT audience, a depth limit); `$request.host` the current request's host; `$request.method` its method,
  upper case, and `$request.query.<name>` the value of one query parameter (where the query does not have
  it, the leaf does not hold; inconclusive where it has the name twice or a nested value): values the request sent, so
  they go only with `equals`, `notEquals`, `startsWith` and the numeric comparisons, never as a list,
  range or limit, and `method` and `query` are not state keys; `$request.<key>` and
  `$instance.<key>` what a state leaf kept; `$env.<NAME>` one of the proxy variables HTTP clients follow
  (`NO_PROXY`, `HTTP_PROXY`, `HTTPS_PROXY`, each also in lower case, and npm's `npm_config_no_proxy`,
  `npm_config_proxy`, `npm_config_http_proxy` and `npm_config_https_proxy`), read from the process's environment
  when the rule is applied, never from a request, and absent where it is not set. `hostIn` reads
  `$env.NO_PROXY` (or `no_proxy`, `npm_config_no_proxy`) as proxy-from-env, which axios uses, reads it: entries split on commas
  and spaces, case ignored; `*` every host; an entry with `:<port>` only for that port (a URL without one
  has its scheme's); an entry starting with `.` or `*` every host whose name ends with the rest
  (`*example.com` also matches `badexample.com`, as the clients do); any other that host exactly. Rules
  read whichever spelling the client reads first. `HTTP_PROXY` and `HTTPS_PROXY` are one URL; `$now` the time, in milliseconds, when the check runs (`{on: "arg:0.exp", type: "lessThan",
  ref: "$now", factor: 0.001}` for a token whose `exp`, in seconds, has passed). Compared with `$now`,
  an ISO-8601 date or date-time string (`2026-12-21`, `2026-12-21T10:00:00.000Z`) is its time in
  milliseconds, read as `Date` reads it, so `{on: "arg:0.expiresAt", type: "lessThan", ref: "$now"}`
  holds for a delegation that has expired; leave `factor` out there. A string of 9 to 15 digits is the
  number it writes, as a number is (seconds take `factor: 0.001`); a shorter run of digits (`2030`,
  `20300101`) and a day its month does not have are not times, and the leaf does not hold. The site's hostnames are never taken from the request being
  checked. They are merged from the hostnames delivered with the rules (`experimental_site: { hosts,
  values }` in the bundle), the platform's environment as the process starts (Vercel `VERCEL_URL`,
  `VERCEL_BRANCH_URL`, `VERCEL_PROJECT_PRODUCTION_URL`; Netlify `URL`, `DEPLOY_PRIME_URL`, `DEPLOY_URL`;
  Render; Railway; Fly `<app>.fly.dev`; Cloudflare Pages; a Next.js config's Server Action
  `allowedOrigins`, which `withPatchstackProbes` passes to the server), and local configuration (the
  `siteHosts` option, `PATCHSTACK_SITE_HOSTS`, `site.hosts` in `.patchstackrc.json`; values from
  `siteValues` and `site.values`, over the delivered ones). `$request.host` is the request's `Host`; the
  first `X-Forwarded-Host` replaces it only for a request whose peer the guard's `trustedProxy` policy
  trusts (a fetch request needs `peerAddress` for that), or whose peer the Express app's `trust proxy`
  trusts. It is read only when a check asks for it. A variable that is not resolved (no hostname known, as in a sandbox, a preview or a
  test run; no request; nothing kept yet) makes the leaf **inconclusive**: reported, never blocking or
  changing a call. `probeStatus().site` and the coverage header say which sources resolved.
- Kinds of value. `brand` tests what a value is by the platform's own checks, not its prototype chain or
  `instanceof`: `Array`, `Map`, `Set`, `WeakMap`, `WeakSet`, `Date`, `RegExp`, `Promise`, `Error`,
  `ArrayBuffer`, `SharedArrayBuffer`, `DataView`, `TypedArray` and each typed array, `Buffer`, `Function`,
  `AsyncFunction`, `GeneratorFunction`, `AsyncGeneratorFunction`, `Request`, `Response`, `Headers`, `URL`,
  `URLSearchParams`, `FormData`, `Blob`, `KeyObject`. A Proxy is none of them, and is never read through
  a built-in accessor. `constructorName` reads the name of the nearest
  `constructor` on the prototype chain, own data only; with `brand` it tells a value that claims a type
  from one that is it. Typed arrays' `length`, `byteLength`, `byteOffset` and `buffer`, a `DataView`'s and
  an `ArrayBuffer`'s, a `Blob`'s `size` and `type`, a `KeyObject`'s `type`, `asymmetricKeyType`,
  `asymmetricKeyDetails` and `symmetricKeySize` (never key material), and a `FormData` or `Map` entry by
  name are read as built-ins.
- Counting. `count` holds when more than `value` elements of an array, a typed array, a `Map`, `Set`,
  `Headers`, `URLSearchParams`, `FormData` or an object's own keys pass its `where` (every element without
  one). `where` is a check on `item`: the element, or `item.key` and `item.value` for a keyed collection or
  an object (`{on: "arg:0", type: "count", value: 2, where: {on: "item.key", type: "startsWith", value:
  "$ACTION_REF_"}}`). Each element costs budget; a count that runs out is inconclusive. `*` reads the
  values of the same collections.
- State. `calls` counts the calls that reach it, `total` sums a number, `bytes` sums the bytes each
  value carries (a Buffer, typed array, `ArrayBuffer` or `DataView` by its byte length, a string as
  UTF-8; anything else carries none), `remember` keeps a value, under
  `key`, per request (`scope: "request"`) or per `this` (`scope: "instance"`, dropped with the object).
  `calls`, `total` and `bytes` hold past a `value` limit, or past a ref times its `factor` (`{on: "arg:0.length",
  type: "total", key: "out", scope: "instance", ref: "$instance.in", factor: 100}`, a ratio of two sums);
  `remember` never holds and keeps the value, a scalar only, for a later `$request.<key>` or
  `$instance.<key>`. `bytes` on a stream's write or transform with `scope: "instance"` counts what has
  passed through that one stream: `{on: "arg:0", type: "bytes", key: "body", scope: "instance", ref:
  "this.maxBodyLength"}` on follow-redirects' `RedirectableRequest.write` holds once a string body passes
  the limit in bytes, where the client counted UTF-16 units. A sum only grows: negative numbers are not added. Keys are shared by every rule, so
  two probes of one advisory can feed one another (`$instance.in` above); name them for the advisory. A
  state leaf counts whenever evaluation reaches it and never holds by keeping a value, so it goes only at
  the top of a check or directly in an `any` there (first, so it is always reached), never under `all`,
  `not` or a `where`, and reads one value (no `*`). Outside a request, request state is
  not kept and the leaf is inconclusive. At most 64 keys per request or object. Rules with request state
  give every request a context, even with no rule blocking.
- Came from the request. `fromRequest` holds where the value equals one of the values or field names of
  the request being served, or holds one of its strings of 8 to 256 characters (a URL built around a query
  parameter); field names and numbers match whole values only: `{all: [{on: "arg:0.url", type: "regex",
  value: "/^https?:\\/\\//i"}, {on: "arg:0.url", type: "fromRequest", value: ["get.target",
  "post.target"]}]}` blocks an absolute URL the request supplied and lets the application's own through.
  `value` lists request coordinates as request rules write them (`get.<name>`, `post.<path>`,
  `cookie.<name>`, `query`, `body`); without it, every query and body value counts, which matches more of
  the application's own values, so a blocking rule should name its coordinates. The build's input map says
  which inputs reach a package's calls: `fromRequestCoordinates(map, { package, api })` (from
  `@patchstack/connect/probes`) lists them, from the map's proven flows into modelled sinks and its
  dependency call links. The inputs are read when a check first asks, once per request, at most 8,192
  values, 1 MiB in all, and names of up to 4,096 characters: the query string from the request's URL, and the body a
  Node framework parsed onto `req.body` by then (a JSON text body is parsed; other text is not read). A
  body that was not parsed (a fetch `Request`'s, or under the Node server seam) is not read: where a
  coordinate cannot be read and nothing else matched, the check is inconclusive. Outside any request (at
  startup, in a timer no request started) nothing came from a request, and the check does not hold. Like state checks, a `fromRequest` rule runs every request in a request frame, in monitor mode
  too. With `where`, a check on `item` (it holds no `fromRequest` of its own), only a request input that
  passes it counts, and request strings of 3 characters or more are looked for inside the value:
  `{on: "arg:0", type: "fromRequest", where: {on: "item", type: "regex", value: "/[;&|$]/"}}` holds for a
  command that holds a request value with shell syntax in it, not for a command the application wrote with
  a pipe around a plain request value.
- `class`: the generic class a rule belongs to (below), carried on its probe events (`ruleClass`) and in
  `probeStatus().rules`.
- `scope`: `request` (default, and recommended) or `caller`. On Node 22, a blocking rule with either scope
  turns on the request context, which costs about 50 ns per `await` in a request while the rule is active
  and nothing once it is withdrawn (see Performance). With `request`, a block throws only where the request's
  handler receives the error, as above, and is reported everywhere else. `caller` says the target's callers
  are known to catch what it throws (a parser that runs inside a library callback that catches, such as
  socket.io's packet decoder), so inside a request a block throws wherever the call is, not only where
  the request's handler receives the error. Where no request runs at all (startup, a timer, a job) it
  reports only, unless the rule also says `outsideRequest: "block"`. The contract: a `caller` rule is for
  targets whose callers catch; where one turns out not to, the throw is contained as above (never ends
  the process, counted and reported), and the listener or callback it ran in stops for that event, which
  for a crash-type advisory is what the fix's own error would have done. A contained block with no
  request to answer is always written to the process's stderr. Prefer `request` where the Node server
  seam reaches the target.
- `inconclusive`: `report` (default) or `block`. With `block`, a check that cannot decide (out of
  budget, a value it cannot read, an unresolved variable) blocks as a match would, for a rule that fails
  closed by design. An inconclusive block is said once per rule in the application's log.
- `outsideRequest`: `report` (default) or `block`, the per-rule form of `blockOutsideRequests`. With
  `block`, a block throws where no request runs too (startup, a timer, a job): only for a target whose
  callers there catch. `probes lint` warns about it.
- CPU: a rule that does not block or patch (monitor mode, `log`, `configuration`) may use 20 ms of CPU
  for its checks in one request, after which its checks of the rest of that request's calls are
  inconclusive, and 100 ms in a second, after which it pauses for 60 seconds, says so through `onError`,
  and counts the calls it skips (`probeStatus().stats.paused`). A rule that blocks or patches is never
  capped or paused, so costly input cannot switch it off; each of its checks still stops at its step
  budget. Only checks whose cost can grow with their input are measured (not `typeof`, `maxLength`, or a
  comparison with a fixed value).
- `probe.file` names one file of the package. Packages that ship their code in build chunks with a
  content hash in the name (React Router, Vite, h3 2, TanStack; `HASHED_CHUNK_PACKAGES`) change those
  names every release and between their ESM and CommonJS builds: leave `file` out and target by
  `function`, `fingerprint` or both. A `file` with a content hash (`dist/development/chunk-OE4NN4TA.mjs`)
  matches any chunk with the same stem in that folder, under any hash and either extension: bundlers
  give most chunks the same stem (`chunk`), so it narrows little, and the function or fingerprint decides. The runtime reports such targets through
  `onError`, once per rule, and `npx @patchstack/connect probes lint <rules.json>` checks a rule file
  for them and for anything the runtime would reject. Lint errors (exit 1) are rules that should not be
  delivered as they are: a patch without `probe.versions`, a patch or a `caller` block whose check holds
  for nearly every call, two patch rules on one target, `hostIn` against `$request.host`, and patches
  that change an object the caller holds (`in_place`) or return a fixed value, and a patch or `caller`
  block whose check only asks what kind of value it reads (`typeof`, `brand`, `constructorName`, in any
  combination: `brand: "Array"` holds on every call of a function that is always passed an array);
  `--allow-risky` turns the last three into warnings for a rule reviewed for them. Warnings: a check that walks large values,
  `outsideRequest: "block"`, a `typeof` with one type that is not under `not` (it holds where the value is
  *not* that type, which reads the other way round), and a path through a name objects usually inherit
  rather than own (`nodeType`, `tagName`, `documentElement`, `byteLength` and the like), which a check,
  reading own properties only, sees as absent.
- `action`: `block` (default), `log` or `configuration`. `mode`: `monitor` (default) or `block`. A rule
  blocks only when its action is `block`, its mode is `block`, protection runs in block mode, and the call
  happens inside a request. A `configuration` rule targets a function that receives the application's own
  settings (proxy-addr's trusted ranges, a key fast-jwt is given): a match is reported as an unsafe
  configuration (`unsafeConfiguration: true` on the event, category `probe-configuration` on the
  detection, `stats.unsafeConfiguration`), said once per rule and function in the application's log, never
  blocks, and is never counted or reported as a call that went unblocked outside a request. It sees a
  setting that reaches its target while probe rules are active: one read per request or per token, or
  applied after the guard has its rules. A setting applied once at startup before that, such as an
  Express `trust proxy` set as the app starts, is seen where the guard holds the rule as its module
  loads: the installed guards apply the `configuration` rules of the last bundle they fetched
  (`.patchstack/patchstack-rules.json`, read as the rule store reads it), else of their bundled
  `rules.json`, at once (`startProbeRules`), to report only. `patch` rules held there start at once too,
  in each rule's own mode (only reporting where the guard runs in dry-run, `PATCHSTACK_MODE=dry-run`), so
  an object the application builds at startup, such as a JWT verifier built from its key, is built
  through the patched call. "At once" holds where the guard can load the probe runtime without waiting:
  the CommonJS build, the ES module build on Node with `protect-probes.js` beside it, or a runtime the
  load-time hooks already installed. Elsewhere (the edge build, or a bundle that moved the file) they
  apply as soon as the runtime's dynamic import lands. A patch never stops a call, so it is safe outside
  a request. Block rules wait: no rule blocks a call until the protection, with its mode and options, is
  built on the first request, and it takes the startup rules over and reports what they found. A patch or configuration
  rule that first arrives after its package loaded applies to calls from then on; what the package built
  before keeps its state, and the rule-state header names the rule under `restart=` until the process
  restarts with the rule in its store.
- `action: "patch"`: the call is changed instead of stopped, by the operations in `patch` (below).
- Positional names: an unnamed function is named by its place in the file (`anon@1369:19.lookup`), which
  any rebuild or release moves. `probes lint` and the runtime warn about a target named that way without
  a `fingerprint`; add the fingerprint, which `findProbes()` and the probe map give.
- Probe events in the application's log: `PATCHSTACK_PROBES_LOG=1` (or `probes: { log: true }`) writes one
  line per probe event, what the rule did, to which function and in which request (`[patchstack] probe
  rule R blocked liquidjs@10.25.7:dist/liquid.node.js:Value.getFilter in POST /liquid`), at most 60
  lines a minute, for an installed guard whose options cannot be changed.
- A blocked call throws `ProbeBlockedError` with the message `Blocked by Patchstack` and status 403. The rule
  ID and probe are on non-enumerable fields, so an application that serialises the error does not reveal
  its dependencies, and its stack is the message alone, with no frames: a development error page that
  prints it (Express's, with `NODE_ENV` unset) shows no package name or path.

### Generic class rules

A class rule makes one check for a class of input at the calls of every package where that input does
harm, whatever advisory a version has. `classProbeRules({ classes, mode })` from
`@patchstack/connect/probes` gives them as ordinary probe rules, one per package function, each with
`class` set, in monitor mode unless `mode: "block"`; `PROBE_CLASSES` lists the sinks, and rule delivery
sends them like any other probe rule.

| Class | Sinks | Check |
|---|---|---|
| `prototype-pollution` | lodash's merge, mergeWith, defaultsDeep, set, setWith and zipObjectDeep (by fingerprint, full build and per-method files, 4.17.15 to 4.18), lodash.merge, deepmerge, set-value, dot-prop `set` | `__proto__`, or `prototype` under `constructor`, as keys anywhere in the merged source or as segments of the property path (a dotted string, brackets or a list of keys). `constructor` or `prototype` alone is an ordinary field name. |
| `shell-metacharacters` | shelljs `exec` | A request input with shell syntax (`;`, `&`, `\|`, a backtick, `$`, `<`, `>`, a line break) that reached the command. A value the application quoted correctly (`'Total $20'`) holds too: keep this class in monitor mode unless the application never passes request text to a shell. |
| `path-traversal-write` | fs-extra `outputFile`, `outputFileSync` | A request input with a `..` segment that reached the path written to. |

The last two compare with the request's inputs (`fromRequest`), so they hold only inside a request whose
inputs can be read, and a request value shorter than 3 characters is found only as the whole argument.
Node's own `child_process` and `fs` are not instrumented: class rules see a call through a package.

### Patch rules

Many fixes do not reject input: they normalise it, drop a key, or fall back to a safe value. A patch
rule does the same to the call its check matches. It needs a patch site: a probe that can take new
parameter values and an early return. Those cost more bytes than a probe that only checks, so a build
writes them where patches are likely, and block-only sites (`if(typeof $ps…=="function")$ps…(this,a,b)`,
as before patch rules) everywhere else, where the code goes into a bundle; on a Node server every file
gets patch sites:

- `patchSites` (in each build plugin's options, `installProbeHooks` and `instrumentOnDisk`),
  `--patch-sites` on `probes instrument`, `PATCHSTACK_PROBES_PATCH_SITES` or `probes.patchSites` in
  `.patchstackrc.json`: `true` (or `*`) for every instrumented file, `false` (or `0`) for none, or a list
  of package names, file patterns and profiles, as for `include`.
- Default on a Node server, where file size costs nothing: every instrumented file. That is the load-time
  hooks, and `probes instrument` when it instruments every dependency (`*`, or no `--include`, as the
  installer writes it for a server without a bundler), except for Next.js (`profile:nextjs`), whose
  middleware is bundled for the edge from those files. Measured on Node 22 and 24 with the load-time hooks
  and a warm plan cache, requiring express, yaml, ws, semver, qs and webpack takes about 4 ms more than
  with the two tiers (53 ms against 49 on Node 24, 57 against 53 on Node 22; 40 and 44 without probes);
  dormant work (yaml parsing, Express requests over HTTP) stays within about 1% of the two tiers.
- Default for a bundle, and for `probes instrument` with a narrower `--include` (whose files a bundler
  may read: Next.js middleware, an edge build): `DEFAULT_PATCH_SITES`, which is `profile:advisories` and
  every framework profile. A profile only matches a framework that is installed, so this is the packages
  with published advisories plus the detected framework. On disk, a tree instrumented with the earlier
  default keeps its sites until `probes restore`; `probes instrument` says so.
- A block-only site runs block and report rules, entry and return checks alike, and a patch on the return
  value where return probes are compiled in. A patch at function entry (new parameter values, an early
  return) aimed at one is not applied and is listed under `rebuild` in the rule state; the coverage header
  counts such modules (`blockonly=N`), so the service can ask for a rebuild with the package in the patch
  set. On disk, `probes instrument` leaves files that already carry probes alone: `probes restore` first.
- A rule whose package has files of both kinds (two builds of it loaded, say) is `active` where it has a
  patch site and silently unpatched where it has not.

A patch rule:

```json
{
  "id": "reply-from-connection",
  "probe": { "package": "@fastify/reply-from", "versions": "< 9.8.0", "function": "buildHeaders" },
  "check": { "on": "arg:0.connection", "type": "present" },
  "action": "patch",
  "mode": "block",
  "patch": [{ "op": "delete", "at": "arg:0", "keys": ["connection"], "keys_from": "arg:0.connection" }]
}
```

| op | does | fields |
|---|---|---|
| `delete` | removes own keys of the object at `at`; `keys_from` names a field holding a comma list of more (matched without case) | `keys`, `keys_from` |
| `set` | writes a JSON `value`, another value of the call (`from`, e.g. `arg:0.buffer`), or a generated one (`generator`: `undefined`, `random_hex` with `length`; `random_words`, signed 32-bit words, and `random_bytes`, from the platform's secure random source, with `length` up to 4096 or, without one, as many as the array or binary value replaced, a Buffer for a Buffer) | `if_absent`, `type` |
| `rename` | moves an own key | `from`, `to` |
| `rewrite` | a string through `steps`: `lower`, `upper`, `trim`, `percent_decode`, `percent_encode`, `strip` (`pattern`), `collapse` (`char`), `cut_at` (`char`), `truncate` (`length`), `replace` (`pattern`, `with`: a literal with `$1`-`$9`) | `steps` |
| `clamp` | a number into `min`/`max` or through a bit `mask`; a string or array to `max_length` | |
| `coerce` | an exact conversion `to` `string`, `number` (a decimal string), `boolean` (`"true"`/`"false"`/`"1"`/`"0"`), `bytes` (an array of byte values) | `to` |
| `return` | skips the body and returns a `value`, `from` or `generator` (an `async` function returns it as a promise) | |
| `callback_error` | skips the body and calls the function's own callback (`callback: "arg:1"`) with an error (`code`, `message`), on a later tick; what the callback throws is reported, not thrown | |

- At most four operations, applied in order; `return` and `callback_error` come last. `at` is `arg:<n>`,
  `this` or `return` with a property path (no `*`, never `__proto__`, `constructor` or `prototype`).
- **Copy on write.** An argument the patch changes is copied first (a shallow copy of each plain object
  or array along the path), and the copy becomes the parameter's new value; the caller's object is not
  touched. `in_place: true` changes the object the caller passed instead, and is the only way to change
  `this`, a class instance or a `Map`. One argument is changed one way: a rule that changes it both in
  place and on a copy is rejected. Reads and writes go to own data properties only: no getter or setter
  ever runs, and a frozen object or an accessor fails the patch.
- **Type-safe.** `set` keeps the slot's type unless `type` says otherwise; `rewrite` takes only a string,
  `clamp` a number, string or array; anything else fails the patch rather than being converted.
- **Bounded.** Copies of at most 1,024 keys or 65,536 elements, strings of at most 65,536 characters,
  1,000 regex matches, all drawn from the check budget; patterns are screened like every other regex.
- **Never worse than no patch.** The whole patch is worked out before anything is written. One that
  cannot be made (a type that does not match, a parameter the site cannot reassign, a spent budget) is
  reported with `patchError` and the call runs unchanged; nothing is thrown, so a patch is safe where a
  block cannot throw (a stream listener, a timer).
- **Monitor mode** works the patch out and reports it (`changes`: each operation with the value before
  and after, summarised to 64 characters; a value is hidden where its field or its source is named like a
  secret, or its text carries a named credential, a bearer credential or a JSON Web Token), and changes
  nothing.
  `mode: "block"` makes the change, under the protection's block mode; a dry-run guard only reports.
- With a check on the return value (return probes compiled in), every operation targets the return value.
- The first patch rule that applies to a call decides it; others matching the same call report
  `patchError`. A blocking rule matching the same call still throws. Patches apply inside and outside
  requests, and on edge runtimes.
- A package instrumented before patch rules (an earlier build, or files left on disk by an earlier
  `probes instrument`) reports the rule as unsupported until it is instrumented again.
- Events: `action: "patch"`, `patched`, `changes`, `patchError`; detections in category `probe-patch`;
  `stats.patched` and `stats.patchFailed`. Rule delivery sends patch rules only to clients that claim
  `experimental-3` or later.

`tests/probes/patch-advisories.test.ts` reproduces the fixed behaviour for the advisories in its set
whose upstream fix changes the call rather than rejecting it, from mock versions of the vulnerable and
the fixed function.

## Limits

- Code a build writes outside `node_modules` is not instrumented by the build plugins or `probes
  instrument`. Two such places matter: SvelteKit adapter-node's `build/handler.js`, which bundles
  `@sveltejs/kit/node` from `node_modules`, so `probes instrument` before the build reaches it (the
  installer does that); and Nuxt's build-generated route-rule matcher (`#build/route-rules.mjs`), which
  no rule needs: `getRouteRules` in `nuxt/dist/app`, which calls it, is in `profile:nitro`.
- The Next.js seam is tested under `next start` and the standalone `server.js`. Hosted function runtimes
  (Vercel, Netlify) are not: where their launcher does not dispatch through Node's HTTP server, a probe in
  a server component or page only reports, outside the routes the guard wraps itself. The traced output
  those hosts deploy carries the instrumented files, as the standalone output does.
- `probes instrument` from `postinstall` does not run where installs skip scripts (`npm ci
  --ignore-scripts`); put it in the build script there. Where Connect is only a devDependency, a
  production install (`npm ci --omit=dev`) has no `patchstack-connect` to run: the postinstall the
  installer writes says so and goes on, and `protect` warns about it. `probes instrument` records the
  settings it ran with; files it instrumented earlier with other settings keep their probes until
  `probes restore`, and it says so.
- The transform leaves some code as it is: an asm.js module (`"use asm"`) and the functions in it, a
  file that already uses one of the names a probe declares (`__psr`, `__psf`, `__psv`), and, for an
  entry that names a package, that package's own `test`, `tests`, `__tests__`, `spec`, `example`,
  `examples`, `bench`, `benchmark`, `coverage` and `docs` folders (a file pattern can still name them).

- Code that is not bundled, loaded through the hooks or instrumented on disk gets no probes: packages a
  config keeps external (`ssr.external`, `serverExternalPackages`), or packages loaded before the hooks are
  installed.
- A blocked call throws. In an async function that is a rejected promise; in a generator it surfaces on the
  first `next()`, not at the call.
- Blocking needs a request context. Without `AsyncLocalStorage` (it is global on Workers with Node
  compatibility and on Next.js edge) rules only report, and `probeStatus().requestContext` says so.
- Each probe is a global of its own, about 115-120 bytes of heap. A bundle with tens of thousands of functions in
  `node_modules` holds megabytes of them; `include` limits that to the packages that matter.
- Where the global object is frozen or does not accept new properties, the stub leaves everything dormant
  rather than fail. A registry that is not the stub's own (an element with that `id` on a page, a value
  set by other code) is never adopted.
- Fingerprints survive renaming and reformatting, but not syntax rewrites (an arrow turned into a function,
  `const` downlevelled to `var`).
- While any `module.registerHooks` load hook is registered on Node 22, a CommonJS module that requires an ES
  module fails inside Node, whatever the hook returns. So before Node 24 the load-time path uses Node's
  CommonJS compiler and an off-thread loader instead (`allowBeforeNode24` takes the hook path anyway).
  The Fastify preload (Node 22.15 and later) registers a resolve hook only, so it does not meet this, and
  the probes' load-time path is the same with it or without it.
- Turbopack has no hook to add a stub to its output or to collect a probe map. In a production build for
  Node, each instrumented module imports one shared stub module (a file in
  `node_modules/.cache/patchstack-probes/`, aliased in the config) and its probe names go to a record
  there; once Next.js has compiled, the wrapper gathers the records of the modules in the output into
  `.next/server/chunks/patchstack-probes.json` and lists it in each route's trace, so standalone and
  serverless output carry it. A Turbopack build cache that skips the loader for a module whose record is
  gone leaves that module without names, and the build says so. `next dev` and edge builds carry the stub
  and names in each module. On the benchmark app (Next.js 16.5, 675 instrumented modules), the probes add
  11.8% gzip to the server output under Turbopack, against 31.0% with a stub and names in every module, and
  11.5% under webpack.

### Stable programmatic API

`planProbes`, `checkPlan`, `renderPlan`, `transformProbes`, `probeIds`, `probesAt` (the probes enclosing a
source position, innermost first; each record has `start`, `end`, `line` and `endLine`), `fileKey`,
`flagName` and `fingerprintSource` from `@patchstack/connect/probes` are kept stable for tools that map a
fix to the function it changes.

## Cost

`node scripts/bench-probes.mjs` (after `npm run build`) measures per-call time with every probe dormant,
with one probe on elsewhere and with one probe on in the hot path, and the bundle size added.

<!-- bench:start -->
One run each (`node scripts/bench-probes.mjs --modules <dir with react>`), Node 24 in full and Node 22's
optimised table.

Node 24.21.0, darwin/arm64, 7 rounds of 7 batches, ns per call (median)

Optimised (default flags)

| workload | baseline | dormant | one probe on elsewhere | probe on in the hot path |
|---|---:|---:|---:|---:|
| qs.parse | 1532.3 <sub>min 1486.5, IQR 32.2</sub> | 1555.0 (+1.5%) <sub>min 1497.7, IQR 31.3</sub> | 1545.1 (+0.8%) <sub>min 1516.1, IQR 18.1</sub> | 1630.5 (+6.4%) <sub>min 1593.7, IQR 29.0</sub> |
| semver.satisfies | 585.9 <sub>min 563.9, IQR 15.1</sub> | 603.5 (+3.0%) <sub>min 568.7, IQR 22.3</sub> | 587.5 (+0.3%) <sub>min 561.4, IQR 22.0</sub> | 607.3 (+3.7%) <sub>min 581.5, IQR 16.6</sub> |
| yaml.parse | 28982.6 <sub>min 28562.9, IQR 416.8</sub> | 29119.2 (+0.5%) <sub>min 28687.8, IQR 339.3</sub> | 28853.8 (-0.4%) <sub>min 28438.8, IQR 550.1</sub> | 29213.1 (+0.8%) <sub>min 28719.2, IQR 402.5</sub> |
| small sloppy function | 0.5 <sub>min 0.5, IQR 0.2</sub> | 0.5 (+0.7%) <sub>min 0.5, IQR 0.2</sub> | 0.5 (+2.0%) <sub>min 0.5, IQR 0.2</sub> | 14.8 (+2851.9%) <sub>min 14.6, IQR 3.7</sub> |
| helper chain | 1.1 <sub>min 1.1, IQR 0.1</sub> | 1.1 (+0.0%) <sub>min 1.1, IQR 0.1</sub> | 1.1 (+1.0%) <sub>min 1.1, IQR 0.2</sub> | 14.6 (+1201.9%) <sub>min 14.2, IQR 1.6</sub> |
| tiny function (probe kept) | 0.5 <sub>min 0.5, IQR 0.4</sub> | 0.5 (-0.5%) <sub>min 0.5, IQR 0.4</sub> | 0.5 (-0.6%) <sub>min 0.5, IQR 0.4</sub> | 14.8 (+2862.4%) <sub>min 14.5, IQR 2.0</sub> |

Interpreter and baseline compiler only (--max-opt=0)

| workload | baseline | dormant | one probe on elsewhere | probe on in the hot path |
|---|---:|---:|---:|---:|
| qs.parse | 6365.0 <sub>min 6305.4, IQR 174.2</sub> | 6798.2 (+6.8%) <sub>min 6736.9, IQR 147.5</sub> | 6778.2 (+6.5%) <sub>min 6728.3, IQR 164.3</sub> | 7951.7 (+24.9%) <sub>min 7892.5, IQR 124.4</sub> |
| semver.satisfies | 2402.9 <sub>min 2363.6, IQR 67.3</sub> | 2527.5 (+5.2%) <sub>min 2483.1, IQR 177.9</sub> | 2496.9 (+3.9%) <sub>min 2452.1, IQR 294.9</sub> | 3024.8 (+25.9%) <sub>min 2971.7, IQR 241.5</sub> |
| small sloppy function | 47.2 <sub>min 46.8, IQR 5.5</sub> | 47.6 (+0.8%) <sub>min 47.3, IQR 6.9</sub> | 47.7 (+0.9%) <sub>min 47.2, IQR 4.3</sub> | 392.2 (+730.3%) <sub>min 387.9, IQR 9.9</sub> |
| helper chain | 71.3 <sub>min 70.8, IQR 0.8</sub> | 73.4 (+3.0%) <sub>min 73.2, IQR 0.3</sub> | 72.8 (+2.0%) <sub>min 72.0, IQR 0.5</sub> | 424.9 (+495.8%) <sub>min 420.6, IQR 34.7</sub> |
| tiny function (probe kept) | 36.1 <sub>min 34.8, IQR 1.2</sub> | 36.8 (+2.0%) <sub>min 36.2, IQR 1.7</sub> | 36.2 (+0.2%) <sub>min 34.8, IQR 2.8</sub> | 383.1 (+960.7%) <sub>min 379.9, IQR 12.8</sub> |

Load-time hooks: require express, yaml, ws, semver, qs and webpack (median)

| run | load ms | heap after load (MB) |
|---|---:|---:|
| no hooks | 46 | 8.3 |
| hooks, cold plan cache | 251 (+450.5%) | 31.6 (+282.5%) |
| hooks, warm plan cache | 48 (+6.0%) | 12.7 (+53.9%) |

webpack 5, express + yaml + semver + qs, persistent cache

| build | cold ms | rebuild after an app change, ms (median) |
|---|---:|---:|
| no probes | 154 | 66 |
| probes | 212 (+37.4%) | 72 (+8.7%) |

Worst inputs for one check evaluation (median of 5)

| input | ms | verdict |
|---|---:|---|
| deniedKeys, 1k x the same 5k-key object | 8.75 | inconclusive |
| deep_key match, 1k x the same 5k-key object | 7.82 | inconclusive |
| deniedKeys over 200k keys | 28.05 | inconclusive |
| maxKeys over 200k keys | 17.15 | true |
| maxDepth on a 50k-deep chain | 0.02 | true |
| deniedKeys on a 5M-element array | 4.46 | inconclusive |
| regex /(?:^\|\S)\s{64,}\S/ on 64 KB of spaces | 0.21 | false |
| regex /(?:^\|[^\/])\/{1024}/ on 64 KB of 1023-slash runs | 0.15 | false |
| regex /-----BEGIN [A-Z ]*(PUBLIC KEY\|CERTIFICATE)-----/ on 64 KB of one open header | 0.06 | false |
| regex /:\w+[^\/\w:.(]+:\w+(?![\w(])/ on 64 KB of ":a-:a(" | 0.14 | false |
| regex /(?:^\|\S)\s{64,}\S/ on 1 MiB of spaces | 2.66 | false |
| regex /(?:^\|[^\/])\/{1024}/ on 1 MiB of 1023-slash runs | 2.38 | false |
| regex /-----BEGIN [A-Z ]*(PUBLIC KEY\|CERTIFICATE)-----/ on 1 MiB of one open header | 0.95 | false |
| regex /:\w+[^\/\w:.(]+:\w+(?![\w(])/ on 1 MiB of ":a-:a(" | 2.10 | false |
| regex on a 10 MB string (past the 1 MiB it reads) | 0.00 | inconclusive |

Server bundle (express, yaml, ws, semver, qs), esbuild, minified

| build | probes | raw bytes | gzip bytes | probe map, gzip |
|---|---:|---:|---:|---:|
| no probes | 0 | 1009084 | 331921 | - |
| Node: names in the probe map | 1573 | 1189771 (+17.9%) | 358727 (+8.1%) | 22746 |
| Node: + return probes | 1573 | 1241266 (+23.0%) | 366499 (+10.4%) | 22635 |
| edge: names inline, every package | 1573 | 1235703 (+22.5%) | 378229 (+14.0%) | 22746 |
| edge: default (packages with advisories) | 420 | 1089909 (+8.0%) | 347624 (+4.7%) | 6498 |

React SSR bundle (react, react-dom/server), esbuild, minified

| build | probes | raw bytes | gzip bytes | probe map, gzip |
|---|---:|---:|---:|---:|
| no probes | 0 | 602887 | 182015 | - |
| Node: names in the probe map | 1291 | 684782 (+13.6%) | 195177 (+7.2%) | 12435 |
| Node: + return probes | 1291 | 726962 (+20.6%) | 202069 (+11.0%) | 12381 |
| edge: names inline, every package | 1291 | 737210 (+22.3%) | 213202 (+17.1%) | 12435 |
| edge: default (packages with advisories) | 0 | 602888 (+0.0%) | 182013 (-0.0%) | - |

Node 22.22.1, darwin/arm64, optimised (default flags), ns per call (median)

| workload | baseline | dormant | one probe on elsewhere | probe on in the hot path |
|---|---:|---:|---:|---:|
| qs.parse | 1548.0 <sub>min 1496.7, IQR 43.7</sub> | 1549.8 (+0.1%) <sub>min 1496.1, IQR 44.2</sub> | 1552.8 (+0.3%) <sub>min 1524.6, IQR 25.1</sub> | 1644.8 (+6.3%) <sub>min 1591.4, IQR 28.5</sub> |
| semver.satisfies | 610.9 <sub>min 580.1, IQR 18.3</sub> | 621.0 (+1.7%) <sub>min 582.6, IQR 22.3</sub> | 598.3 (-2.1%) <sub>min 573.6, IQR 24.3</sub> | 620.4 (+1.6%) <sub>min 593.8, IQR 24.6</sub> |
| yaml.parse | 30398.0 <sub>min 29698.2, IQR 344.1</sub> | 30960.1 (+1.8%) <sub>min 30182.1, IQR 393.5</sub> | 30714.2 (+1.0%) <sub>min 29919.6, IQR 590.9</sub> | 31049.8 (+2.1%) <sub>min 30524.2, IQR 391.6</sub> |
| small sloppy function | 0.5 <sub>min 0.5, IQR 0.5</sub> | 0.5 (+0.6%) <sub>min 0.5, IQR 0.5</sub> | 0.5 (+1.0%) <sub>min 0.5, IQR 0.6</sub> | 15.7 (+3025.7%) <sub>min 15.4, IQR 2.2</sub> |
| helper chain | 1.1 <sub>min 1.1, IQR 0.5</sub> | 1.1 (+0.7%) <sub>min 1.1, IQR 0.5</sub> | 1.1 (+0.6%) <sub>min 1.1, IQR 0.5</sub> | 15.3 (+1258.4%) <sub>min 15.0, IQR 2.2</sub> |
| tiny function (probe kept) | 0.5 <sub>min 0.5, IQR 0.7</sub> | 0.5 (-0.9%) <sub>min 0.5, IQR 0.7</sub> | 0.5 (+0.6%) <sub>min 0.5, IQR 0.8</sub> | 15.5 (+2988.1%) <sub>min 15.1, IQR 2.3</sub> |

Request context: 300 requests of 2,000 `await`s each, run as probe requests, ms (median of 7)

| Node | no probe rule | a blocking rule active | after the rule is withdrawn | no egress guard | egress guard, after one `fetch` |
|---|---:|---:|---:|---:|---:|
| 22.12.0 | 14.6 | 46.2 | 14.6 | 17.2 | 15.9 |
| 22.22.1 | 14.8 | 46.4 | 14.7 | 16.5 | 16.0 |
| 24.21.0 | 14.8 | 16.2 | 15.2 | 16.5 | 15.4 |

(The egress columns time plain `await`s, outside any probe request.)

With every probe dormant, real workloads run within about 3% of the uninstrumented build, inside
run-to-run noise, on Node 22 and 24 alike. A probe that is on costs nothing outside its own function; in its
own function it adds about 15 ns per call with a simple check, which only shows against a function that does
almost nothing itself. Functions V8 inlines (the helper chain) keep inlining, since the one-line helpers
carry no probe. Without the optimising compilers, dormant probes cost up to about 7% (the timed functions
have patch sites, 84 bytes of bytecode; a block-only site is 31), and a probe that is on about 350 ns per
call. The load-time hooks load TypeScript and plan every file on the first start (about a quarter of a
second here); after that the plan cache brings start-up within about 10%. webpack's first build pays for
the transform; rebuilds read instrumented modules from its cache like any other.

A check's cost is bounded by its step budget, and what it cannot finish is inconclusive: no walking input
takes one check past about 30 ms. A regex reads the whole value, up to 1 MiB, and only patterns that run in
time proportional to their input are accepted (see Probe rules), so the worst text for each pattern in the
table above takes a few milliseconds at 1 MiB. Text longer than 1 MiB is inconclusive. A rule that does not block also has CPU caps per request and per second (see Probe rules).

The request context costs nothing while no rule needs it: the runtime switches it off. On Node 22, while a
rule that can block is active, it adds about 50 ns to every `await` in a request: about three times the cost
in a loop of nothing but awaits (46 ms against 15 ms for 300 requests of 2,000 awaits), much less in a
handler that does real work between them. That is the price of `scope: "request"`, which keeps a block
where the request's handler answers it, and it is paid only while the rule is active: withdrawing the rule
gives the cost back. Node 24 shows no difference. The egress guard keeps no context before Node 24.

Size: under Node the names go to the probe map and a bundle grows about 7-8% gzip for the bundles above,
with patch sites in the packages with advisories and the framework (Express through its profile) and
block-only sites elsewhere (10-14% with patch sites everywhere); an edge bundle instruments only packages
with advisories by default. `probes instrument` keeps the original of each file it changes, compressed:
632 KB of originals take 194 KB for the 112 files of an Express app's default set.
<!-- bench:end -->

## Coverage against published advisories

Each case under `tests/fixtures/probes/advisories` is a published npm advisory. The fixture package is a
simplified reimplementation of the affected function in the file the advisory names, not the published
package; the rule is derived from what the upstream fix rejects. `tests/probes/advisories.test.ts` runs every
case in each environment: Node CommonJS, Node ES modules, Node load-time hooks, an esbuild bundle, a Vite SSR
build, a webpack build, and an edge-like realm (no Node globals, code generation from strings disallowed). In
each, dormant probes change nothing, the active rule blocks the input the fix rejects and passes benign input,
and switching the rule off restores the dormant behaviour.

<!-- coverage:start -->
40 advisories across 33 packages pass in every environment (Node CJS, Node ESM, Node hooks, esbuild, Vite, webpack, edge).

| Advisory | Fixture | Class | Probe target | Check |
|---|---|---|---|---|
| GHSA-2j2x-2gpw-g8fm | flat@5.0.0 | Prototype pollution | `index.js` `unflatten` | `{on: "arg:0", type: "deniedKeys", value: ["__proto__"]}` |
| GHSA-35jh-r3h4-6jhm | lodash@4.17.11 | Code injection | `lodash.js` `anon@16:2.runInContext.template` | `{on: "arg:1.variable", type: "regex", value: "/[()=,{}\\[\\]\\/\\s]/"}` |
| GHSA-3h5v-q93c-6h6q | ws@8.17.0 | Denial of service (uncaught exception) | `lib/websocket-server.js` `WebSocketServer.handleUpgrade` | `{all: [{on: "arg:0.method", type: "equals", value: "GET"}, {on: "arg:0.headers.upgrade", type: "absent"}]}` |
| GHSA-3jfq-g458-7qm9 | tar@6.1.0 | Path traversal (arbitrary file write) | `lib/unpack.js` `Unpack.[CHECKPATH]` | `{all: [{on: "this.preservePaths", type: "falsy"}, {on: "arg:0.path", type: "regex", value: "/^(?:[A-Za-z]:)?[\\\\/](?:[\\\\/]\|[A-Za-z]:[\\\\/])/"}]}` |
| GHSA-4jqc-8m5r-9rpr | set-value@4.0.0 | Prototype pollution | `index.js` `validateKey` | `{on: "arg:0", type: "deniedKeys", value: ["__proto__", "constructor", "prototype"]}` |
| GHSA-5955-9wpr-37jh | tar@6.1.0 | Path traversal (arbitrary file write) | `lib/unpack.js` `Unpack.[CHECKPATH]` | `{all: [{on: "this.preservePaths", type: "falsy"}, {on: "arg:0.path", type: "regex", value: "/^[A-Za-z]:\\.\\.(?:[\\\\/]\|$)/"}]}` |
| GHSA-5v2h-r2cx-5xgj | marked@4.0.9 | Regular expression denial of service | `` `Lexer.inlineTokens` | `{all: [{on: "this.tokens.links", type: "maxKeys", value: 0}, {on: "arg:0", type: "regex", value: "/\\\\[\\[\\]][^\\\\]?\\\\[\\[\\]][^\\\\]?\\\\[\\[\\]][^\\\\]?\\\\[\\[\\]][^\\\\]?\\\\[\\[\\]][^\\\\]?\\\\[\\[\\]][^\\\\]?\\\\[\\[\\]][^\\\\]?\\\\[\\[\\]][^\\\\]?/"}]}` |
| GHSA-765h-qjxv-5f44 | handlebars@4.7.6 | Template injection | `dist/cjs/handlebars/compiler/javascript-compiler.js` `JavaScriptCompiler.depthedLookup` | `{on: "arg:0", type: "regex", value: "/[\"\\\\\\r\\n\\u2028\\u2029]/"}` |
| GHSA-7wpw-2hjm-89gp | merge@2.1.0 | Prototype pollution | `lib/src/index.js` `_recursiveMerge` | `{on: "arg:1", type: "deniedKeys", value: ["__proto__", "constructor", "prototype"]}` |
| GHSA-8hc4-vh64-cxmj | axios@1.7.3 | Server-side request forgery | `` `buildFullPath` | `{on: "arg:1", type: "regex", value: "/^\\/\\//"}` |
| GHSA-9c47-m6qq-7p4h | json5@2.2.1 | Prototype pollution | `lib/parse.js` `module.exports` | `{on: "arg:0", type: "regex", value: "/(?:^\|[^\\w$])__proto__['\"]?\\s*:/"}` |
| GHSA-9m6j-fcg5-2442 | url-parse@1.4.7 | Improper input validation (URL host confusion) | `index.js` `extractProtocol` | `{on: "arg:0", type: "regex", value: "/^(?:[a-z][a-z0-9.+-]*:)?\\/*\\\\/i"}` |
| GHSA-9p95-fxvg-qgq2 | simple-git@3.14.1 | Command injection | `` `GitExecutorChain.gitResponse` | `{all: [{on: "arg:2.*", type: "equals", value: "-c"}, {on: "arg:2.*", type: "regex", value: "/^\\s*protocol\\.[a-z.]*allow/i"}]}` |
| GHSA-9wv6-86v2-598j | path-to-regexp@0.1.9 | Regular expression denial of service | `index.js` `pathtoRegexp` | `{any: [{on: "arg:0", type: "regex", value: "/:\\w+[^\\/\\w:.(]+:\\w+(?![\\w(])/"}, {all: [{on: "arg:0", type: "regex", value: "/:\\w+\\(/"}, {on: "arg:0", type: "regex", value: "/(?:^\|[\\/\\w:.(])[^\\/\\w:.()]*\\)[^\\/\\w:.(]+:\\w+(?![\\w(])/"}]}]}` |
| GHSA-c2qf-rxjj-qqgw | semver@7.5.1 | Regular expression denial of service | `classes/range.js` `Range.parseRange` | `{on: "arg:0", type: "regex", value: "/\\s{16,}/"}` |
| GHSA-f2jv-r9rf-7988 | handlebars@4.7.6 | Prototype access | `dist/cjs/handlebars/runtime.js` `template.container.strict` | `{on: "arg:1", match: {type: "in_array", value: ["constructor", "__proto__", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]}}` |
| GHSA-f8q6-p94x-37v3 | minimatch@3.0.4 | Regular expression denial of service | `minimatch.js` `Minimatch` | `{on: "arg:0", type: "maxLength", value: 65536}` |
| GHSA-ff7x-qrg7-qggm | dot-prop@5.1.0 | Prototype pollution | `index.js` `getPathSegments` | `{on: "arg:0", type: "regex", value: "/(?:^\|[^\\\\]\\.\|^\\.)(?:__proto__\|prototype\|constructor)(?:\\.\|$)/"}` |
| GHSA-fhg7-m89q-25r3 | ua-parser-js@1.0.32 | Regular expression denial of service | `src/ua-parser.js` `fingerprint 3e29dd74` | `{on: "arg:0", type: "regex", value: "/(?:^\|\\S)\\s{64,}\\S/"}` |
| GHSA-g4rg-993r-mgx7 | shell-quote@1.7.2 | Command injection | `index.js` `exports.quote` | `{on: "arg:0.*", type: "regex", value: "/[\\[\\\\\\]^_`]:/"}` |
| GHSA-h9rv-jmmf-4pgx | serialize-javascript@2.1.0 | Cross-site scripting | `index.js` `module.exports.replacer` | `{on: "arg:1.source", type: "regex", value: "/[<>\\u2028\\u2029]/"}` |
| GHSA-hjrf-2m68-5959 | jsonwebtoken@8.5.1 | Algorithm confusion | `verify.js` `module.exports` | `{all: [{on: "arg:0", type: "regex", value: "/^[^.]*(ImFsZyI6IkhT\|bGciOiJIU\|YWxnIjoiSF)/"}, {any: [{on: "arg:1", type: "regex", value: "/-----BEGIN [A-Z ]*(PUBLIC KEY\|CERTIFICATE)-----/"}, {all: [{not: {on: "arg:1", type: "typeof", value: "function"}}, {on: "arg:2.algorithms.*", type: "regex", value: "/^(RS\|PS\|ES)/"}]}]}]}` |
| GHSA-hr2v-3952-633q | deep-extend@0.5.0 | Prototype pollution | `lib/deep-extend.js` `module.exports` | `{on: "args", type: "deniedKeys", value: ["__proto__"]}` |
| GHSA-hrpp-h998-j3pp | qs@6.10.2 | Prototype pollution | `lib/parse.js` `parseObject` | `{on: "arg:0.*", type: "regex", value: "/^\\[?__proto__\\]?$/"}` |
| GHSA-hxcc-f52p-wc94 | serialize-javascript@2.1.0 | Code injection | `index.js` `module.exports.replacer` | `{on: "arg:1", type: "regex", value: "/@__[FRDMSUI]-[0-9a-f]+-\\d+__@/"}` |
| GHSA-jf85-cpcp-j695 | lodash@4.17.11 | Prototype pollution | `lodash.js` `anon@16:2.runInContext.safeGet` | `{all: [{on: "arg:1", type: "equals", value: "constructor"}, {on: "arg:0.constructor", type: "typeof", value: ["object", "string", "number", "boolean", "bigint", "symbol", "null"]}]}` |
| GHSA-mh29-5h37-fv8m | js-yaml@4.1.0 | Prototype pollution | `` `mergeMappings` | `{on: "arg:2", type: "deniedKeys", value: ["__proto__"]}` |
| GHSA-p493-635q-r6gr | pug-code-gen@3.0.1 | Code injection | `index.js` `Compiler` | `{all: [{not: {on: "arg:1.pretty", type: "typeof", value: "string"}}, {not: {on: "arg:1.pretty", type: "regex", value: "/^\\s*$/"}}]}` |
| GHSA-p6mc-m468-83gw | lodash@4.17.11 | Prototype pollution | `lodash.js` `anon@16:2.runInContext.baseSet` | `{on: "arg:1", type: "deniedKeys", value: ["__proto__", "constructor", "prototype"]}` |
| GHSA-pch5-whg9-qr2r | netmask@2.0.0 | Improper input validation (IP address parsing) | `lib/netmask.js` `ip2long` | `{on: "arg:0", type: "regex", value: "/(?:^\|\\.)0[0-7]*[89]/"}` |
| GHSA-phwq-j96m-2c2q | ejs@3.1.6 | Template injection | `lib/ejs.js` `Template.compile` | `{any: [{on: "this.opts.outputFunctionName", type: "regex", value: "/^[0-9]\|[^0-9a-zA-Z_$]/"}, {on: "this.opts.localsName", type: "regex", value: "/^[0-9]\|[^0-9a-zA-Z_$]/"}, {on: "this.opts.destructuredLocals.*", type: "regex", value: "/^[0-9]\|[^0-9a-zA-Z_$]/"}]}` |
| GHSA-pxg6-pf52-xh8x | cookie@0.6.0 | Header attribute injection | `index.js` `serialize` | `{any: [{not: {on: "arg:0", type: "regex", value: "/^[!#$%&'*+\\-.^_`\|~0-9A-Za-z]+$/"}}, {all: [{on: "arg:2.domain", type: "truthy"}, {not: {on: "arg:2.domain", type: "regex", value: "/^[.a-z0-9-]+$/i"}}]}, {all: [{on: "arg:2.path", type: "truthy"}, {not: {on: "arg:2.path", type: "regex", value: "/^[\\u0020-\\u003A\\u003D-\\u007E]*$/"}}]}]}` |
| GHSA-qgmg-gppg-76g5 | validator@13.6.0 | Regular expression denial of service | `` `rtrim` | `{all: [{on: "arg:1", type: "absent"}, {on: "arg:0", type: "regex", value: "/(?:^\|\\S)\\s{64,}\\S/"}]}` |
| GHSA-qqgx-2p2h-9c37 | ini@1.3.5 | Prototype pollution | `ini.js` `decode` | `{any: [{on: "arg:0", type: "regex", value: "/(?:^\|[\\r\\n])[^\\S\\r\\n]*\\[(?:[^\\]\\r\\n]*\\.)?__proto__[.\\]]/"}, {on: "arg:0", type: "regex", value: "/(?:^\|[\\r\\n])[^\\S\\r\\n]*__proto__\\[\\]/"}]}` |
| GHSA-qwph-4952-7xr6 | jsonwebtoken@8.5.1 | Signature verification skipped | `verify.js` `module.exports` | `{all: [{on: "arg:0", type: "regex", value: "/^[^.]*\\.[^.]*\\.$/"}, {not: {on: "arg:2.algorithms.*", type: "equals", value: "none"}}]}` |
| GHSA-rp65-9cf3-cjxr | nth-check@2.0.0 | Regular expression denial of service | `lib/parse.js` `parse` | `{on: "arg:0", type: "regex", value: "/\\S\\s{32,}\\S/"}` |
| GHSA-vh95-rmgr-6w4m | minimist@1.2.0 | Prototype pollution | `index.js` `module.exports.setArg` | `{on: "arg:0", type: "regex", value: "/(?:^\|\\.)__proto__(?:\\.\|$)\|(?:^\|\\.)(?<!constructor\\.)constructor\\.prototype(?:\\.\|$)/"}` |
| GHSA-w9mr-4mfr-499f | ms@1.0.0 | Regular expression denial of service | `index.js` `parse` | `{on: "arg:0", type: "maxLength", value: 100}` |
| GHSA-ww39-953v-wcq6 | glob-parent@5.1.1 | Regular expression denial of service | `index.js` `module.exports` | `{all: [{on: "arg:0", type: "regex", value: "/[{[]/"}, {on: "arg:0", type: "regex", value: "/\\/{32,}/"}]}` |
| GHSA-xvch-5gv4-984h | minimist@1.2.0 | Prototype pollution | `index.js` `module.exports.setKey` | `{on: "arg:1", type: "deniedKeys", value: ["__proto__", "constructor"]}` |

Studied and not covered:

| Advisory | Package | Why |
|---|---|---|
| GHSA-74fj-2j2h-c42q | follow-redirects | Not a probe: the fix compares the redirect target host with the original host, two values from different calls. The egress guard strips the credentials on such a redirect instead (README, "Protect credentials on outbound redirects"). |
| GHSA-r683-j2x4-v87g | node-fetch | Not a probe: the same cross-host redirect comparison, made inside the redirect handling rather than at a call boundary. Covered by the egress guard, as for follow-redirects. |
| GHSA-3v6h-hqm4-2rg6 | adm-zip | Partial: entry names can be checked, but the fix resolves them against the extraction directory, which the check cannot see when it is set elsewhere. |
| GHSA-crh6-fp67-6883 | @xmldom/xmldom | Partial: the fix checks the tree structure after insertion (multiple root elements), which an argument check sees only for direct inserts. |
| GHSA-v88g-cgmw-v5xw | ajv | Not expressible precisely: the fix requires numeric values for keywords such as maximum wherever they appear in schema position; checks can test a value at a fixed path or find keys anywhere, but not test the value of every occurrence of a key. |
| GHSA-xwcq-pm8m-c4vf | crypto-js | Configuration, not input: the fix changes the default hash and iteration count; a check can only require callers to pass them. |
| GHSA-q4v7-4rhw-9hqm | node-serialize | No upstream fix to derive a check from. |
| GHSA-2p57-rm9w-gvfp | ip | No upstream fix release to derive a check from. |

Also studied, expressible, and left out to keep the suite to 40 cases: GHSA-6rw7-vpxm-498p (qs), GHSA-6w63-h3fj-q4vw (fast-xml-parser), GHSA-72xf-g2v4-qvf3 (tough-cookie), GHSA-776f-qx25-q3cc (xml2js), GHSA-78xj-cgh5-2h22 (ip), GHSA-cqmj-92xf-r6r9 (socket.io-parser), GHSA-jr5f-v2jv-69x6 (axios), GHSA-pppg-cpfq-h7wr (jsonpath-plus), GHSA-qwcr-r2fm-qrc7 (body-parser), GHSA-wc69-rhjr-hc9g (moment).
<!-- coverage:end -->

### Framework advisories

`tests/probes/framework-advisories.test.ts` runs advisories in framework code and in the parsers frameworks
hand requests to, each on a Node server wired the way its framework runs the patched code, deployed as an
application would be: dependencies instrumented on disk by `probes instrument`, then plain `node`, with no
preload and no NODE_OPTIONS, and the guard created with default options. Every one blocks by default.

| Advisory | Package | Where the patched code runs | Probe target | Answer |
|---|---|---|---|---|
| GHSA-hrpp-h998-j3pp | qs | Query string in the `request` event (Express 4), body on the stream's `end` | `lib/parse.js` `parseObject` | 403 |
| GHSA-9wv6-86v2-598j, GHSA-rhx6-c78j-4q9w | path-to-regexp 0.1 via express 4 | Route matching in the `request` event | `lib/router/layer.js` `Layer.match` | 403, at once |
| GHSA-3h5v-q93c-6h6q | ws | `upgrade` listener | `lib/websocket-server.js` `WebSocketServer.handleUpgrade` | raw 403 (Node 22 and later answer 431 first) |
| GHSA-mp2g-9vg9-f4cg | h3 1 | Route promise chain | `readRawBody`, no file | 403 |
| GHSA-455w-c45v-86rg | fastify 4 | Content-type lookup in the `request` event | `lib/contentTypeParser.js` `ContentTypeParser.getParser` | 403 |
| GHSA-677m-j7p3-52f9 | socket.io-parser | Upgraded socket, after its request (`scope: "caller"`) | `BinaryReconstructor.takeBinaryData`, no file | connection closed |
| GHSA-72gw-mp4g-v24j | append-field via multer | Multipart body as it streams in | `appendField`, no file | 403 |
| GHSA-x8j4-g9rr-8j87 | react-router 7 | Request handler's promise chain | `matchPath`, no file (hashed chunk) | 403 |

### Next.js advisories

`tests/fixtures/probes/nextjs-advisories` holds reduced stand-ins for the `next` files where eight Next.js
security fixes land, at the published file paths and function names, and `tests/probes/nextjs-advisories.test.ts`
runs them, instrumented with `profile:nextjs`, in every Node environment the npm cases use (Next.js's Node
server does not run on edge runtimes). The rules check the input each fix rejects:

| Advisory | Fixture | Probe target | Check |
|---|---|---|---|
| GHSA-9qr9-h5gf-34mp | next@15.5.6 | `dist/compiled/next-server/app-page.runtime.prod.js` `getOutlinedModel` (`scope: caller`) | a reference path with a `__proto__`, `constructor` or `prototype` segment |
| GHSA-c4j6-fc7j-m34r | next@15.5.6 | `dist/server/lib/router-utils/proxy-request.js` `proxyRequest` | an upgrade (`arg:3` present) whose request URL is absolute |
| GHSA-8887-pcm3-cj28 | next@15.5.6 | `dist/server/image-optimizer.js` `detectContentType` | TIFF magic bytes |
| GHSA-2xp9-vwfh-vxw4 | next@15.5.6 | `dist/server/image-optimizer.js` `detectContentType` | AVIF brand at bytes 4 to 11 |
| GHSA-p293-qw3h-jr36 | next@15.5.6 | `dist/server/lib/incremental-cache/file-system-cache.js` `FileSystemCache.getFilePath` | a `..` segment or a backslash in the cache key |
| GHSA-492v-c6pp-mqqv | next@15.5.6 | `dist/server/web/utils.js` `normalizeNextQueryParam` | a query key with the `nxtP` or `nxtI` prefix |
| GHSA-f82v-jwr5-mffw | next@15.2.2 | `dist/server/lib/server-ipc/utils.js` `filterInternalHeaders` | an incoming `x-middleware-subrequest` header |
| GHSA-7gfc-8cq8-jh5f | next@14.2.14 | `dist/server/base-server.js` `Server.attachRequestMeta` | `__nextLocale` keys in the query (apps without i18n) |

In the published packages, some of these functions share their name with an export getter defined
before them in the same file, so a rule names the second (`filterInternalHeaders#2`), or uses the
function's fingerprint. `tests/probes/next-integration.test.ts` runs `next start` with the Next.js preload
on a real build when `PS_TEST_NEXT_APP` names one, and checks that a block inside Next.js is answered 403.
