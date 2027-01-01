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

An arrow has no `arguments` of its own, so an arrow that destructures a parameter would otherwise lose the
value passed before its body runs. The transform wraps it in a forwarding arrow that names each argument
and calls the original with them, and the probe passes those names:

```js
const pick = ({ id }, n = 1) => id * n;
// becomes (on the same line)
const pick = (__psa0,__psa1=void 0)=>(({ id }, n = 1) => {…probe(void 0,__psa0,n)… return (id * n);})(__psa0,__psa1);
```

A check on the first argument sees the object the caller passed; a parameter that is not destructured
passes the value the arrow uses, default applied, as everywhere else. The arrow itself is unchanged
inside the wrapper: its defaults run in the same order with the same errors, and `this`, `arguments`, `super`
and `new.target` are the enclosing ones as before. The wrapper
stands where the arrow stood, so it takes the same name, and it has the same `length` (its parameters from
the original's first default or rest on are defaulted). Once V8 optimises the caller the wrapper is
inlined and costs nothing measurable; before that, each call makes one extra call and closure. A stack
trace through such an arrow shows one more frame, at the same line. A destructured parameter still cannot
be given a new value by a patch (`0` in the descriptor): the probe runs after the destructuring.

An async arrow stays one function. A wrapper would show: an async one settles later than the promise it
awaits, and one that is not async is no `AsyncFunction`, which libraries such as `async` look for. The arrow
takes the arguments under the names itself, and destructures them in a rest pattern:

```js
const pick = async ({ id }, n = 1) => id * n;
// becomes (on the same line)
const pick = async (__psa0,__psa1=void 0,...{__psa:[{ id }, n = 1]=[__psa0,__psa1]}) => {…probe(void 0,__psa0,n)… return (id * n);};
```

The rest array never has a key `__psa`, so the default is what is read. It has the same name, `length`,
promise timing and speed as the original; only V8's text for destructuring `undefined` or `null` differs
(`Cannot read properties of undefined (reading 'id')`). One that also has a rest parameter of its own
(`async ({ id }, ...rest) => …`) has no room for the pattern: it is left without a probe and listed in
`skipped` with `reason: "async-rest"`, so a rule aimed at it is reported `unsupported`. So is one in a
package that ships TypeScript whose parameters carry types (`async ({ id }: Options) => …`), with
`reason: "async-types"`: a pattern cannot hold a type.

A `function` that destructures a parameter but binds a name `arguments` of its own (a parameter, or a
declaration in its body) has no way to see the value passed. It is left without a probe and listed in
`skipped` with `reason: "own-arguments"`, so a rule aimed at it is reported `unsupported`, naming the
function, instead of running blind.

Each instrumented file, and each bundle the build plugins write, starts with the registry stub, which
looks up one name in the scope it runs in, `globalThis`, and reads it inside a `try` (it takes `Object`
from an object literal, so a module that declares its own `Object` or `String`, as TypeBox and core-js
do, keeps working). Where `globalThis` there is a declaration not yet initialised or not an object, the
stub does nothing and those probes stay dormant. A file that declares `globalThis` itself (core-js's
modules, global-agent) gets no probes. `probes instrument` plans again, from the kept originals, the
files an earlier version wrote with another stub, and swaps in the new stub where an original is gone,
so upgrading and installing again repairs them without a clean `node_modules`.

A React Server Function (a function whose body opens with `'use server'` or `'use cache'`, or a
top-level function of a file that does) gets a probe that passes no `this`: the framework's compiler
refuses `this` and `arguments` there. Where its probe would need `arguments` (it reads `arguments`,
calls `eval`, or destructures a parameter), or an arrow wrapper (which would also export a function that
is not async), it is left without one and listed with `reason: "server-function"`. The directive stays
first in the function body or the file.

Functions of at most 120 characters with plain parameters whose body is empty or a single `return` of an
expression without calls, assignments, computed-key reads, `in`, `instanceof`, `++`/`--` or `arguments`
are left without a probe: a getter, an identity function, `a + b`. They cannot reach anything by
themselves, their callers keep their probes, and leaving them as they are keeps them small enough for V8 to
inline. The build lists them (`skipped` in the probe map, each `{ name, reason: "trivial" }`) so a rule can
target the caller instead; a rule aimed at one is reported `unsupported`, naming the function, where the
runtime reads the probe map (names carried inline come without the list, and such a rule stays
`pending`). `trivialFunctions: true` keeps a probe in them as well.

A function whose source text its own file reads is left as it was written, with every function inside
it: one the file passes to `String(fn)` or `Function.prototype.toString.call(fn)`, calls `fn.toString()`
on, puts in an untagged template (`${fn}`) or adds to a string (`"(" + fn + ")"`). The name read (`fn`, or
`obj.fn`) is resolved through the file's scopes to the binding it refers to there, and the read counts only
when that binding holds the function for good: it is written exactly once, by the function's declaration,
a variable's initialiser, an assignment (`obj.fn = function …`, with `obj` never assigned again), or a named
function expression's own name. A parameter, a catch variable, a destructured or imported name, or any other
local that only shares the name does not count, so a message such as `` `${e} failed` `` in minified code
leaves every function named `e` elsewhere in the file with its probe. A serialiser that sends its own
helpers to the client as code (seroval's promise, stream and iterator constructors) then sends the text it
wrote, with no probe in it. These are listed in `skipped` with `reason: "source-read"`, and the coverage
header counts the modules that have any (`sourceread=N`). A read the file cannot see, such as another
module calling `toString` on an export, is not found.

### Naming probes

A probe global is `$ps` + an 8-character file key + the probe's index in the file. The key is a hash of the
transform version, the file's probe ID prefix (package, version, file) and its source, so the same file
always gets the same globals: in any build order, in any process or worker, from webpack's cache, in each
environment of a Vite build, and when a framework bundles a build that already carries probes. Two copies of
the same file share their probes. Two different files that hash to the same key are detected when the second
registers; the runtime reports it through `onError` and keeps those probes off.

Each instrumented file registers itself with one call that the registry stub defines:

```js
__patchstack_probes.r("1x8k2q0a", 3, "example-decoder@2.4.0:lib/decode.js:", 0);
```

The probe names and fingerprints go in the build's probe map, `patchstack-probes.json`, written beside the
server output (version 2: `modules`, by file key, each with `prefix`, `returnProbes`, `names`,
`fingerprints` and `skipped`, the functions left without a probe as `{ name, reason }` with `reason`
`trivial`, `asm`, `source-read`, `export-form` (a function of a CommonJS export form Node reads as text), `own-arguments`, `server-function`, `async-rest` or `async-types`). The runtime finds it by looking beside the bundle and in up to six folders
above it, or takes it from `probes: { manifest }`. `narrowed: true` in it says that the build's options leave
packages without probes (`include`, `exclude`), so that `probes verify` and the self-test do not count a
chunk without them as a fault. Edge builds, the webpack loader used without its plugin
and the load-time hooks keep the names in the code instead, since there is no file to read beside them.
Browser builds get no probe map.

Probe IDs look like

```
example-decoder@2.4.0:lib/decode.js:decodeFields
view-kit@1.3.2:dist/cjs/render.js:template.body.compile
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
destructured parameters (a check sees the values passed, in an arrow through its wrapper), `new.target`, `super`, and sloppy-mode `arguments`
(read, never written). Inserted code never adds a line, so line numbers in stack traces stay the same;
bundler plugins emit source maps for the columns, naming each file relative to the output as the bundler
does for application files. A file that does not parse, that belongs to no package, or that already
carries probes is left unchanged. Hashbangs and `'use strict'` stay first in every bundle.

What does change: `Function.prototype.toString()` shows the probe of a function whose text its own file
does not read (evaluated elsewhere, the probe does nothing), and stack trace columns shift on the first
line of a function body unless source maps are applied.

## Turning it on

### Probe rules at runtime

```js
import { createProtection } from '@patchstack/connect/protect';

const protection = await createProtection({ token, probes: true });
```

With `probes: true`, probe rules delivered in the rule bundle's `probes` field are applied with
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
  promise, such a block becomes an unhandled rejection, which the runtime takes (below), also where the
  application has `unhandledRejection` listeners of its own. Under `--unhandled-rejections=strict` it is
  thrown only while the runtime's `uncaughtException` listener is the only one, and reported otherwise. A plain Node handler with no guard, which Node does not await either, keeps
  the seam's request and throws there. The same holds
  where a guard's own middleware opens the request: the one that builds the guard, or without the seam
  (`serverSeam: false`). A throw there rejects that promise, never stops the process. A timer or
  stream callback the request started, an event listener, code still running after the response went
  out, and a promise nobody awaits get a report instead, unless a framework's own dispatch runs in it
  (next point).
- Much of an Express app runs in callbacks: `express.static` looks for a file and calls `next()` from the
  file system's callback, a session store or a database-backed login from its connection's. Express calls
  every handler in a `try`, however it was reached, so a block in one answers 403 there too, on Express 4
  and 5: middleware, routes, nested routers, `router.param` callbacks and error handlers, before or after
  the guard's middleware, and without it. The same holds for a Fastify 5 route handler behind a callback
  hook (`onRequest(request, reply, done)`), and for NestJS on either. The request is known by Node's
  request object, so a connection shared by all requests, whose callbacks carry no request's context,
  changes nothing. Only while a rule can block, the runtime wraps Express's layer methods and `param`
  callbacks (a layer keeps its own handler, and tracers and express-async-errors see the layers they know), and listens to Fastify's `tracing:fastify.request.handler` channel to wrap the route's
  handler. Koa, Hono, h3 and Next.js await promises, which the point above covers.

  What still only reports, with `outsideRequest: true` (and `request`, where the callback carries the
  request's context): the callbacks a handler
  itself starts (`fs.stat(path, () => ...)`, `setTimeout`, a query with a callback), where nothing catches
  a throw; in Fastify, a hook that runs after a callback hook, and on Fastify 4 the route handler as well;
  in Connect and a plain `node:http` handler, everything after a callback. A request whose body the
  framework reads after the callback is in the request again from there, on all of them. On Bun, Express's
  handlers block up to their first `await`, and Fastify's behind a callback only report.
  `probeStatus().stats.notBlockedOutsideRequest` counts these.
- A block that still ends up as an unhandled rejection (an Express 4 async route, whose promise Express
  never looks at, or a promise the application does not await) is answered with 403 on its request. On
  Node it goes no further: from the first call a rule would block, the runtime wraps `process.emit` and
  takes the `unhandledRejection` event of a block, and only of a block, before any listener sees it. So a
  listener that ends the process, a process manager or an error tracker (Sentry adds one by default) is
  not told of blocks, however late the promise rejects (`finally { await release() }`), also where another
  library replaces `process.emit` and puts its own copy back (signal-exit, which execa loads). Every other
  rejection reaches the application's listeners or, without any, Node's `--unhandled-rejections` mode, as
  before. `--unhandled-rejections=strict` raises before that event, so under it such a block can stop the
  process: do not combine it with blocking probe rules.
- A block whose error nothing catches is contained: from each block until that turn of the event loop
  is over, an `uncaughtException` listener catches a `ProbeBlockedError`, answers its request with 403
  where one is known, counts it (`probeStatus().stats.contained`) and reports it through `onError`, once
  per rule. Any other uncaught error in that moment goes to the application's own listeners or, without
  any, ends the process with that error, raised again on the next tick rather than where it was thrown
  (so `--abort-on-uncaught-exception` reports that stack). The call the block stopped does not go on: an
  event listener stops there, for that event. The containing listener runs first, but Node calls every
  `uncaughtException` listener: an application listener that exits the process on any error still does
  so on a contained block.
- Where `async_hooks.executionAsyncResource` gives the same object everywhere (Bun, Deno) or does not
  exist, the request's continuation cannot be told apart. Under `protection.fetch(handler)` (Deno.serve,
  the Supabase Edge Runtime, Bun.serve) the wrapper awaits the handler and answers with what it returns,
  so a throw is allowed while that request is open, after an `await` too: a rejection in the handler's
  chain becomes the 403, and one that escapes it (a timer, a promise nobody awaits) is contained as above.
  Other requests being open changes nothing: a slow or abandoned one cannot turn the blocks off. A timer
  takes the context of the request that created it, so a timer shared across requests (a batcher, a pool)
  can run another request's input in the first one's context; while another request is open, such a block
  still throws, to whatever awaits that call (the request whose input it was, through the batcher's
  promise), but the request whose context it ran in is not answered 403 for it. A request whose client has
  gone away, or that has been open for 30 seconds, no longer counts as another. It holds only while the process has no `uncaughtException` or `unhandledRejection` listener of the
  application's own, which could end it; with one, and on the Node and Express paths, a throw is allowed
  only while the handler runs synchronously, and later calls are reported. Once the wrapper has answered,
  what still runs reports only. On Cloudflare Workers and Vercel Edge, where an uncaught error ends only
  the request, a throw is allowed while the request is open.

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

- `X-Patchstack-Probes: 2.15`, the rule contract version the guard reads probe rules by: a capability,
  the same on every fetch. It is sent with no instrumented code loaded too. Probe rules are part of rule
  contract 2.15, so rule delivery sends probe rules only to clients that send `X-Patchstack-Probes: 2.15`
  or later. A client rejects a rule whose pattern is outside the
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
  a rebuild. `sourceread=N` counts modules with functions left without a probe because their own file
  reads their source text (listed in the probe map with `reason: "source-read"`). `site=` names the sources that gave the site its hostnames and values (`site=bundle+vercel+local`,
  `values:bundle`, `values:local`), or `site=none`: with none, a check on `$site.hosts` is inconclusive.
  A guard created with `reportDetections: false` sends the counts and the digest without the list.
  `selftest=working|partial|not_instrumented|hooks_missing`, `stale=N`, `preloaded=N` (packages loaded before
  the guard's load-time hooks, with no probes) and `unprobed_rule_pkgs=N` (packages probe rules target that
  loaded without probes) follow the counts (and `reason=`)
  once the guard has them (see Proof that probes are in place); a reader ignores keys it does not know.
- An update the guard refuses for its request rules still applies its probe rules (validated one by one),
  its site values and its `probes_off` switch. The guard keeps them in its rule cache beside the request
  rules it kept, apart from those rules' ETag, so the next request still revalidates the kept rules.
  They hold while the same refused update is revalidated, while the service cannot be reached, and
  through a restart, including one that boots from the cache, the bundled rules or no rules during an
  outage. `probes: []` withdraws every probe rule, the last one included, even on a refused update. An
  update without a `probes` field, refused or usable, says nothing about probe rules, as a server that
  does not deliver them answers, and leaves the running ones as they are, with their refusals, the
  `probes_off` switch and the site values (a `site` the update sends wins). A usable one keeps them in
  the cache with its request rules, so a 304, an outage, a restart and the rules a guard applies as it
  loads keep them too. The first usable update that carries `probes` or `probes_off`, or a 304 that
  confirms the kept rules as current, replaces the kept probe state.
- On every path that reads the rule cache (a first boot, a 304, a refused update, an outage), the newest
  switch and probe rules the guard accepted win, whichever part of the update they came with. The probe
  rules the guard refused stay named (`rejected=` below) through a 304, an outage and a restart, and
  those refused while the guard only held its probe rules, before instrumented code loaded, are named
  once it links them.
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
  `unsupported`: the build cannot give the rule a probe here: no probe names (pass the probe map), or a
  function the probe map lists under `skipped` (the reason goes to `onError`).
  `rejected`: the rule is not valid for this version (the reason goes to `onError`).
  `restart=…` follows `active` where an active patch or configuration rule first arrived after its
  package loaded (objects built before keep their state until a restart). A rule is known by its id, and
  by whether a patch rule patches or only reports: delivered again under its id, changed or not, it keeps
  its first arrival; withdrawn and delivered again, it arrives anew. Rules the guard held as the process started and
  applied as it loaded count as there from the start. `partial=…` follows them, only
  when there are any, naming active rules that another loaded copy of their package, in range, runs
  without (block-only or older probes, no names, a function the build left without a probe, or no
  function the rule matches in the files of that copy loaded so far, or in the file the rule names), or
  that matched more than 64 functions, past which the rest run without the rule. `nonlinear=…` comes before `rejected`, only when there are any, naming the rejected rules whose pattern is outside the
  linear-time subset below: the rule needs rewriting, not a newer client.
  `advisory=…` comes last, only when a delivered rule names an advisory: each advisory, sorted, with the
  ids of its rules in delivery order, whatever their state (`advisory=ADV-0001:r1+r2,ADV-0002:r3`).
  An advisory id holds none of `:+,;=`, and rule ids are URL-encoded. The header stays within 2,048
  characters, `;truncated=1` included, which ends a header that was cut. A cut keeps whole ids and whole
  advisory groups only, and a key with whatever of its list fits: `advisory=` with no group when not even
  one fits. Being last, the advisory groups are cut first.

The coverage and the rule states change from fetch to fetch and do not choose which rules are served; the
capability does.

A guard built before any instrumented code loaded (a dependency required lazily, a worker that loads
its dependencies on first use) holds the probe rules it is sent and links them at the next refresh after
instrumented code appears (a guard that never refreshes never does). Held rules run nothing and report no
rejections. Probe rules are validated one by one, apart from the request rules: an update
whose request rules the guard refuses still applies the valid probe rules it carries, and an invalid probe
rule never holds back request rules. `setup` writes the site's probe rules into the guard's rules file
(`probes`), so a guard that has fetched nothing yet applies its configuration rules as it
loads; `setup --no-probes` and `PATCHSTACK_PROBES=0` leave them out.

`activateProbeRules` reports a rule whose package has not loaded as `uninstrumented`; `pending` means only
a rule without a file whose function may still load.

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

### Proof that probes are in place

Connect ships one file that every probe path instruments like a dependency's, whatever `include` says:
the canary `dist/probe-canary.cjs`, which the Node guard imports. As it starts, the guard calls the
canary once with an observer on its probe and logs one line, `[patchstack] probe self-test: <result>`:

- `working`: the canary as this process loaded it carries a probe, and the probe reached the probe runtime.
- `not_instrumented`: it carries none. The build or install that should add probes did not run on this
  path (no build plugin in the server bundle, no `probes instrument`, no load-time hooks).
- `hooks_missing`: it carries a probe, but the probe globals were never set up in this process.
- `partial`: working, but this hosted function's requests pass no request seam, so a block only reports
  (see Next.js in hosted functions), or the guard's load-time hooks counted packages that loaded before them and carry
  no probes, or that probe rules target and loaded without probes (see "How probes get into the
  production build"): the guard's import is not first in the entry, an ES module entry imports them
  statically, or a rule arrived after its package loaded. Also where the start entry (`node <file>`) is a
  bundle of dependency code outside node_modules (with a bundler's notes on the `node_modules` files it
  inlines, or of 128 KiB or more, unless it is plainly the app's own source and imports a dependency, with
  probes live) with no instrumented function in it, or loads a file whose notes place
  dependency functions in it and that has none, whatever its other files carry (unless the app's
  `probes instrument` step names only some packages): the canary loads from
  node_modules, so it can carry a probe while the code that serves requests carries none, as after a
  rollup or webpack build the step ran after, or a bundler run without the step. And where nothing shows
  whether it is one: no file the entry loads carries a probe or imports one of the app's dependencies, none
  of those has registered a probe, and the files are not plainly the app's own source (an entry outside a
  build's folder, under 64 KiB with what it loads, nothing minified).

The canary counts as no instrumented module, takes no probe rule, and is called once per process. It
is not run during a Next.js build or off Node.

`probes instrument` also writes `node_modules/.patchstack-probes/inventory.json`: the Connect version
that ran, each instrumented package's folder and version, and the app's direct dependencies (in a
workspace, those of the apps it instrumented for, with their folders, never the root's). In the
background after the self-test, the guard compares it with what is installed (one read of each listed
`package.json`, at most 5000) and, when packages were reinstalled at another version, removed, or added
as dependencies since (where the run covered every dependency), logs
`[patchstack] probes stale: N packages changed or added since \`probes instrument\` ran (…)`.
`protect --check --runtime` prints both lines from the started app's log, and the rule fetch's
`X-Patchstack-Probe-Coverage` header carries them as `selftest=` and `stale=` (below), with `preloaded=`
from the guard's load-time hooks (see "How probes get into the production build").

`npx @patchstack/connect probes verify [dir]` checks the built artefact before it ships, without starting
it: it reads every JavaScript file under `dir` (`.next`, `.vercel/output`, `.netlify/functions`, `dist`,
`node_modules`, or a container image's application folder), lists the packages whose files carry a probe
registration, says whether the canary carries a probe, and checks each guard's fallback rules: a
`./rules.json` or `./patchstack.rules.json` beside the file that reads it, or rules a bundler inlined. A
guard bundled to CommonJS that reads its rules through `import.meta.url` is reported, since the bundle
leaves that URL empty. It exits 1 where no dependency carries probes, the canary is in the output
without one, or a guard's rules cannot load. Where an unbundled guard imports the installed package (which
ships the load-time hooks) and the project turns them on (a `probes instrument` step in package.json, or `"probes": { "enabled": true }` in .patchstackrc.json), files without probes on disk are
expected: it prints a `!` line saying the guard adds them at load time, and `--runtime` is the proof. Run it as the last build step, and in a Dockerfile after
the final install and `probes instrument`:

```dockerfile
RUN npx --offline @patchstack/connect probes instrument --include "*,profile:advisories,profile:express"
RUN npx --offline @patchstack/connect probes verify
```

`probes verify` checks the folder it runs in. In a multi-stage image, put it in the final stage, after
that stage's install and the `probes instrument` line: in the build script (`npm run build`) it runs in
the builder stage, and passes on a `node_modules` the final stage does not ship.

`--runtime` also starts the app as `protect --check --runtime` does, and then the self-test line decides
the probes: it exits 1 unless that says `working` (`partial`, `not_instrumented`, `hooks_missing` or no
line all fail), and a `working` app whose files carry no probes on disk gets a `!` line, not a failure.
Where the line is not in the log once the app answered the check, it sends one plain request (a guard
built on its first request, such as `protectFetch`, logs it then) and waits a few seconds for it. Where it
cannot start the app at all, the result rests on the files and the exit code is the one
`protect --check --runtime` gives: `2` (could not be established) for a start script that is not
`node <file>`, `0` with a note for Next.js, whose server it never starts; start the app yourself and look
for `[patchstack] probe self-test: working` in its log. Rules that cannot load fail either way. Where the
start script runs a bundle outside node_modules (`node dist/server.cjs`) whose bundler notes name the
dependencies inside it (esbuild's `// node_modules/…` comments, webpack's module ids; minified output has
none), that bundle must carry probes too, since the server runs it and not node_modules: otherwise
`probes verify` exits 1, with or without `--runtime`. So must a bundle that inlines the guard or the
canary, unless it imports Connect and the app's dependencies from node_modules (tsup's default). The local files that entry loads (`import`, `import()`, `require` with a relative path) are read
with it, as a bundler that splits its output leaves the dependency code in chunks beside a small entry. Each
file whose notes place dependency functions in it is judged by its own probes and named where it has none,
as one built apart without the plugin has none; not where the app's `probes instrument` step or the build plugin's options (`narrowed` in the probe map) name only some packages. A file loaded only under another
`NODE_ENV` (`if (process.env.NODE_ENV === 'development') require('./preview.cjs')`) is left out: the value is the one
the start script sets, else the environment's. One behind any other condition counts, as production may load it. A bundle with no notes to read (minified or webpack production output, or a compiled executable
the start script runs, as `bun build --compile` makes) and no probes is a `?`
line: the result cannot be established, exit 2. So is an entry whose files carry no probes and import none
of the dependencies package.json lists, as a small split build without notes does: probes in node_modules
say nothing about it. That is asked only where package.json names a bundler (Vite only with `--ssr`): `tsc`
output is the app's own files, which can load their routes by a computed name. The start script's file is read behind environment
assignments and `cross-env` too (`NODE_ENV=production node dist/server.cjs`). A folder that does not
exist, or holds no JavaScript, exits 1; an archive that inflates past 256 MB is a `?` line, unread. Zip archives under `dir` (zipped functions, such as
`.netlify/functions/*.zip`) are read in memory, their JavaScript checked like files, and a rules file
zipped beside a guard counts as beside it.

Outside node_modules it also reads TypeScript sources, so a guard run under a loader (`tsx`) is checked
like a built one. A generated guard (`patchstack/guard.*`) that no file and no package script imports
fails: it never runs. A folder with no dependency code at all (no probes, no node_modules, no bundler
notes: a `tsc` output, a server build that leaves its dependencies external) gets a `?` line and exits 2
(could not be established); run `probes verify` where its node_modules is. Where the start command runs Bun or Deno (`bun <file>`,
`bun run <file>`, `bun --bun …`, `deno …`, or a deno.json `start` task), Node's load-time hooks do not
run, so only probes on disk count, and `protect --check` shows a deploy line for it that `--strict`
fails; Bun as the installer with `node` as the start command is Node. A start script that loads the hooks
itself (`node --import @patchstack/connect/probes/register`, as under Yarn Plug'n'Play) counts as the
load-time hooks, and `--runtime` starts `node -r ./.pnp.cjs …` and `yarn node …` with Yarn's runtime,
and keeps it in an inherited `NODE_OPTIONS`. `protect --check` shows the start script's bundled entry
too, once built (an Astro server build's `dist/server/entry.mjs`), as a deploy line that `--strict`
fails where it bundles dependencies without probes, or is a bundle it cannot read without any; a bundle
older than package.json fails too, with a note to rebuild, since it is what ships until then. Where
package.json's own start script runs `deno` rather than `deno task start`, the deno.json task's step
never runs: a deploy line too, until node_modules carries probes. A generated guard counts as imported where a Dockerfile, a Procfile or an `.env` file loads it
(`--require`, `--import`), and is not reported where the walk stopped at its file limit.

A passing `probes verify` shows that the probes are in the files it read. Verify the folder you deploy,
after its final install; to confirm one rule, send a request to a route that uses its package.

Supabase functions (`supabase/functions/*`) are deployed by the Supabase CLI from their own source and
imports and run on the Supabase Edge Runtime: no probe path reaches them and Connect has no guard for that
runtime. `protect` prints `Supabase functions in supabase/functions/* are not covered by dormant probes or
the request guard`, and `protect --check` shows a `!` line for each function folder.

A run of `probes instrument` under another Connect version than the one that instrumented the files
plans every instrumented file again from its kept original, so an upgrade of Connect re-instruments on
the next install or build (`reinstrumented` in the result lists the packages).

### The Node server seam

`installNodeServerSeam()` runs every `request` and `upgrade` event of Node's HTTP and HTTPS servers as a
probe request whose handler awaits what it starts, and the request stream's `data` and `end` events
inside that same request (`readable` too). A stream the request is piped into (a multipart parser) is bound
to the request too: its events, including the `finish` and `close` it emits
in a tick of its own after the body ends, run inside the request, so a `scope: "request"` rule on code that
runs in those listeners (a parser's nested-field step) blocks with 403 rather than reporting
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

### Without a guard: probes that start themselves

An application can lose its guard: the server file is written again without it, or it was never connected.
Installs and builds put back a guard `protect` connected, where they can; elsewhere the application runs without one.
Its probe rules then start themselves. Each file `probes instrument` writes, and each chunk of a Node
server bundle a build plugin writes, carries a short snippet after the registry stub. The first one to
load listens on two of Node's diagnostics channels (`net.server.socket`, `http.server.request.start`), and
at the first connection to an HTTP server of the process it loads the *starter*: one self-contained file,
`node_modules/.patchstack-probes/start.cjs`, or `patchstack-probes-start.cjs` beside the probe map of a
bundle. Until then nothing is opened, fetched, timed or logged, so a script, a CLI or a build runs as before.

The starter builds what a guard builds, for the probe rules alone: the same fetch and refresh, mode
(`PATCHSTACK_MODE=dry-run`), `probes_off` and reports. The first requests wait for the first rules, as they do behind
a guard (5 seconds at most), and one whose client left meanwhile is dropped; a block answers 403. **Request rules do not apply**: they need the guard. The app's log
says `probe rules started without a guard of this version`, the coverage header carries `start=self`, and `probes verify`
and `protect --check` say it too.

- **What it knows.** `.patchstackrc.json` and the guard's rules file may not ship, so the site UUID, the
  fallback probe rules and the read-only rules credential in that file (`_patchstack.rules_reader`) are
  written into the starter when the code is instrumented. As in a guard, `PATCHSTACK_API_KEY` in the running app's
  environment goes first and the read-only credential serves where there is none: it fetches this site's rules and reports
  detections, nothing else. No other credential is ever written. Each `probes instrument` and each build
  writes the starter again, so a credential or rules `setup` changed since are in the next one, also when no file needed
  instrumenting. With no credential at all the recorded rules apply as they were, and nothing updates them or
  switches them off from the service. With a site but no credential and no recorded rules no probe rule runs: the
  app's log says so once, and `protect --check` says a key is needed. With neither a site nor probe rules it does nothing.
- **Whose it is.** A shared `node_modules` never lends one application another's site. The running package is the
  nearest `package.json` above the main script, also under pm2, or above the working directory for a tool such as
  `next start`. The starter runs where the folder it was recorded for holds that package (a project's own `server/`,
  a workspace set up at its root), or where that folder is gone and the package has its name (an image with one
  application of a workspace). A bundle's starter runs for the package that holds the bundle. A site in the running
  project's own `.patchstackrc.json` wins over a recorded one, whose rules and credential are then left alone.
  Otherwise nothing starts, and the app's log says so once, naming both packages: `no probe rules started`.
- **After a restart.** The rules last fetched and the `probes_off` switch are kept as a guard keeps them, in
  `.patchstack/patchstack-rules.json` in the running package's own folder, so a restart while the service cannot be reached
  has them. Where that folder cannot be written nothing is kept, and the recorded rules apply until a fetch succeeds.
- **Where it is.** `node_modules/.patchstack-probes/` (also in `.output/server/node_modules` for Nitro and Nuxt),
  `.next/server/chunks/` (in `.next/standalone` too), and beside the server bundle in the output folder of a
  Vite, webpack, esbuild or tsup build. Treat it as server code, as the bundle itself: a build for a
  browser, the edge or `.output/public` never has it. Where the server's output folder looks served to
  browsers (it, or a folder above it in the project, is named `public`, `static`, `client` or `www`, or holds an
  `index.html`), the starter gets no credential and the build says so. A client build written there *later* is
  not seen: build the server into a folder of its own. webpack's cache (`.next/cache`) can hold a copy.
- **A guard always wins.** Where one is built already, nothing starts. Where a guard's module has loaded, or
  the app is a Next.js, Nuxt or Astro app that has one (it loads once the server already listens), the
  starter waits two seconds for it, and starts only if none came: where that guard fails, no probe rule
  blocks a call for those two seconds. The `configuration` and `patch` rules that guard's module held as it loaded can
  already apply and change calls meanwhile. A guard built later takes the rules over and the starter stops; that
  costs one more rule fetch.
- **It stays off** with `PATCHSTACK_PROBES=0` or `"probes": { "enabled": false }` (`protect --no-probes`), after
  `protect --remove-probes` or `probes restore`, under `NODE_ENV=test` and Node's, Vitest's and Jest's test
  runners, in a `build` or `test` package script, and in `next build`.
- **In a hosted function** (Vercel's and others whose launcher calls a compiled Next.js entry itself, so no request
  reaches a Node HTTP server) the lines the build adds to each entry load the starter before the first request, which
  waits for the rules two seconds at most. The starter is in every route's traced files. It needs
  `withPatchstackProbes` and Next.js 15.4 or later, as the request seam there does. Where the app's `instrumentation`
  file loads a guard, that guard runs inside the first request, and the starter leaves the rules to it. Where that guard
  fails, probe rules start once a first request was served, or two seconds after it came, in each function's process. Where only a route
  imports a guard, the starter does not wait, and the guard's own fetch comes on top.
- **It does not cover** functions of anything but Next.js on Vercel, Netlify, AWS Lambda and other function hosts, whose
  launchers may call the handler without a request on a Node HTTP server (connect the guard there), Next.js edge
  functions, Cloudflare Workers and other edge runtimes, Bun and Deno, HTTP/2 servers, code that runs before the
  first connection, and a bundle made from
  dependencies instrumented on disk without a Connect build plugin, where it is deployed without
  `node_modules`: add the plugin for your bundler. Instrumented ES modules on disk do not name the starter's path
  (`import.meta` breaks tools that turn them into CommonJS), so a file tracer finds it through any instrumented
  CommonJS dependency; where every traced dependency is an ES module, add
  `node_modules/.patchstack-probes/start.cjs` to the traced files. Next.js and Nitro output have it anyway.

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
      const guard = (await import("./patchstack.next")).getPatchstackProtection();
      if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) await guard;
    }
  }
  ```

  The second line creates the guard in the server's own process, where Next.js's instrumented files
  run, so probe rules apply to them. A server does not wait for its first rules fetch. A hosted function,
  which a request starts, does (2 seconds at most, then it runs on its fallback rules while the fetch is
  made again in the background), so that first request has the live rules. An `instrumentation.ts` without the
  last line, as versions before 0.6.6 wrote it, needs no change there: the build (`withPatchstackProbes`, Next.js
  15.4 or later) makes the compiled file wait in a function. There the guard this file loads and the one a
  route loads are one, so the rules are fetched once.
  `protect` writes all three for a Next.js app (see the installer row below).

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

### Next.js in hosted functions (Vercel, Netlify, AWS adapters)

A hosting platform's function has no HTTP server of its own to dispatch through: its launcher calls the
compiled entry of a route, `handler(req, res)`, itself, and each function is a process with a guard of its
own. So `withPatchstackProbes` adds a few lines to every Node entry of a production build
(`.next/server/app/**`, `.next/server/pages/**`), with webpack and Turbopack, in the step Next.js runs
after compiling (`compiler.runAfterProductionCompile`, chained after the config's own). They keep the
request and its response in an `AsyncLocalStorage` around the handler, whatever the rules, and start the probe
rules where no guard does (see "Without a guard" above). Where a probe rule matches and no probe request is
open, the runtime makes one from them. A request that came through Node's HTTP server already has one, so
`next start` and `server.js` are as before.

- Route handlers (wrapped by the guard or not), pages and server components, Server Actions, Pages Router
  pages and API routes answer a block with 403, also when the rule arrives while a function's first
  request runs, and also what Partial Prerendering renders per request.
- Once a streamed response has started, its status cannot change: the rest is cut off.
- What runs after the response (`after()`), and a page rendered at build time or in the background, only
  reports. Edge functions are left as they are.
- Before a request's handler the guard brings rules up to date that are older than the refresh interval,
  as it does for a request it screens.
- It needs Next.js 15.4 or later. On an earlier one a rule blocks in the route handlers the guard wraps
  and only reports elsewhere. The guard notices requests that reach a blocking rule with no seam around
  them on Vercel: it says so once, the self-test is `partial`, and `probeStatus().requestContext` is false.

### How probes get into the production build

Deploys often skip package.json lifecycle scripts: `npm ci --ignore-scripts`, a platform's own build or
install command (Vercel, Netlify, Railway, Render), Yarn 1 installs that change nothing, Docker stages that
copy `node_modules`, nixpacks and Replit build plans. So `protect` puts probes in through what every build
or start runs where it can: the build config for bundled apps, and, for Node servers without a bundler,
the `probes instrument` step with the guard import as the fallback where the step did not run. `protect
--check` names the mechanism in a `probes:` line, and says which scripts the probes still depend on and
what skips them.

| App shape | Mechanism | Needs a script for |
|---|---|---|
| Express, Fastify, NestJS, Hono on Node, and other Node servers with one of them or h3 among their dependencies, CommonJS entry (JS or `tsc` output) | The `probes instrument` step; where it did not run, the guard import: the generated guard's `startGuardProbeRules()` installs the load-time hooks as it loads, so `node server.js` is enough | Nothing |
| The same with an ES module entry (`"type": "module"`, `.mjs`) | As above, but the entry's static imports load before the guard | The packages the entry imports statically: the step (a deploy that skips it is a ✗, and fails `--check --strict`) |
| Koa and other Node servers it does not recognise | None: `protect` prints how to add `probes instrument` or the `--import` preload | — |
| Express with a Vite client | As Express. `patchstackProbeOriginals()` keeps the Vite dev server on the originals; where the build script also runs `vite build --ssr`, the same config builds the server, and gets `patchstackProbes()` instead | Nothing |
| A Node server bundled by esbuild from a build file the build script runs (`node ./build.mjs`) | `patchstackProbesEsbuild()`, added last to the `plugins` of the file's one build for Node; any other shape is a manual step, with the lines to add | Dependencies the bundle leaves external: the build script |
| Next.js (webpack, or Turbopack from Next.js 15 with nested rules) | `withPatchstackProbes` in next.config; where the app has none, `protect` writes a `next.config.mjs` that wraps an empty config | Next.js's own server and its external packages: the build script |
| Next.js before 16 under `next build --turbopack` without nested rules | The build script, after the build | Everything |
| Vite SSR: React Router, SvelteKit, TanStack Start | `patchstackProbes()` in vite.config | Dependencies the server build leaves external: the build script |
| Qwik City with its Express adapter | As Express, with the guard in `src/entry.express.tsx`; `patchstackProbes()` in vite.config, which the adapter's server build (`vite build -c adapters/express/vite.config.ts`) extends, for Qwik City itself, which that build bundles | Dependencies the server build leaves external: the build script |
| Angular SSR | None reaches the server: `ng build` bundles the server and its dependencies into its own output, which no step reaches and no build plugin can be added to. `probes verify` and `protect --check --strict` fail, saying so; the request guard still screens requests | — |
| Vite SPA with a server package | The server package's own mechanism; the SPA gets `patchstackProbeOriginals()` | As the server |
| Astro | `patchstackProbes()` in the `vite` key of astro.config, for the runtime Astro bundles into its server output | Dependencies the server build leaves external: the build script |
| Nuxt, Nitro | `patchstackProbesNuxt()` in nuxt.config: it also instruments the dependencies Nitro copies beside its output | Nothing |
| Cloudflare Workers (wrangler) | The `postinstall` script: wrangler bundles `node_modules` on every deploy | Everything |
| Deno | The deno.json `start` task | Everything (a start command of its own skips it) |
| Bun | The build or install script (Bun has no Node module hooks) | Everything |
| Yarn Plug'n'Play | `node --import @patchstack/connect/probes/register` in the `start` script | Everything (a platform start command of its own skips it) |

The guard's hooks go in only where the app set probes up (the step in package.json, `"probes": {
"enabled": true }` in `.patchstackrc.json`, or `PATCHSTACK_PROBES=1`) and the step did not run on the
installed dependencies (the canary `probes instrument` always instruments carries no probe): a deploy that
ran the step pays nothing for them. Three things keep them out: `PATCHSTACK_PROBES=0`, the opt-out
`protect --no-probes` and `--remove-probes` record in `.patchstackrc.json` (`"probes": { "enabled": false
}`; a later `protect` with probes, or `protect --remove`, takes it out), and a probe state held by the
guard that switches probes off (`probes_off`). They instrument the step's `--include` (read from
package.json in the working directory), else what `protect` writes for a Node server, in both cases
with `*` replaced by `profile:advisories`: the packages with advisories and the profiles of the
frameworks among the production dependencies. Planning a file parses it, and on a read-only deploy every
cold start plans again, so `*` would cost seconds and hundreds of MB on an app with a few dozen
dependencies. `PATCHSTACK_PROBES_INCLUDE` / `_EXCLUDE` or `.patchstackrc.json` override it, `*`
included. They also instrument every package the probe rules the guard holds or fetches target
(`probe.package`), as it loads from then on, unless an exclude leaves it out (Connect itself, its
compiler, `PATCHSTACK_PROBES_EXCLUDE`). They keep that list beside the plan cache (`rule-packages.json`,
rewritten only when it grows, never pruned: a package no rule targets any more stays instrumented), so
the next start instruments those packages as they load, which reaches a package loaded after the guard but
not one an ES module entry imports statically (that loads before the guard; `probes instrument` after
install covers it). Under `node --import @patchstack/connect/probes/register` the guard installs no hooks
of its own and hands those packages to the preload's hooks. A rule whose package already loaded without
probes is named once in the log (`[patchstack] probes: probe rules target N packages loaded without probes
(…)`), counted as `unprobed_rule_pkgs=N` in the probe coverage, and turns the self-test to `partial`; on
Node before 24 that count covers CommonJS packages only, since ES modules load in the off-thread loader. `protect` puts the guard's import or require first in the entry. Where the hooks would run (probes
set up, nothing instrumented on disk), `protect --check` names an entry, CommonJS or ES module, that loads
a module above the guard: a ✗ that `--strict` fails on. Type-only imports, declarations and statements that load nothing
do not count, nor do the environment loaders that stay above the guard. They cover the dependencies
loaded after the guard: in a CommonJS entry, every later `require`; in an ES module entry, Node links the
entry's static imports before the guard runs, but compiles a CommonJS package it imports after the guard,
so that package gets probes too, while a pure ES module package imported statically gets none. Once the entry has run, the guard counts the packages
that loaded before its hooks and carry no probes, by package folder (a nested copy of the same name is
another package): `preloaded=N` in the probe coverage, a line in the log
(`[patchstack] probes: N packages loaded before the guard (…) have no probes; …`), and a line in `protect
--check --runtime`. The self-test calls a canary loaded through the hooks, so it says `working` without
the step, and `partial` where any package loaded before the hooks with no probes (`protect --check
--runtime --strict` fails on `partial`); the stale-package count is skipped, since the hooks instrument
what is installed as it loads. A start with nothing cached loads the TypeScript parser and plans each
instrumented file: about 0.15 s and 80 MB for Express alone, and about 0.8 s and 115 MB for an Express
API with 40 common dependencies (mongoose, sequelize, mysql2, nodemailer, zod and others with advisories:
about 780 files). The plan cache in `node_modules/.cache/patchstack-probes/`, or in the system's temporary
folder where that cannot be written, brings later starts on the same machine down to about 0.05 s and
0.2 s. A bundle of the guard (esbuild, webpack) carries neither `probes-guard.cjs` nor `typescript`: the
hooks are a Node server's, read from beside Connect in `node_modules`. A traced function (Vercel, Netlify)
ships both, with a CommonJS or an ES module guard (about 9.4 MB, 1.8 MB zipped).

### Instrumentation

| Environment | How |
|---|---|
| Node, no build step | `node --import @patchstack/connect/probes/register app.js`, or `PATCHSTACK_PROBES=1` with `@patchstack/connect/register`. What they instrument comes from `PATCHSTACK_PROBES_INCLUDE` and `PATCHSTACK_PROBES_EXCLUDE` (comma-separated entries, as for `include` below), or the `probes` object of `.patchstackrc.json` in the working directory (`{ "probes": { "include": ["profile:nextjs"], "exclude": [], "returnProbes": false } }`); the environment wins. `PATCHSTACK_PROBES_RETURN=1` compiles return-value probes in. For Next.js, see the Next.js preload above. Node 24 and later: `module.registerHooks`. Node 22: CommonJS files (and ES modules loaded with `require()`) as Node's own loader compiles them, ES modules through an off-thread `module.register` loader. Plans (where the probes go, never code) are cached in `node_modules/.cache/patchstack-probes/plans-v<N>/` (N the transform version), one file per plan named by the hash of the file it was made for, written in the background shortly after the last new plan and at exit; a process reads only the plans of the files it loads, a cached plan is used only if it fits the file, and TypeScript is loaded only for files the cache does not have. |
| Vite, SvelteKit, Astro, Remix, TanStack Start | `patchstackProbes()` from `@patchstack/connect/probes` in `plugins`. Server and edge environments only (`client: true` to include the browser). It never changes what the build bundles by default: a dependency Vite leaves external gets its probes where it is installed, from `probes instrument` (which `protect` adds to the build or postinstall script) or the load-time hooks. With `bundleDependencies: true`, `vite build` lists the packages in `include` (by default those with published advisories, `ADVISORY_PACKAGES`) in `ssr.noExternal`, so they are bundled and get probes, unless the config sets `ssr.noExternal` itself; packages in `ssr.external` stay external. Not every dependency survives being bundled. If a build that bundled dependencies fails, the plugin says how to turn that off. Works under plain Rollup. `patchstackProbeOriginals()` adds no probes: in every environment, under `vite build` and `vite dev` (its dependency prebundling too), a dependency file `probes instrument` changed is read as the original, for an app that only runs in a browser but shares a `node_modules` another package instruments. `protect` adds it to a browser-only workspace package's Vite config (or writes a `vite.config.mjs` with only it), beside a package with a server, and `--remove-probes` in that server package takes it out again unless another package still adds probes; where Connect cannot be loaded from the package (pnpm, with no dependency on it), `protect` adds `@patchstack/connect` to its `devDependencies` (the spec the server package or the workspace root uses, else the installed version) and, on every run where Connect still does not load from it, lists a step to do by hand: run the install (`pnpm install` under pnpm) and commit the lockfile; `--remove-probes` leaves that dev dependency in place. Where another bundler builds it, that is a step to do by hand. |
| Nuxt, Nitro | `modules: [patchstackProbesNuxt()]` in the Nuxt config, or `modules: [patchstackProbesNitro()]` in the Nitro config. Adds the plugin to Nitro's own Rollup build, and the runtime plugin that runs each request as a probe request (above); presets that run outside Node get the edge target. Node presets copy their dependencies beside the output unbundled; once the build is written, the module instruments that copy on disk (`.output/server/node_modules`), as `probes instrument` would. `bundleDependencies: true` bundles them instead (`noExternals`), where the config says nothing about externals. |
| esbuild | `patchstackProbesEsbuild()` in `plugins`. Node and neutral platforms; `client: true` for `platform: 'browser'`, or `target: 'edge'` for a Worker built as a browser bundle. Put it after plugins that load files themselves: esbuild takes the first `onLoad` that answers, and this one answers for files in the `file` namespace only. |
| Bun | `Bun.build({ plugins: [patchstackProbesEsbuild()] })`: the same plugin. The banner goes through Bun's `banner` option and the probe map beside `outdir`. |
| Deno, Supabase Edge Functions | Pre-bundle with esbuild and the plugin (`target: 'edge'`, `conditions: ['deno']`, `platform: 'neutral'`); files in Deno's npm cache (`<DENO_DIR>/npm/<registry>/<name>/<version>/`) count as dependencies, as do files in a `node_modules` folder (`nodeModulesDir`). Hand `Deno.serve` the handler wrapped in `protection.fetch(handler)`, so each request runs as a probe request and a block answers 403, and deploy the bundle as the function's entry point. A Deno project run from source (a `deno.json`) with a `node_modules` folder (`nodeModulesDir` set, or a package.json beside it) takes `probes instrument` as a Node project does; its default set is every package in that folder, since Deno puts there only the npm packages the app imports. The installer scaffolds the ES module guard for it (Deno imports JSON only with an import attribute) and runs `deno run -A ./node_modules/@patchstack/connect/dist/cli.js probes instrument --best-effort` (the CLI the app installed; before it is installed, `npm:@patchstack/connect@<version>` pinned to the version running the installer) before the `start` task in deno.json, which skips what it already instrumented and never fails the start. |
| webpack | `new PatchstackProbesWebpackPlugin()` in `plugins`. Server targets only unless `client: true`. Instrumented modules are cached by webpack like any other. On webpack 4, each module carries its own stub and names. |
| Next.js | `export default withPatchstackProbes(nextConfig)`, where `nextConfig` is an object, a function of the phase (sync or async) or a promise. Server and edge builds, with webpack or Turbopack (`turbopack.rules`, on by default from Next.js 16, beside rules the config already has; on Next.js 15, where its config schema takes rules nested by condition, the same rules nested that way, leaving a file type the config already has a rule for to that rule, which the build names; `turbopack: false` to leave it out). With `bundleDependencies: true`, sets `bundlePagesRouterDependencies: true` unless the config sets it; otherwise external dependencies get probes from `probes instrument`. Lists the probe map in `outputFileTracingIncludes` so standalone output carries it. Packages in `serverExternalPackages` stay external. |
| No build plugin and no hooks (Node before 18.19, Bun or Deno running `node_modules`, Lambda zips, Docker images, unbundled serverless functions, nft-traced output) | `npx @patchstack/connect probes instrument [dir]` after install, and after any build step, rewrites the scripts of the production dependencies in `dir/node_modules` (or in `dir`, when it is a `node_modules` folder): the packages `dependencies`, `optionalDependencies` and `peerDependencies` of the package.json beside it reach, not build tools. `--all` instruments every package, `--include` the listed entries (`--include profile:nextjs` for a Next.js server). Each file carries its own stub and names, so nothing needs to load first. Running it again skips instrumented files. A file is replaced, never written through, so a hard link into pnpm's store is not changed, and it keeps its mode and owner. Every original is kept as bytes in `node_modules/.patchstack-probes/` and journalled before its file changes, so `probes restore [dir]` puts back every file byte for byte, even after an interrupted run; a lock file keeps two runs apart (one written on another machine, before a restart, or more than ten minutes ago is taken over). Files that are not valid UTF-8 are left alone. A bundler that later reads these files for the browser would carry the probes: the Vite, esbuild, webpack and Next.js plugins put the originals back in browser builds from that copy; a file that carries the transform's `instrumented` header comment and has no original there fails the browser build with a message to run `probes restore`. With any other bundler, build first. The packages the app's probe rules target (`probe.package`), read when it runs from the rules beside the guard (a `rules.json` in a `patchstack` folder, `patchstack.rules.json`) and those it cached from Patchstack (`.patchstack/patchstack-rules.json`), are instrumented whatever `--include` says, at the advisory tier, `--exclude` still applying. `--exclude`, `--return-probes`, `--dry-run`, `--no-advisory-lookup` (see the advisory list below). |
| Any of the above, from the installer | `npx @patchstack/connect protect` (and `setup`) adds dormant probes by default, choosing what needs no NODE_OPTIONS (see "How probes get into the production build" below for which mechanism each app shape gets): the plugin or module for a Vite or Nuxt config it can read, and the Vite plugin in an Astro config's `vite` key; for Next.js the config wrapper, `probes instrument` before `next build` in the build script, and the `instrumentation.ts` hook (created, or merged into an existing `register()` function); for React Router and SvelteKit also `probes instrument` before the build (React Router's runtime stays external to the server build; adapter-node's bundler copies the instrumented `@sveltejs/kit/node` into `build/handler.js`); React Router, SvelteKit and Astro also get it in `postinstall`, for a deploy that copies the build and makes a production install beside it (`npm ci --omit dev`), where no build runs; for Astro also `probes instrument` before the build (its Node adapter keeps dependencies external); for Express, Fastify, NestJS and other servers without a bundler (Hono, Koa), `probes instrument` in the build script, or in `postinstall` where there is none. The step goes before the build only where a Connect build plugin is in the config (it puts the originals back in browser bundles); anywhere else it goes after the build, with `probes restore` before the build (one already there, written by hand, is not added again), so no other bundler reads an instrumented file however often the app is built with the same `node_modules`, and a server bundled without the plugin gets probes in the packages it keeps external. A build step that bundles the server for Node is the exception: the bundle takes the files as they are when it runs, so the step goes before it, with `probes restore` straight after it where a browser build follows. That is esbuild with `--bundle --platform=node` (without `--packages=external`), `ncc build`, webpack with `--target node` or a config whose every entry has a `node` target, and rollup with a config that resolves packages for Node (`exportConditions: ['node']`) or leaves Node's built-ins external (`builtinModules`), or whose output the start script runs (with several inputs, only where `external` names Node's built-ins and none is named as browser code), with no `iife` or `umd` output and no browser resolution, and tsup with `noExternal` where every config is for Node (`platform: 'node'`, or no platform and the start script runs the output). For a webpack, rollup or such a tsup build it cannot place this way (a config it cannot find, or one that also builds for the browser), the step stays after the build and the installer says that a server bundle from it carries no probes, and how to cover it: the step before the bundler and `probes restore` after it, or, for webpack, `PatchstackProbesWebpackPlugin` in its config. Where the scaffolded generic guard has no server to go in (the build runs a client bundler such as `vite build`, and there is no server dependency, server entry, SSR adapter or functions folder), no step is added and the installer says that only this step was left out, the guard being in place. A step an earlier run added is taken out only where the scripts run nothing but a client bundler and every source was read and none serves; short of that (a `start` script that runs a server of its own), one already there is kept; a client bundle whose only server code is Supabase edge functions, which run on Deno from their own imports, gets neither the guard nor probes. What `probes instrument` covers: on a Node server whose dependencies stay in `node_modules` (Express, Fastify, NestJS, Koa, Hono with `@hono/node-server` and other servers without a bundler; SvelteKit with `@sveltejs/adapter-node`, Astro with `@astrojs/node`, React Router with its Node server), `*` (every production dependency, framework internals left out), `profile:advisories` and the framework's profile, so a dependency carries probes before an advisory for it is published; for Next.js, `profile:advisories`, `profile:nextjs`, `profile:next-externals` (the production dependencies Next.js keeps out of its server build, such as mongoose, mongodb, pg and firebase-admin, and what they load) and the packages the config lists in `serverExternalPackages`, with `*` too where the app has Pages Router routes (a `pages` or `src/pages` folder), which load their dependencies from `node_modules`, and no edge deploy target; anywhere the server may run on an edge runtime (a `wrangler` config or dependency, a Cloudflare, Vercel or Netlify adapter, Hono without its Node server), only `profile:advisories` and the framework's profile. `profile:realtime` is added where the app depends on `ws`, `socket.io`, `engine.io`, `@fastify/websocket` or `express-ws`. Under Yarn Plug'n'Play, whose zip archives `probes instrument` cannot change, a Node server whose `start` script runs `node` gets the load-time hooks there instead (`node --import @patchstack/connect/probes/register`, every production dependency, framework internals left out), the one place the installer uses them; any other start script is told how. Before Next.js 16, `next build --turbopack` keeps the step before the build only where the config wrapper's rules apply (Next.js 15 with rules nested by condition); elsewhere the step goes after the build. The steps it writes carry `--best-effort`: where `probes instrument` cannot instrument (no `node_modules`, a read-only folder, Yarn Plug'n'Play, another run holding the lock), or `probes restore` cannot put a file back or take the lock, it warns and exits 0, so neither ever fails a build or an install, and an `--include` entry this version does not know (a profile a newer installer wrote) is left out with a warning while the rest is instrumented; in a workspace package it also instruments the workspace root's `node_modules`, where the package manager hoists dependencies, and the `node_modules` of each workspace library the app needs at run time that keeps its own copies, however many links away (a folder under the workspace root that the workspace declares as one of its packages; a checkout linked from outside the workspace, with `npm link` or a `file:` path, is never changed by the app's step: run `probes instrument <its folder>` for it, and `probes restore <its folder>` before bundling). A `node_modules` several applications share (a workspace root's) is instrumented for every application whose scripts run the step there, the root's own among them, whichever builds: their production dependencies together, with what the building application's step asks for where every one of them runs the same step, and with the project's defaults where their steps differ; the packages the API's advisory lookup gives the building application get their tier. `protect --remove-probes` in one of them puts back the originals and instruments again, with the project's defaults, for those that still run the step. Builds that share a workspace root's `node_modules` must run one at a time where probes are instrumented after the build: one package's `probes restore` or `probes instrument` changes the files another package's build is reading at that moment. `--no-probes` leaves probes out; `--probes` is accepted and changes nothing. Running it again changes nothing; `protect --remove-probes` takes out what it added (the step wherever it now stands in the script, the Vite plugin, the Nuxt module, the Next.js wrapper and hook), in the app and in each workspace package, including what earlier versions wrote. A Vite app gets the plugin in the `vite.config.*` file in its own folder, the one Vite reads first. Where a file has a shape it cannot edit, there is more than one such file, or a script runs `vite` with its own config (`--config`, `-c`) or project root (`vite web`, or after a `cd`), it prints the line to add, and `setup` and `protect` list it as a step still to do by hand. |

TypeScript and JSX sources in dependencies (`.ts`, `.tsx`, `.mts`, `.cts`, `.jsx`; never `.d.ts`) are
instrumented by the build plugins, each parsed as its extension says. The load-time and on-disk paths
instrument JavaScript only.

Options common to every integration: `include` (what to instrument, below, or `'*'`), `exclude`,
`returnProbes` (`true` or a list of packages; crypto-js, minimatch, node-forge and nodemailer, `RETURN_PROBE_PACKAGES`, get them
unless it is `false`, as their fixes can only be checked on what a helper returns), `trivialFunctions`, `names` (`'inline'` or `'manifest'`) and
`manifest` (file name, or `false`), `sourceMap` (default: where the build writes source maps; esbuild, Bun and
webpack read a transformed file's map only then), and for the build plugins `cacheDir` (the plan cache they
share with the load-time hooks, `plans-v<N>/`; `false` turns it off) and `advisoryLookup` (`false` keeps to
the bundled advisory list and sends nothing; see the advisory list below). Every server target, edge included (Workers,
Next.js middleware and edge routes, Nitro's edge presets, Vite's edge environments), instruments every
server-side dependency by default: block-only sites everywhere, and patch sites (and return probes where
`RETURN_PROBE_PACKAGES` asks for them) in the packages with published advisories (`ADVISORY_PACKAGES`) and
the framework profiles (see Patch rules). So a dependency can be protected by a block rule before an
advisory for it joins the list. Browser builds are never instrumented unless `client: true`.

`edgeAllDependencies: false` in a build plugin's options, or `PATCHSTACK_PROBES_EDGE_ALL_DEPENDENCIES=0`
in the build's environment (the option wins where both are set), narrows an edge target's default set to
the packages with published advisories and the profiles of the frameworks that deploy to edge runtimes
(`EDGE_FRAMEWORK_PROFILES`: Hono, Nitro and h3, Astro, SvelteKit, React Router, TanStack Start's server
core, and `@clerk/shared`, whose route matching runs in Next.js middleware), for the smallest bundle; Node
targets are unchanged by it. A build whose edge target is inferred only from a signal that browser worker
and isomorphic builds share (webpack's `target: 'webworker'`, esbuild's `platform: 'neutral'` or a bare
`worker` condition) gets the narrow set by default; `target: 'edge'` in the plugin's options, the
`workerd` or `edge-light` condition, or `edgeAllDependencies: true` gives it every dependency. Each
block-only site costs about 22 bytes gzip in a minified bundle. Measured on a Hono Worker with zod, jose
and one database client (`@libsql/client/web` or `@neondatabase/serverless`), the default adds about 13%
gzip to the whole bundle against the narrow set (182 to 205 KB, 171 to 1,194 sites, with libSQL), and
about 17% with both clients; workerd's start to first response grows by about 2 ms (69 to 71 ms) and the
cost per request with no rules is within noise. On a Next.js 15 app the edge route grows 7.6% gzip and the
middleware 1.7%; the Node server bundle is unchanged, since it already instrumented every dependency.
Against a platform's limit on script or function size, 7-17% more gzip can matter; `edgeAllDependencies:
false` is the way back under it. Measured on minified Worker bundles of the framework alone, the framework
profiles add 7.2 KB gzip to Hono 4 (478 probe references), 4.0 KB to h3 1 (182) and 19.5 KB to React
Router 7 (988); an application's own code and dependencies come on top of the base size. `include: '*'`
instruments everything, framework internals included. Everywhere, framework internals are
left out unless `include` names them or is `'*'`: `next`, `react`, `react-dom`, `react-server-dom-webpack`,
`react-server-dom-turbopack`, `scheduler`, `@swc/helpers` and `styled-jsx` (`FRAMEWORK_PACKAGES`). They are
most of a Next.js server build and rarely where an advisory's fix lands.

An `include` or `exclude` entry is one of:

- a package name (`qs`, `@scope/name`): every script in it;
- a file pattern, a package name followed by a path inside it, where `*` matches within one path segment
  and `**` across segments: `next/dist/server/**`, `next/dist/compiled/next-server/*.prod.js`;
- a profile, `profile:<name>`, for a curated list of patterns (`PROBE_PROFILES`);
- `*`, the path's default set. So `['*', 'profile:nextjs']` adds to the default rather than replace it.
  The default set is:
  - for the build plugins (edge targets included) and the hooks, every package but framework internals;
  - for an edge target built with `edgeAllDependencies: false`, the packages with advisories and the
    edge frameworks' profiles;
  - on disk, the production dependencies.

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
| `nextjs` | `next/dist/server/**`, `next/dist/esm/server/**`, `next/dist/compiled/next-server/*.prod.js`, `next/dist/shared/lib/**`, `next/dist/esm/shared/lib/**`, `next/dist/lib/**`, `next/dist/esm/lib/**`, and `next/dist/compiled/<name>/**` for the request-path packages Next.js vendors: `path-to-regexp`, `cookie`, `@edge-runtime/cookies`, `send`, `fresh`, `content-disposition`, `bytes`, `@hapi/accept`, `ipaddr.js`, `picomatch`, `image-size`, `image-detector`, `is-animated`, `compression`, `semver`, `zod`, `ua-parser-js`, `ws`, `raw-body`, `busboy` |
| `next-externals` | on disk only: the app's production dependencies on Next.js's default `serverExternalPackages` list (read from the installed Next.js, and known to this version), with the packages they load; build, lint and test tools on that list are left out |
| `express` | `express/lib/**`, `express/index.js`, `router`, `qs`, `body-parser`, `path-to-regexp`, `send`, `serve-static`, `cookie`, `multer`, `append-field`, `busboy`, `dicer`, `proxy-addr` |
| `fastify` | `fastify/fastify.js`, `fastify/lib/**`, `find-my-way`, `fast-querystring`, `secure-json-parse`, `@fastify/static`, `@fastify/multipart`, `@fastify/busboy`, `@fastify/express`, `@fastify/reply-from`, `@fastify/formbody`, `@fastify/cookie`, `@fastify/jwt`, `fast-jwt`, `get-jwks` |
| `hono` | `hono/dist/**` |
| `nitro` | `h3`, `nitropack/dist/runtime/**`, `nitro/dist/runtime/**`, `nuxt/dist/app/**`, `nuxt/dist/core/runtime/**` |
| `astro` | `astro/dist/core/**`, `astro/dist/runtime/**`, `astro/dist/assets/**`, `astro/dist/actions/runtime/**`, `astro/dist/i18n/**`, `@astrojs/internal-helpers`, `@astrojs/node` |
| `sveltekit` | `@sveltejs/kit/src/runtime/**`, `@sveltejs/kit/src/exports/node/**` |
| `react-router` | `react-router/dist/**`, `@react-router/node`, `@react-router/express`, `@remix-run/server-runtime`, `@remix-run/node`, `@remix-run/express` |
| `realtime` | `ws`, `engine.io`, `engine.io-parser`, `socket.io`, `socket.io-parser`, `busboy`, `dicer`, `multer`, `append-field`, `@fastify/busboy` |

`profile:nextjs` is the Node server `next start` and standalone servers run (`dist/server`), its ESM build
that edge routes and middleware bundle (`dist/esm/server`), the bundled request runtimes that carry the
React server, the router and request helpers in `dist/shared/lib` and `dist/lib`, and the copies of
request-path packages Next.js vendors in `dist/compiled`, where Next.js's security fixes land; not its
build tooling, compilers or client code. A vendored copy carries its own name in probe IDs where Next.js
pins its version (`cookie@0.4.1:index.js:parse`), so a rule for that package reaches it; one whose
version Next.js does not pin keeps `next`'s name and version. On Next.js 16.5 the profile covers 1,427
files on disk (about 32,700 probes; `dist/server` and the runtimes alone are 445 files and 23,200). On a
Next.js 15.5 app instrumented on disk before a webpack build, the server output grows 12.0% gzip with it
(953 to 1,067 KB; 4.2% with `dist/server` and the runtimes alone), the edge output 13.3%, and the browser
output not at all.

**The advisory list.** The packages with advisories (`ADVISORY_PACKAGES`, bundled with each release) get
the full tier: instrumented by default on edge targets, patch sites by default, and `profile:advisories`
stands for them; `RETURN_PROBE_PACKAGES` also get return probes. The list is generated
(`npm run advisory-packages`) from the packages the release's probe rules target, kept in
`scripts/probe-rule-packages.json` (`--rules <bundle.json>` adds a rule bundle's);
`npm run advisory-packages:check` fails when that file names a package the generated list lacks. A package a framework profile covers (Express, Next.js, h3, Hono and the like) is left to that
profile. When a build holds a site credential, every
build integration (the Vite, esbuild, webpack and Next.js plugins, the Nitro and Nuxt modules) and `probes
instrument` also ask the Patchstack API which of the app's locked package versions have advisories, and
give those packages the same tier (`full`), or the tier with return probes (`return`). The list is never
smaller than the bundled one: the API's packages are added to it.

- **Credential.** The one every other command uses: `PATCHSTACK_PULSE_AUTH` or `PATCHSTACK_API_KEY`, else
  `.patchstackrc.local.json`, with the site UUID from `PATCHSTACK_SITE_UUID` or `.patchstackrc.json`. It is
  exchanged for a bearer token as the rule fetch does. The API is the one `PATCHSTACK_ENDPOINT` (or
  `endpoint` in `.patchstackrc.json`) names. Without a credential no request is made and nothing is
  said; where the exchange gives no token, the package list is not sent.
- **What is sent.** `POST /monitor/pulse/probe-advisories/<site>` with the probe contract version and the
  name and exact version of each package the lockfile records as installed from the public npm registry
  (`registry.npmjs.org` or `registry.yarnpkg.com`), deduplicated: public-registry package names and versions
  only. No source, no paths, no registry URLs or hashes, nothing else. Never sent: workspace members (an
  npm lockfile path with no `node_modules/` segment), local folders and tarballs (`file:`, `link:`,
  `workspace:`, `portal:`), git dependencies, patched packages, tarballs from any other host, packages from
  a private registry or from a scope set to one, and entries that record no source where their format
  records one. Each lockfile is read for what it records: `resolved` in `npm-shrinkwrap.json`,
  `package-lock.json` and `yarn.lock` v1; `resolution` in `pnpm-lock.yaml` (an `integrity` alone is the
  configured registry, a `tarball` names its host) and in `yarn.lock` berry (`<name>@npm:<version>`, the
  configured registry); the registry field of `bun.lock` (empty for the configured registry). The configured
  registry counts as public unless `.npmrc` (the project's, the lockfile folder's or the user's),
  `.yarnrc.yml`, `bunfig.toml` or `npm_config_registry` names another one, for every package or for the
  package's scope. `bun.lockb` is binary, and nothing is sent from it. A project installed through a
  mirror of the public registry therefore sends nothing. At most 5,000 packages and 256 KiB: production
  packages go first, then development-only ones, each by name; what is past the cap is not looked up and
  keeps the bundled tier, and the build line says how many.
- **When.** Once per project folder per process, before the first module is instrumented: one request
  per build, whatever the number of modules or bundler environments. Build processes that start the same
  lookup at once (Turbopack's loader workers) share one request through a lock file. The budget is 3
  seconds, the credential exchange included (`PATCHSTACK_PROBES_ADVISORY_TIMEOUT_MS`, 500 to 10,000);
  a refused token is renewed once within it, and nothing else is retried.
- **Cache.** `node_modules/.cache/patchstack/advisory-list-<key>.json`, keyed by a hash of the request
  body, the endpoint (which names the site) and the contract version, and written whole through a
  temporary file. It is used for the TTL the API gives (24 hours by default, 5 minutes to 7 days). Only an
  answer that fits the contract is cached; a cache file that is a link, does not parse or is larger than
  512 KiB is not read. `advisory-source-<hash>.json` maps a hash of the unparsed lockfiles, `package.json`
  and registry settings to that key, so a build whose lockfile has not changed finds a fresh answer without
  parsing it (Turbopack's loader workers each look up once). A 403, 404 or 410 is remembered for an hour in
  `advisory-refused-<key>.json`: meanwhile no request is made and no line is printed, and the build uses an
  expired answer for the same request, else the bundled list. A 5xx, a timeout or a network failure is
  never remembered. With no `node_modules`, or a read-only one, nothing is cached and the build goes on.
- **Fallback.** Any failure (no credential, no lockfile, the network, the timeout, a status other than
  200, a body that is not JSON, does not fit the contract or is larger than 256 KiB) uses the cached answer
  for the same request however old, else the bundled list. The build goes on either way, and one line
  says which (none without a credential or a lockfile, and none while a refusal is remembered):
  `advisory list from the Patchstack API`, `from the cache`, `from an expired cache entry`, or `the
  advisory list bundled with this release` with the reason. The probe map records the source in
  `advisoryList` (`api`, `cache`, `stale-cache` or `bundled`). Entries for a package or version that was
  not sent are ignored.
- **Turning it off.** `advisoryLookup: false` in a plugin's or module's options, `--no-advisory-lookup` on
  `probes instrument`, `PATCHSTACK_PROBES_ADVISORY_LOOKUP=0` or `"probes": { "advisoryLookup": false }` in
  `.patchstackrc.json` keep to the bundled list and send nothing. `PATCHSTACK_PROBES=0`, which turns
  build-time instrumentation off, sends nothing either.
- **webpack and Next.js.** With webpack the plugin looks the list up before its first run. Under Turbopack
  the loader workers look it up themselves, from the project folder Next.js runs in. Each module webpack's
  loader instruments depends on `node_modules/.cache/patchstack/advisory-list.stamp`, a hash of the list
  rewritten only when the list changes, so webpack's persistent cache (`cache: { type: 'filesystem' }`)
  rebuilds those modules when the list changes, and keeps them while it does not. Where the stamp cannot
  be written (a read-only `node_modules`), the build goes on without it.
- **Watch and dev sessions.** A watch build or dev server keeps the list it looked up when it started; a
  list that changes applies from the next build or dev start.
- **`probes instrument`.** The list is not one of the settings a run compares with the last one, so a
  build that gets the bundled list after one that got the API's does not warn. Each journal line records
  the tier its file was instrumented with; a file that now gets a higher tier (patch sites, or return
  probes) is planned again from its kept original and replaced, and the command says which packages. A
  tier only rises: a package the list drops keeps the probes it has. Where an original cannot be had, the
  file keeps its probes and the next run tries again; `probes restore` still puts back the originals byte
  for byte. Where the files were instrumented with other settings, they keep their
  probes and the warning to restore and instrument again stands.
- **Not covered.** The load-time hooks (`@patchstack/connect/probes/register`) keep to the bundled list:
  they run as the server starts, where no request is made.

The endpoint is defined in `advisory_lookup` of `src/protect/probes/probe-contract.json`. Until the API
offers it, every build uses the bundled list.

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
read as the default. Set after a guard's module has loaded (an entry that loads its `.env` below its
imports), it ends the probe rules the guard applied as it loaded as soon as the protection is built, before
the protection has its rules. On Cloudflare Workers whose `process.env` does not hold the Worker's settings, the
runtime also reads it among the environment bindings `protection.fetch(handler)` is handed, from that
request on; `process.env` wins where it holds it.

A bundle with `probes_off: true` switches every probe rule off, whatever the bundle, the local
mode or the environment says: the service's way to stop them everywhere at once. The guard says so once
in the log. It holds for a refused update, through a restart, and for the configuration rules a guard
starts as it loads. Only a later update from the service that carries probe rules without the switch
turns them back on.

A guard that falls back to its bundled rules (no cached bundle, the service unreachable) runs patch rules,
`caller` rules and `outsideRequest: "block"` rules from them in monitor mode: a rule withdrawn since the
build must not come back enforcing.

## Probe rules

Probe rules are part of the rule contract from 2.15: `rule-contract.json` publishes their schema under
`probes`, generated from [`src/protect/probes/probe-contract.json`](../src/protect/probes/probe-contract.json).
They travel in the bundle field `probes`, which a guard on an earlier contract ignores.

```json
{
  "id": "decode-proto-key",
  "kind": "probe",
  "advisory": "ADV-0001",
  "probe": { "package": "example-decoder", "versions": ">= 2.0.0, < 2.4.1", "file": "lib/decode.js", "function": "decodeFields" },
  "check": { "on": "arg:0.*", "type": "regex", "value": "/^__proto__$/" },
  "action": "block",
  "mode": "block"
}
```

- `probe`: `package` (required), `versions` (npm or advisory range; a comparator with no major number,
  such as `v` or `=`, and an empty alternative beside `||` are refused rather than read as every version;
  `*` and an empty range still mean every version), `file`, `function` (the qualified name),
  `fingerprint`. At least one of `function` and `fingerprint`. A target with a `fingerprint` binds the
  functions with that fingerprint, whatever `function` says; one without binds by `function`.
- `check`: a leaf `{ on, type, value }`, `{ on, match }` with any request-engine match, or `all` / `any` /
  `not` of checks. `on` is `arg:<n>` with an optional path (`arg:1.options.depth`, `*` for every element,
  `**` once for the value there and every value under it at any depth), `args` (the parameters, or every
  argument where the function reads `arguments`), `this`, or `return`. `this` is the same object at a
  function's entry and at its return, so a check on the return value may read it too; it may not read the
  arguments. `on` may also name a value a state leaf kept, `$request.<key>` or `$instance.<key>`, or the
  request's `$request.method` or `$request.host`, with `typeof`, `absent`, `present`, `falsy`, `truthy`,
  `equals`, `notEquals`, `in`, `startsWith` and the numeric comparisons: a key nothing kept reads as
  `undefined`, and outside a request (or with no `this` for `$instance`) the leaf is inconclusive.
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
  and all their values with `*`; a regular expression's `source`; an `AbortSignal`'s `aborted` and `reason` (`this.signal.aborted` on a
  poller handed a signal; only a signal the platform made, its prototype the platform's and the state it
  keeps under symbol keys plain data, since Node's getters read that state through the value: anything
  else with that prototype is unreadable); a `Map`'s or `Set`'s `size` (and a
  `URLSearchParams`'s: its `size` is the count, not a parameter named `size`). A `URL`'s `origin`, a
  `Response`'s `url` and a `Request`'s `url` and `referrer` reach other members through a prototype (a
  URL's `host`, `pathname`, `protocol`, `href`, `hash` or `toString`, string methods, a `'-1'` key on
  `Array.prototype` or `Object.prototype`), so they are read only while each of those is as it was when the
  runtime loaded, and `origin` only on a URL whose prototype is exactly the platform's and that has no own
  property; otherwise they are unreadable. A `Request`'s or `Response`'s `bodyUsed` is unreadable. A server's
  `joinDuplicateHeaders` is honoured. Any other accessor is unreadable: a check that reaches one is
  inconclusive, never "absent" or "falsy". So a rule on a framework's own getters (Express 5's
  `req.query` and `req.path`, Fastify's `request.headers`) never blocks: target the Node request's
  fields, or the function the framework hands the value to. The
  budget (100,000 steps) is per evaluation: every leaf of a check reads from the same budget, and what
  the leaves read is paid for once. The leaves that read the same target (the same argument and path)
  share one walk of it: each value reached is offered to every leaf not decided yet, the regex leaves on
  the same text scan it once with their patterns joined, and at `**` the leaves that read a whole value
  (`maxDepth`, `maxNodes`, `maxBytes`) and denied keys are read in the same pass. The walk goes on
  until every leaf on the target is decided, so the target is walked once in an evaluation, whichever
  leaf asked first. The conditions of an `all` or `any` that keep no state run in an order of their own:
  those that read one value, then those that read a level (`*`), then those that walk (`**`), equal ones
  by their text, so a rule answers the same, at the same cost, in whatever order it lists them, also
  when the budget runs out on one of several targets. A `countMatches` pays a step for 256 matches, as
  for 256 characters. A long string, a list written out as text, and binary
  data decoded as text are paid for once in an evaluation however many leaves read them. Every walk (`arg:0`, `*`, `**`, totals and counts alike)
  charges it the same way, by the size of what it reads rather than its shape: each value read costs one
  node, once, whatever it is (a list item, an object key with its value, a `Map` or `Set` entry, a
  property on a path), and a step buys 160 nodes, so an evaluation reads 16 million values; a container costs
  nothing more to walk than the value it is. Text costs by the characters a leaf reads, a step per 256:
  a scan (`regex`, a match type, a path, a search) reads all of it, and a prefix or an equality only the
  characters it compares (`startsWith` reads as many as its prefix has, of a value of any length). A
  check reads 25.6 million characters, a 10 MiB body's text twice over. A leaf keeps its answer, for the
  evaluation, for each string of 4,096 characters or more and each object that cost it 64 nodes or more,
  so a value reached again through another reference costs only that node (an object fanned out by `*`
  is walked once); `deniedKeys` under `**` and `maxBytes` do the same for long strings. JSON spends at
  least two bytes on every value it holds, so a 10 MiB body holds at most about 5.3 million: bodies up
  to that size (numbers, strings, small objects, coordinate pairs, rows, deep nesting, wide objects) are
  read to the end under every check, with one, three, ten or 32 leaves, at `arg:0` and at `arg:0.**`. What
  reaches the bound is what no body a server accepts parses to: tens of millions of values, more distinct
  text than a body holds, or a list of shared text read as one text.
  Text leaves (`regex`, the
  match types, `startsWith`) read a value as text, whatever its length: an array as
  `String()` joins it (an array inside one written the same way, 32 deep at most; any other object as
  `[object Object]`), and binary data (a Buffer, typed array or ArrayBuffer) as UTF-8 text, the text a
  target that converts its argument sees. Text has no length limit of its own. A check that runs out of
  budget or stops at a bound on its input (more text than any body holds, a value nested
  or listed past a limit) is **inconclusive**, reported (`inconclusive: true`), and a block rule blocks on it
  unless it says `inconclusive: "report"`: input past a bound is what a padded request sends. One that meets a value it cannot read is inconclusive and only
  reported, unless the rule says `inconclusive: "block"` (below). `all`, `any` and `not` follow three-valued logic, so a definite answer from one branch still
  decides where it can.
- `inherited` (no value, or `{"functions": true}`) holds where the last key of `on` is not an own property of the object before
  it, but is found as data (not a function, not `undefined`) on `Object.prototype` (the end of the
  object's prototype chain), `Array.prototype` or `Function.prototype`: what a polluted prototype gives a
  read like `settings.relay`. An absent key, an own one, defaults inherited from another object
  (`Object.create(defaults)`), and a class's methods and getters do not hold; a proxy on the way leaves
  it inconclusive. `{any: [{on: "arg:0.relay", type:
  "inherited"}, {on: "arg:0.endpoint", type: "inherited"}]}` on a function that reads an options object
  blocks a call whose options a polluted prototype filled in. With `value: {"functions": true}` a
  function there holds too (a polluted `handler` or `beforeSend`), except one the prototype had
  when the runtime loaded (`toString`, `push`), compared by identity, so a built-in replaced later holds.
  Pollution that happened before Connect loaded is part of what it takes as built in.
- `$addedKeys.Object` and `$addedKeys.Array` as `on` are the own enumerable string keys `Object.prototype`
  (`Array.prototype`) has and did not have when the runtime loaded: the keys a polluted prototype gives
  every object, which code that copies inherited keys (a `for…in` merge) takes as its
  own. They are listed, never read, so no getter runs, a step of budget each; a leaf on them is a `count`,
  with a `where` on `item` (each key): `{on: "$addedKeys.Object", type: "count", value: 0, where: {on:
  "item", type: "regex", value: "/[()=,{}\\[\\]\\/\\s]/"}}` on a query builder that turns option keys
  into column names holds once a key that is not a name has been added. A prototype with more than
  1,024 enumerable keys, or a list the budget cannot finish, leaves the leaf inconclusive. A key a
  polyfill or another library legitimately adds to the prototype after the runtime loaded counts too,
  enumerable keys only, so a `where` that picks out the keys that matter is recommended over a bare count.
- `noProxy` (a NO_PROXY list as `value`, or a ref such as `$env.NO_PROXY`) holds where `on`, a host,
  `host:port`, origin or URL, is one the list sends direct, read in one canonical form: names
  compared lowercase, without a trailing dot or brackets, IDN as punycode, IPv6 in canonical form and an
  IPv4-mapped IPv6 address as its IPv4 address; `localhost`, `127.0.0.0/8`, `::1`, `0.0.0.0` and `::` as
  one host; `.name` and `*.name` the name and every host under it; CIDR ranges (`10.0.0.0/8`,
  `fd00::/8`); `:port` that port only; `*` every host. `hostIn` with `$env.NO_PROXY` reads the list its
  own way (below). `{all: [{on: "arg:0", type: "noProxy", ref: "$env.NO_PROXY"}, {not: {on: "arg:0",
  type: "startsWith", value: "https:"}}]}` holds for a plain-HTTP URL the list sends direct.
- `**` reads the rest of the path at the value and at each value under it, through own keys, array
  elements and `Map`/`Set` entries, each object once (a cycle is walked once), at most 64 levels down,
  every value charged to the budget; deeper or past the budget is inconclusive. A text leaf at `**` reads
  each item of a list rather than the list joined as text. `deniedKeys` and `deep_key` at `**` read every
  key under the value in one pass, at any depth, with each string and list read as a path as `deniedKeys`
  reads them. `maxDepth`, `maxNodes` and `maxBytes` at `**` read the value `**` starts from once: nothing
  under it nests deeper or totals more. `arg:0.**.original` with
  `equals "constructor"` finds a node of a template AST anywhere in it; `arg:0.**` with `count` and a
  `where` on `item.key` reads the field names at every level of a filter's `and`/`or`.
- `maxNodes` and `maxBytes` (a number) total a whole value: every value in it, each object once, counted
  as one node, or as its bytes (a string's UTF-8 bytes, binary data's bytes, 8 for anything else, plus
  each key's bytes), `Map` and `Set` entries included, and hold once the total passes the number. Every
  value is charged to the budget, so a value of more than about 16 million values is inconclusive rather
  than passed, and so is one holding a proxy or an accessor, which could hold any amount. The size of a JSON-RPC message
  made of many small values, which no one length or depth limit catches.
- `callDepth` (`on: "args"`, a number) holds where more calls of the probed function than the number are
  running in the chain of calls the call is in, this one included: the function's own frames on the
  stack, through any helpers between them and through the `async` functions awaiting it. Another
  request's calls, running at the same time, are in another chain and do not count. Read from V8's
  structured stack, read on as far as it goes, up to 4,096 frames: a longer stack, or a step budget spent
  first, stopped at a bound, so a block rule blocks; a runtime without it (or with `Error` frozen) is
  inconclusive. At most 256. A decoder's nesting limit,
  at the decoder itself.
- `calledFrom` (`on: "args"`, a function name or a list of up to 16) holds where the function that
  called the probed one has that name, as V8's stack gives it, and is in the same package (the same
  directory under the last `node_modules`, or the same file outside one). A name matches the function's
  own (a method by its own name, `add`; a private one with its `#`, `#record`), the part after the
  last `.` of the name V8 gives a function assigned to a property (`Indexer.prototype.notify = function ()
  {}` is `Indexer.notify`, `exports.parse = function () {}` is `exports.parse`: `notify`, `parse`), or the
  property it was called through. A helper many callers share, checked only where one of
  them hands it a value it built itself, a local the probe cannot otherwise reach: `{"all": [{"on":
  "args", "type": "calledFrom", "value": "#record"}, {"on": "arg:0", "type": "regex", ...}]}` on a
  pattern list's `add`. Three frames are read, a step of budget each; a runtime without V8's structured
  stack, one whose frames carry no function names (Bun), or one with `Error` frozen leaves it
  inconclusive. A caller that is itself an anonymous function, called as no property, has no name to
  match. A bundled app has every package in the one bundle file, so there the same-package test holds for
  any caller in that file; and a minified bundle renames functions, so a name taken from the published
  source does not match.
- `textDepth` (`{"open": "[{", "close": "]}", "max": n, "quotes"?: "\"", "escape"?: "\\"}`) holds where a
  string nests deeper than `max`: outside quoted strings each character of `open` goes one level down and
  each of `close` one back up; a string runs from a character of `quotes` to the same character, and
  `escape` (`""` for none) takes the next character as text inside it. It reads the text once, whatever its
  length, a step of budget per 256 characters, and stops at the first level past `max`. A parser that recurses once per level of nesting in its text.
- `lookup` on a leaf reads the value at `on` as a key, a string or number, into the collection at another
  target (no `*`): a `Map` entry, or an own data property by its string form, and applies the leaf to the
  entry (`undefined` where there is none); a collection it cannot read leaves the leaf inconclusive.
  `{on: "arg:2.f.i", lookup: "arg:0.base.refs", type: "brand", value: "ArrayBuffer"}` asks whether the value
  a decoder already built under a node's id is an `ArrayBuffer`. Not on state leaves, `callDepth`,
  `fromRequest` or `inherited`.
- `view` on a leaf reads the value as something else before the leaf compares it, then the path after the
  view's name in what it gives (`"view": "jwtHeader.alg"`). `text`: a string, or binary data (a Buffer,
  typed array, `DataView` or `ArrayBuffer`) as UTF-8 text, as `String(buffer)` gives it, so a key read
  from a file is matched like one written inline. `jwtHeader`: the header of a JWS or JWT, the text before
  the first `.`, base64url-decoded as Node decodes it (characters outside the alphabet skipped, the first
  `=` ends it) and parsed as JSON: a plain object, or `undefined`. `urlPath`: the path the
  platform's URL parser gives a request target, as a server that parses it serves it: dot segments
  resolved, backslashes as slashes, nothing decoded (`/a/../b%2F?q` is `/b%2F`); an absolute-form target by
  its own URL; `*` as `/*`. A value that is not a string reads as `undefined`; a target the parser refuses
  leaves the leaf inconclusive. Text of any length is read: binary data and a request target pay for their
  characters, a token for those up to its first `.`, and a string read as `text` is paid for by the leaf
  that reads it. On a
  request wrapper whose `url` is a getter, which a check does not run, point `on` at the Node request it
  wraps (`arg:0.runtime.node.req.url`, say): that one is the request's own data. Not with
  `read`.
- `countMatches` (`{"pattern": "/…/", "max": n}`) holds where a string holds more than `max` matches of
  the pattern, counted without overlap, one step of budget each; the pattern is in the linear-time subset
  (below), and the string is read whatever its length. `{"pattern": "/\\*\\*/", "max": 64}` limits
  globstars in a glob.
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
  says a redirect leaves the host it started from; a listed value written as a URL or origin is refused
  where URL parsing reads a host other than the one its text shows, as with an escape, a tab, a backslash,
  userinfo, fullwidth letters or an IDN (list it in punycode); an IPv6 address is compared in its canonical
  form, so `http://[0:0:0:0:0:0:0:1]` is `[::1]`, and a `*.` pattern inside a URL is read as the pattern)
  take their second value from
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
  `$env.NO_PROXY` (or `no_proxy`, `npm_config_no_proxy`) as proxy-from-env (used by many HTTP clients) reads it: entries split on commas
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
  checked. They are merged from the hostnames delivered with the rules (`site: { hosts,
  values }` in the bundle), the platform's environment as the process starts (Vercel `VERCEL_URL`,
  `VERCEL_BRANCH_URL`, `VERCEL_PROJECT_PRODUCTION_URL`; Netlify `URL`, `DEPLOY_PRIME_URL`, `DEPLOY_URL`;
  Render; Railway; Fly `<app>.fly.dev`; Cloudflare Pages; a Next.js config's Server Action
  `allowedOrigins`, which `withPatchstackProbes` passes to the server), and local configuration (the
  `siteHosts` option, `PATCHSTACK_SITE_HOSTS`, `site.hosts` in `.patchstackrc.json`; values from
  `siteValues` and `site.values`, over the delivered ones). `$request.host` is the request's `Host`; the
  first `X-Forwarded-Host` replaces it only for a request whose peer the guard's `trustedProxy` policy
  trusts (a fetch request needs `peerAddress` for that), or whose peer the Express app's `trust proxy`
  trusts. It is read only when a check asks for it. A variable that is not resolved (no hostname known, as in a sandbox, a preview or a
  test run; no request; nothing kept yet) makes the leaf **inconclusive**: reported, and blocking or
  changing a call only where the rule says `inconclusive: "block"`. `probeStatus().site` and the coverage header say which sources resolved.
- Kinds of value. `brand` tests what a value is by the platform's own checks, not its prototype chain or
  `instanceof`: `Array`, `Map`, `Set`, `WeakMap`, `WeakSet`, `Date`, `RegExp`, `Promise`, `Error`,
  `ArrayBuffer`, `SharedArrayBuffer`, `DataView`, `TypedArray` and each typed array, `Buffer`, `Function`,
  `AsyncFunction`, `GeneratorFunction`, `AsyncGeneratorFunction`, `Request`, `Response`, `Headers`, `URL`,
  `URLSearchParams`, `FormData`, `Blob`, `ReadableStream`, `KeyObject`. A Proxy is none of them, and is never read through
  a built-in accessor. `constructorName` reads the name of the nearest
  `constructor` on the prototype chain, own data only; with `brand` it tells a value that claims a type
  from one that is it. Typed arrays' `length`, `byteLength`, `byteOffset` and `buffer`, a `DataView`'s and
  an `ArrayBuffer`'s, a `Blob`'s `size` and `type`, a `KeyObject`'s `type`, `asymmetricKeyType`,
  `asymmetricKeyDetails` and `symmetricKeySize` (never key material), and a `FormData` or `Map` entry by
  name are read as built-ins. A `Blob`'s (or `File`'s) `size` and `type`, and its `brand`, are read only on
  one the platform made, as an `AbortSignal`'s are: Node keeps them under symbol keys on the value, so a
  look-alike with that prototype is unreadable and is no `Blob`. The `ReadableStream` brand is tested the same way, and since Node's
  `locked` getter also reads a field of the state object the stream keeps under a symbol key, that object
  must be no proxy, have the prototype a real stream's has, and hold that field and its siblings as own
  data; a look-alike that does not is no `ReadableStream`.
- Counting. `count` holds when more than `value` elements of an array, a typed array, a `Map`, `Set`,
  `Headers`, `URLSearchParams`, `FormData` or an object's own keys pass its `where` (every element without
  one). `where` is a check on `item`: the element, or `item.key` and `item.value` for a keyed collection or
  an object (`{on: "arg:0", type: "count", value: 2, where: {on: "item.key", type: "startsWith", value:
  "$ACTION_REF_"}}`). Each element costs budget; a count that runs out is inconclusive. `*` reads the
  values of the same collections.
- State. `calls` counts the calls that reach it, `total` sums a number, `bytes` sums the bytes each
  value carries (a Buffer, typed array, `ArrayBuffer` or `DataView` by its byte length, a string as
  UTF-8; anything else carries none), `remember` keeps a value, under
  `key`, per request (`scope: "request"`), per `this` (`scope: "instance"`, dropped with the object), or
  per object passed as an argument (`scope: "arg:<n>"`, at entry; a parser's state, so a sum runs over one
  parse; a value that is not an object keeps nothing and the leaf is inconclusive). `total` with `sum:
  "keys"` adds the number of own enumerable keys of the value (what `Object.keys` lists), a step of budget
  each and only as far as one past the limit: `{on: "arg:2", type: "total", sum: "keys", key:
  "mergedKeys", scope: "arg:0", value: 10000}` on a parser's merge step caps the keys merged in one parse
  at 10,000.
  `calls`, `total` and `bytes` hold past a `value` limit, or past a ref times its `factor` (`{on: "arg:0.length",
  type: "total", key: "out", scope: "instance", ref: "$instance.in", factor: 100}`, a ratio of two sums);
  `remember` never holds and keeps the value, a scalar only, for a later `$request.<key>` or
  `$instance.<key>`. `mark` keeps the value itself, an object by identity (held weakly, dropped with the
  object) or a scalar a list may hold, a longer string by a digest of it (its length and two 32-bit hashes,
  read and paid for in full), and never holds: up to 4,096 values per key; `marked` (with `key` and `scope`, no
  `value`, anywhere in a check) holds where the value is one a `mark` kept under that key. With nothing
  kept, `marked` does not hold only where a rule that marks under the key is applied to a probe, and is
  inconclusive otherwise, so a rule whose marking probe is not compiled in never blocks on it; a mark that
  could not be kept (past 4,096, out of budget, not reached, or its rule paused or not run)
  makes a value not found inconclusive. `{on: "return", type: "mark", key: "decoderSource", scope:
  "request"}` on a decoder's stream factory, and `{not: {on: "arg:0", type: "marked", key: "decoderSource",
  scope: "request"}}` where it consumes one, refuse a stream the decoder did not build, whatever it looks
  like. Within one check, a group with a state leaf in it runs its leaves in the order they are written
  (other groups run in an order of their own, above; `all` stops at its first leaf that does not
  hold, `any` at its first that holds); `calls`, `total`, `bytes`, `remember` and `reset` change their key
  as they are reached, so a later leaf of the same check reads the new value, but a `mark` keeps its value
  only once the whole check has been evaluated, so a `marked` leaf of the same check finds only what
  earlier calls kept. That makes a value usable once at one site: `{any: [{on: "arg:0", type: "mark",
  key: "claimed", scope: "request"}, {on: "arg:0", type: "marked", key: "claimed", scope: "request"}]}`
  lets the first call with a value through and holds for every later call with the same value (an object
  by identity, a short scalar by value), so a decoder can claim each value once. Outside a request a `mark` keeps nothing. `reset` (with `key` and `scope`, no `value`) drops what the state leaves kept under
  that key in that scope (a count, a sum, a kept value or the marks), so the next call starts again from
  nothing, and never holds: `{on: "this", type: "reset", key: "fragments", scope: "instance"}` where a
  parser finishes a message, with a `calls` count of fragments under that key where it takes one, is a
  limit per message rather than per connection. Like every state key, a `reset` key is shared by every
  rule (a `reset` clears what another rule's leaf counts under the same key and scope), and with `scope:
  "instance"` by every request using that object at the same time. `bytes` on a stream's write or transform with `scope: "instance"` counts what has
  passed through that one stream: `{on: "arg:0", type: "bytes", key: "body", scope: "instance", ref:
  "this.maxBodyLength"}` on a client's request-body write holds once a string body passes the limit in
  bytes, where the client counted UTF-16 units. A sum only grows: negative numbers are not added. Keys are shared by every rule, so
  two probes of one advisory can feed one another (`$instance.in` above); name them for the advisory. A
  state leaf counts whenever evaluation reaches it and never holds by keeping a value, so it goes only at
  the top of a check or directly in an `any` there (first, so it is always reached), never under `all`,
  `not` or a `where`, and reads one value (no `*`). Outside a request, request state is
  not kept and the leaf is inconclusive. At most 64 keys per request or object. Rules with request state
  give every request a context, even with no rule blocking.
- Came from the request. `fromRequest` holds where the value equals one of the values or field names of
  the request being served, or holds one of its strings of 8 characters or more (a URL built around a query
  parameter); field names and numbers match whole values only: `{all: [{on: "arg:0.url", type: "regex",
  value: "/^https?:\\/\\//i"}, {on: "arg:0.url", type: "fromRequest", value: ["get.target",
  "post.target"]}]}` blocks an absolute URL the request supplied and lets the application's own through.
  `value` lists request coordinates as request rules write them (`get.<name>`, `post.<path>`,
  `cookie.<name>`, `query`, `body`); without it, every query and body value counts, which matches more of
  the application's own values, so a blocking rule should name its coordinates. The build's input map says
  which inputs reach a package's calls: `fromRequestCoordinates(map, { package, api })` (from
  `@patchstack/connect/probes`) lists them, from the map's proven flows into modelled sinks and its
  dependency call links. The inputs are read when a check first asks, once per request: at most 8,388,608
  distinct values and field names, 16 MiB in all (each counting its length and one) and 32 levels deep,
  what a 10 MiB body holds, and
  anything left out for those bounds makes a check that found nothing stop at a bound, which a block rule
  blocks on. A value is looked for inside a longer one whatever their lengths. They are the query string from the request's URL, and the body a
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
- `advisory`: the id of the advisory the rule answers (a GitHub advisory id, a CVE id, or another
  advisory id): a letter or digit, then letters, digits, `.`, `_` and `-`, at most 64 characters. Optional;
  anything else is rejected with the rule. Carried on its probe events (`advisory`), in
  `probeStatus().rules`, and in the rule-state header, where the rules of one advisory (one per version
  band) are grouped under it.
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
- `inconclusive`: what a block rule does where its check cannot decide. Without it, a check that stopped
  at a bound on its input (out of budget, a value nested or listed past a limit) blocks
  as a match would, and one that could not read a value (an accessor, a proxy, an unresolved variable)
  is reported only. `report` never blocks on either; `block` blocks on both, for a rule that fails closed
  by design. A patch rule in block mode treats a patch that stopped at one of its limits the same way.
  Blocks follow `scope` and `outsideRequest`, and an inconclusive block is said once per rule in the
  application's log.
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
  for nearly every call, two patch rules that can bind one function in one phase (checks that both read
  the arguments or both the return value; the same package; files one module can match, an absent `file`
  matching any; targets that are the same or overlap, as below; ranges with a
  version in common, a prerelease counting as its release against a range that names no prerelease of that version, as in
  matching), `hostIn` against `$request.host`, and patches
  that change an object the caller holds (`in_place`) or return a fixed value, and a patch or `caller`
  block whose check only asks what kind of value it reads (`typeof`, `brand`, `constructorName`, in any
  combination: `brand: "Array"` holds on every call of a function that is always passed an array);
  `--allow-risky` turns the last three into warnings for a rule reviewed for them. Warnings: a check that walks large values,
  `outsideRequest: "block"`, a `hostIn` value written with a port number (hosts are compared without one,
  so it holds on every port), a `*.` pattern written inside a URL (list the plain pattern), a `typeof` with one type that is not under `not` (it holds where the value is
  *not* that type, which reads the other way round), and a path through a name objects usually inherit
  rather than own (`nodeType`, `tagName`, `documentElement`, `byteLength` and the like), which a check,
  reading own properties only, sees as absent, and `not` over a `*` or `**` path: it holds only where no
  element matches, so one more element that does (another header in `rawHeaders`) turns it off; read the
  one element meant (`headers.transfer-encoding`).
- `action`: `block` (default), `log` or `configuration`. `mode`: `block` (default) or `monitor`. A rule
  blocks only when its action is `block`, its mode is `block`, protection runs in block mode, and the call
  happens inside a request. A `configuration` rule targets a function that receives the application's own
  settings (a proxy's trusted ranges, a key a token library is given): a match is reported as an unsafe
  configuration (`unsafeConfiguration: true` on the event, category `probe-configuration` on the
  detection, `stats.unsafeConfiguration`), said once per rule and function in the application's log, never
  blocks, and is never counted or reported as a call that went unblocked outside a request. It sees a
  setting that reaches its target while probe rules are active: one read per request or per token, or
  applied after the guard has its rules. A setting applied once at startup before that, such as an
  Express `trust proxy` set as the app starts, is seen where the guard holds the rule as its module
  loads: the installed guards apply at once (`startGuardProbeRules`, given the options they build their
  protection with) the `configuration` rules their protection holds before it reaches the rules source, to
  report only. Those are the rules last fetched for the same site or token
  (`.patchstack/patchstack-rules.json`, read and checked by the rule store's own code; a cache fetched for
  another site, or for none, is not read), with the newest probe state accepted since over them, so a
  `probes_off` switch holds through a restart without the network; else those of the bundled `rules.json`.
  The site's hostnames and values kept with those rules, the platform's and the local ones are set before
  any of them applies, so `$site.hosts` and `$site.<name>` resolve from the first call. `patch` rules held
  there start at once too: from the fetched rules in each rule's own mode, from the bundled `rules.json`
  only reporting until the protection fetches (a rule withdrawn since must not change calls on a cold
  start; a guard with no site or token holds its bundled rules as its protection does, in each rule's own
  mode), and only reporting wherever the guard runs in dry-run (`PATCHSTACK_MODE=dry-run`), so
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
- Positional names: an unnamed function is named by its place in the file (`anon@210:7.resolve`), which
  any rebuild or release moves. `probes lint` and the runtime warn about a target named that way without
  a `fingerprint`; add the fingerprint, which `findProbes()` and the probe map give. With one, the runtime
  matches a target by its fingerprint alone, whatever its name, so the rule follows the function to where
  a later release puts it or whatever a later release names it.
- Two targets compare as the runtime binds them: where both give a `fingerprint`, equal fingerprints are
  the same target whatever the names, and different ones are disjoint; where neither does, the names
  decide the same way; where only one does, they overlap (they meet where the named function has that
  fingerprint). Two patch rules on targets that are the same or overlap are a `probes lint` error; giving
  both a fingerprint keeps apart targets that would only overlap. `probe-target-overlap.json`, generated
  beside `rule-contract.json` by `npm run rule-contract` (and checked by `rule-contract:check`), holds
  cases of this comparison for other implementations to vendor and check theirs against.
- Probe events in the application's log: `PATCHSTACK_PROBES_LOG=1` (or `probes: { log: true }`) writes one
  line per probe event, what the rule did, to which function and in which request (`[patchstack] probe
  rule R blocked view-kit@1.3.2:dist/cjs/render.js:Filter.lookup in POST /render`), at most 60
  lines a minute, for an installed guard whose options cannot be changed.
- A blocked call throws `ProbeBlockedError` with the message `Blocked by Patchstack` and status 403. The rule
  ID and probe are on non-enumerable fields, so an application that serialises the error does not reveal
  its dependencies, and its stack is the message alone, with no frames: a development error page that
  prints it (Express's, with `NODE_ENV` unset) shows no package name or path.

### Generic class rules

A class rule makes one check for a class of input at the calls of every package where that input does
harm, whatever advisory a version has. The package ships no catalogue of those calls: rule delivery sends
class rules as ordinary probe rules, each with `class` set. `classProbeRules(catalogue, { classes, mode })`
from `@patchstack/connect/probes` expands a catalogue the caller supplies (classes, each with its sinks: a
package, a function or fingerprint, a version range, the argument and the form of the input there) into
such rules, one per sink, in monitor mode unless `mode: "block"`; `classCheck(sink)` gives the check for
one sink.

| Class | Form | Check |
|---|---|---|
| `prototype-pollution` | `object`, `path` | `__proto__`, or `prototype` under `constructor`, as keys anywhere in the merged source or as segments of the property path (a dotted string, brackets or a list of keys). `constructor` or `prototype` alone is an ordinary field name. |
| `shell-metacharacters` | `command` | A request input with shell syntax (`;`, `&`, `\|`, a backtick, `$`, `<`, `>`, a line break) that reached the command. A value the application quoted correctly (`'Total $20'`) holds too: keep this class in monitor mode unless the application never passes request text to a shell. |
| `path-traversal-write` | `file` | A request input with a `..` segment that reached the path written to. |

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
  "id": "relay-connection-header",
  "probe": { "package": "example-relay", "versions": "< 2.4.0", "function": "relayHeaders" },
  "check": { "on": "arg:0.connection", "type": "present" },
  "action": "patch",
  "mode": "block",
  "patch": [{ "op": "delete", "at": "arg:0", "keys": ["connection"], "keys_from": "arg:0.connection" }]
}
```

| op | does | fields |
|---|---|---|
| `delete` | removes own keys of the object at `at`; `keys_from` names a field holding a comma list of more (matched without case). On a fetch `Headers` (in place), removes the entries so named | `keys`, `keys_from` |
| `append` | adds an entry `name` to the fetch `Headers` at `at` (in place), with a `value` or the string at `from` (a header value: tab, printable ASCII and bytes 0x80-0xFF only, no space at either end, at most 1,024 characters; checked when the rule is applied and again on each call) | `name`, `value`, `from` |
| `set` | writes a JSON `value`, another value of the call (`from`, e.g. `arg:0.buffer`), or a generated one (`generator`: `undefined`, `random_hex` with `length`; `random_words`, signed 32-bit words, and `random_bytes`, from the platform's secure random source, with `length` up to 4096 or, without one, as many as the array or binary value replaced, a Buffer for a Buffer) | `if_absent`, `type` |
| `rename` | moves an own key: `from` and `to` are keys of the object at `at`, not paths | `from`, `to` |
| `copy` | replaces the plain object at `at` with a shallow copy, so what the function then writes into it stays out of an object the caller shares with other calls (`{ ...opts.headers }`). Own enumerable string keys, read as data: an accessor or a proxy fails the patch. A copy of an object without a prototype (`Object.create(null)`) has none either | |
| `merge` | replaces the plain object at `at` with a new one holding its own keys and those of the plain object at `from`: keys already at `at` win (`{ ...from, ...at }`), or with `keep: "from"` the other side's do (`{ ...at, ...from }`). Absent at `at`, the result is a copy of `from`; nothing at `from` leaves it as it is. Several in a row merge three objects in a fixed order. The new object has no prototype where the one at `at` (or, absent there, at `from`) has none | `from`, `keep` |
| `filter` | replaces the array at `at` with a new one without the elements `where` holds for: a check on `item`, as a `count`'s `where`, which may read the call's other values too (`arg:2`), `$env` and `$now`; not the return value in a patch made before the body runs, and none of what only a rule's check is given (`fromRequest`, `marked`, a state leaf, a `$request`, `$instance` or `$site` value), refused when the rule is applied. Elements are read as data (an accessor fails the patch), up to 65,536; an element the check cannot decide fails the patch, so nothing is kept or dropped on a guess. Holes are skipped, as `Array.prototype.filter` skips them | `where` |
| `rewrite` | a string through `steps`: `lower`, `upper`, `trim`, `percent_decode`, `percent_encode`, `strip` (`pattern`), `collapse` (`char`), `cut_at` (`char`), `truncate` (`length`), `replace` (`pattern`, `with`: a literal with `$1`-`$9`, and `$$` for a `$`) | `steps` |
| `clamp` | a number into `min`/`max` or through a bit `mask`; a string or array to `max_length` | |
| `coerce` | an exact conversion `to` `string`, `number` (a decimal string), `boolean` (`"true"`/`"false"`/`"1"`/`"0"`), `bytes` (an array of byte values) | `to` |
| `return` | skips the body and returns a `value`, `from` or `generator` (an `async` function returns it as a promise); or, with `call: "arg:<n>"`, what that argument returns, called once with no arguments and no `this` after the checks, as a middleware's fixed version does with `return next()`. The argument must be a function, or the patch does not apply and the call runs as it is; what it throws, the function throws, and the probes it reaches run | |
| `callback_error` | skips the body and calls the function's own callback (`callback: "arg:1"`) with an error (`code`, `message`), on a later tick; what the callback throws is reported, not thrown | |

- At most four operations, applied in order; `return` and `callback_error` come last. `at` is `arg:<n>`,
  `this` or `return` with a property path (no `*` or `**`, never `__proto__`, `constructor` or `prototype`).
  `this` itself is never replaced: at bare `this` only `delete` and `rename` apply.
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
  cannot be made (a type that does not match, a parameter the site cannot reassign) is reported with
  `patchError` and the call runs unchanged. One that stopped at one of its limits on the input (too many
  keys to copy, text too long, a spent budget) is reported too, and in block mode blocks the call where a
  block rule would (unless the rule says `inconclusive: "report"`), so padding the input never leaves the
  call unpatched; where a block cannot throw (a stream listener, a timer) it is reported and the call runs.
- **Monitor mode** works the patch out and reports it (`changes`: each operation with the value before
  and after, summarised to 64 characters; a value is hidden where its field or its source is named like a
  secret, or its text carries a named credential, a bearer credential or a JSON Web Token), and changes
  nothing.
  `mode: "block"` makes the change, under the protection's block mode; a dry-run guard only reports.
- **A fetch `Headers`** (the platform's own: its prototype chain reaches `Headers.prototype` with no proxy
  on the way, then its `has` runs on it, so a look-alike or a proxy is not one, and no proxy is asked)
  changes in place only, through `Headers.prototype.delete` and `append` as they were when the runtime
  loaded, never a method an application put there later. Names go without case; `keys_from` takes the
  header names in a comma list (a `Connection` value) and skips anything that is not one. A `Headers` the
  platform keeps immutable (a fetched response's) fails the patch before anything changes. At commit
  every `Headers` change is made first on a new, empty `Headers` of the patch's own: one the platform
  refuses fails the patch, reported, and none of its changes is made.
- With a check on the return value (return probes compiled in), every operation targets the return value.
- The first patch rule that applies to a call decides it; others matching the same call report
  `patchError`. A blocking rule matching the same call still throws. Patches apply inside and outside
  requests, and on edge runtimes.
- A package instrumented before patch rules (an earlier build, or files left on disk by an earlier
  `probes instrument`) reports the rule as unsupported until it is instrumented again.
- Events: `action: "patch"`, `patched`, `changes`, `patchError`; detections in category `probe-patch`;
  `stats.patched` and `stats.patchFailed`. Rule delivery sends patch rules only to clients that claim
  `2.15` or later.

`tests/probes/patch-cases.test.ts` reproduces, for each patch operation, the behaviour of a fixed
function from mock versions of a vulnerable and a fixed function.

## Limits

- An instrumented file carries one header comment, not a way back to its original: a browser build that
  reads an instrumented dependency whose stored original is gone (`.patchstack-probes` deleted, or
  `node_modules` copied without it) fails and asks for `npx @patchstack/connect probes restore` or a
  reinstall. A concurrent `probes instrument` that rewrites a file between the build reading it and
  checking the disk fails that browser build too; run it again.
- Several protections in one process share one site and proxy trust: those of the protection linked last.
- A rule changed in place under the same id (a new target, check or patch) is not reported as needing a
  restart; withdraw it and deliver it again, or restart. A rule active on some copies of its package only,
  or aimed at a function the build left without a probe, gets a fixed reason (see the probe map for which
  functions have none).
- In a workspace, the shared root `node_modules` is instrumented for the root and every member with the
  probes step together: with the building app's settings where they all run the same step, with the
  project defaults where they differ. A workspace library's own `node_modules` is instrumented by the app
  that built last and is not reconciled across apps.
- The advisory list is looked up once per build process: a change applies at the next fresh build or dev
  start (Turbopack's persistent cache may keep modules transformed under the older list until it is
  cleared). A file's tier only rises: a package dropped from the list keeps its patch sites and return
  probes until `probes restore`; a file whose stored original is missing stays at its lower tier and
  each later run tries again.
- The installer wires the conventional Vite configs (`vite.config.*` in the app folder) only. A `vite`
  script that names its own config (`--config`, `-c`) or project root, or runs after a `cd`, is left as a
  manual step; one whose `--config` names the conventional config Vite reads anyway is not.
- Code a build writes outside `node_modules` is not instrumented by the build plugins or `probes
  instrument`. Two such places matter: SvelteKit adapter-node's `build/handler.js`, which bundles
  `@sveltejs/kit/node` from `node_modules`, so `probes instrument` before the build reaches it (the
  installer does that); and Nuxt's build-generated route-rule matcher (`#build/route-rules.mjs`), which
  no rule needs: `getRouteRules` in `nuxt/dist/app`, which calls it, is in `profile:nitro`.
- The Next.js seam is tested under `next start`, the standalone `server.js`, and by calling the entries of
  a `vercel build` output the way Vercel's launchers do. For Netlify and OpenNext on AWS it is tested with
  Next.js's server given those adapters' own request and response classes, not on the platforms.
- `probes instrument` from `postinstall` does not run where installs skip scripts (`npm ci
  --ignore-scripts`); put it in the build script there. Where Connect is only a devDependency, a
  production install (`npm ci --omit=dev`) has no `patchstack-connect` to run: the postinstall the
  installer writes says so and goes on, and `protect` warns about it. `probes instrument` records the
  settings it ran with; files it instrumented earlier with other settings keep their probes until
  `probes restore`, and it says so.
- `npm install <pkg>` installs that package without running the app's own `postinstall`, so a package
  added that way carries no probes until the next full install or a build that runs `probes instrument`.
  The service lists its rules as uninstrumented until then.
- Yarn 1 runs lifecycle scripts only on an install that changes something: after `yarn install` reports
  "Already up-to-date", `postinstall` has not run. `node_modules` keeps the probes an earlier install
  gave it, but a `node_modules` put in place without an install (a restored cache, a copied folder)
  carries none until `npx @patchstack/connect probes instrument` runs. `protect --check` says so under
  Yarn 1.
- `protect --check` reads the hosting configs in the app's folder and the workspace root (`vercel.json`,
  `netlify.toml`, `wrangler.toml`, `railway.json`/`railway.toml`, `render.yaml`, `.replit`, Dockerfiles,
  `.npmrc`) and names each that skips the step `protect` wrote: a build command that calls the framework
  directly instead of the package's build script, or an install with `--ignore-scripts`. A setting made
  only in a host's dashboard is not in the repository, and is not checked. Where a Connect build plugin
  or the load-time hooks add the probes, a config that skips the script is a note (`!`), not a failure.
- A Docker image runs with the `node_modules` of its final stage, which that stage installs itself
  (often `npm ci --omit=dev`, with or without `--ignore-scripts`) or copies from an earlier stage: no
  package.json step of the app runs on those files. `protect` adds one line after the final stage's last
  install (or `COPY` of `node_modules`) in each Dockerfile in the app's folder and two levels below it:

  ```dockerfile
  # Added by @patchstack/connect: instruments the installed dependencies for dormant probes.
  RUN npx --offline @patchstack/connect probes instrument --include "*,profile:advisories,profile:express" --best-effort
  ```

  with the `--include` it wrote in package.json. A second run adds nothing, `--remove-probes` takes both
  lines out, and `protect --check` names a final stage without the line, with the line to add. That
  stage needs `@patchstack/connect` among the dependencies it installs (not only a devDependency).
- `wrangler deploy` bundles `node_modules` as they are, and a Worker has no load-time hooks: a deploy
  from a folder whose `node_modules` were never instrumented ships no probes. For a Worker (a wrangler
  config with `main`), `protect` puts `npx --offline @patchstack/connect probes instrument --include '…'
  --best-effort` in front of wrangler's build command (`[build] command` in wrangler.toml, `build.command`
  in wrangler.json/jsonc), or makes it the command where there is none: wrangler runs it before every
  deploy. A second run adds nothing, and `--remove-probes` takes it out. `protect --check --strict` fails
  a Worker whose build command has no such step while `node_modules` carries no probes. Where an
  environment has a build of its own (`[env.production.build]`) or the build runs in another folder
  (`[build] cwd`), the step in the top-level command says nothing about that deploy: `--check` marks it
  `?`. A wrangler config that links to a file outside the project is not edited; `protect` says what to
  add.
- `protect --check` exits 0 once the guard is wired, whatever the probe lines say. `protect --check
  --strict` also exits 1 where a hosting config or a Docker final stage starts the app without probes
  (the `✗` lines of the probes section), and 2 where whether a deploy ships them cannot be told from the
  repository (its `?` lines): use it in CI, or after `protect` in an agent's loop. A Docker final stage
  is judged by where its `node_modules` come from, following a copy to the stage that installed them;
  `protect` puts its line after the stage's last build, so a browser build there reads the original
  files, and leaves a stage with no shell or npx (distroless, Bun, scratch) to a step by hand.
- Without the Node server seam, Express 4 answers a block in a sync route and only reports one after an
  `await`: serverless adapters such as `serverless-http`, which never go through Node's HTTP server, are
  in this case. Express 5
  blocks in both. A plain
  API Gateway or Function URL handler has no request the guard can answer, so a block there only
  reports: serve it through `fetch(handler)` (Hono's `handle()`, say) or Express 5.
- Several rules on one function each walk its arguments: one walk serves the leaves of a rule, and rules
  with the same check, but not rules whose checks differ, so a call's cost grows with the number of such
  rules that read a large value.
- In a request, an object a check that reads only that argument has passed is not walked again by that
  rule, so a recursive function handed the same object on every call (a deep merge) costs one walk. A key
  added to that object later in the same request is seen from the next request on. An `inherited` leaf reads the
  prototypes rather than the argument: an entry of a top-level `any` that holds one runs on every call,
  and a check that holds one anywhere else is not memoised.
- Koa and plain `node:http` read the request body themselves. The generic guard's `patchstackKoa`, after
  the body parser, screens the body the parser kept or parsed (koa-bodyparser, @koa/bodyparser, koa-body),
  not uploaded files, and not the response;
  `patchstackHeadersMiddleware` around a plain `node:http` handler applies no rule on the body.
- The transform leaves some code as it is: an asm.js module (`"use asm"`) and the functions in it, a
  file that already uses one of the names a probe declares (`__psr`, `__psf`, `__psv`), and, for an
  entry that names a package, that package's own `test`, `tests`, `__tests__`, `spec`, `example`,
  `examples`, `bench`, `benchmark`, `coverage` and `docs` folders (a file pattern can still name them).

- Code that is not bundled, loaded through the hooks or instrumented on disk gets no probes: packages a
  config keeps external (`ssr.external`, `serverExternalPackages`), or packages loaded before the hooks are
  installed.
- `probes verify` and the self-test cannot tell a minified server build that leaves every package in
  `node_modules` from one that holds some packages without probes and imports the others: neither has notes
  of what is in it, and both import a dependency. Such a build passes on the probes in `node_modules`. Give a
  build that bundles packages the build plugin, or run `probes instrument` before it.
- A blocked call throws. In an async function that is a rejected promise; in a generator it surfaces on the
  first `next()`, not at the call.
- Blocking needs a request context. Without `AsyncLocalStorage` (it is global on Workers with Node
  compatibility and on Next.js edge) rules only report, and `probeStatus().requestContext` says so. It says so too in a hosted function whose
  requests reach a blocking rule with no seam around them.
- Next.js on Cloudflare through OpenNext: a probe rule blocks in the route handlers the guard wraps. Pages
  and server actions render after the proxy has handed the request on, outside a request a rule could
  answer, so a match there is reported and the call goes on. `protect` and `protect --check` say so.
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
  A worker thread the application starts gets load-time probes on Node 24 and later only; before that,
  instrument its dependencies with a build plugin or `probes instrument`.
- Probe rules apply in the thread whose guard applied them. Each worker thread has a probe registry of its
  own: instrumented code a worker loads takes probe rules only from a guard that runs in that worker
  (import the guard in the worker's entry as well), and the rule states a guard reports
  (`X-Patchstack-Probe-Rules`, `probeStatus()`) are its own thread's. A rule `active` in the main thread
  says nothing of a copy of the package that only a worker runs.
- `Bun.build` with no `target` builds for the browser, as Bun does, and the plugin adds no probes there:
  give a server build `target: 'node'` or `'bun'`.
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

Instrumenting every production dependency (`*`, the default for Node servers) is what lets a rule for a
newly published advisory apply without a redeploy, and it costs at start: on an app of about 1,000
packages whose start loads 32 of them (1,853 instrumented modules), a cold start took about 25% longer
(397 to 496 ms) and 17 MB more memory. Advisory packages and the framework's profile only
(`probes instrument --include "profile:advisories,profile:express"`, the profile your framework uses)
took about 10% longer (438 ms) and 8 MB more, and covers a new advisory's package only once a build
puts probes in it. Where cold starts matter more than that coverage (serverless functions started per
request), set the include there.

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
| deniedKeys, 1k x the same 5k-key object | 0.65 | false |
| deep_key match, 1k x the same 5k-key object | 0.36 | false |
| deniedKeys over 200k keys | 55.60 | false |
| maxKeys over 200k keys | 16.04 | true |
| maxDepth on a 50k-deep chain | 0.02 | true |
| deniedKeys on a 5M-element array | 103.99 | false |
| regex /(?:^\|\S)\s{64,}\S/ on 64 KB of spaces | 0.09 | false |
| regex /(?:^\|[^\/])\/{1024}/ on 64 KB of 1023-slash runs | 0.15 | false |
| regex /-----BEGIN [A-Z ]*(PUBLIC KEY\|CERTIFICATE)-----/ on 64 KB of one open header | 0.06 | false |
| regex /:\w+[^\/\w:.(]+:\w+(?![\w(])/ on 64 KB of ":a-:a(" | 0.15 | false |
| regex /(?:^\|\S)\s{64,}\S/ on 1 MiB of spaces | 1.48 | false |
| regex /(?:^\|[^\/])\/{1024}/ on 1 MiB of 1023-slash runs | 2.32 | false |
| regex /-----BEGIN [A-Z ]*(PUBLIC KEY\|CERTIFICATE)-----/ on 1 MiB of one open header | 0.91 | false |
| regex /:\w+[^\/\w:.(]+:\w+(?![\w(])/ on 1 MiB of ":a-:a(" | 2.25 | false |
| regex /(?:^\|\S)\s{64,}\S/ on 10 MiB of spaces | 14.59 | false |
| regex /(?:^\|[^\/])\/{1024}/ on 10 MiB of 1023-slash runs | 22.59 | false |
| regex /-----BEGIN [A-Z ]*(PUBLIC KEY\|CERTIFICATE)-----/ on 10 MiB of one open header | 8.95 | false |
| regex /:\w+[^\/\w:.(]+:\w+(?![\w(])/ on 10 MiB of ":a-:a(" | 21.11 | false |
| regex /[a-z]b{64}/ on 10 MiB of 63-b runs | 609.85 | false |
| regex /a?a?a?a?aaaab/ on 10 MiB of a | 213.91 | false |
| regex on 300k characters behind 10k references (past the budget) | 0.02 | inconclusive |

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
call. The load-time hooks load TypeScript and plan every file on the first start; after that the plan cache
reads only the plans of the files that load. On an Express app with 50 dependencies (2,304 modules,
24,873 probes, Node 24) the hooks add about 0.15 s (+16-20%) and 15 MB of memory to a start with the
cache, and about 1.9 s and 135 MB to the first start. Build time grows most against the fastest bundlers:
an esbuild bundle of that app took 0.27 s without the plugin, about 0.5 s with it and a warm plan cache
(the file reads and the probe map; no source maps unless the build writes them), and about 1.7 s on the
first build. On a Next.js 16 app with ten dependencies, a clean `next build` took about 4% longer with
webpack, and about 1.2 s longer with Turbopack (3.1 s against 1.8 s), which runs the transform as a loader
on each dependency module. webpack's rebuilds read instrumented modules from its cache like any other.

A check's steps are bounded by its budget, and what it cannot finish is inconclusive. Listing an object's
keys is the exception: listing them costs time per key whatever budget is left, as `for…in` lists every key
before its first step. The list of an object with 4,096 keys or more is kept for the rules checked at the
same call, so the others pay only their budget; the next call lists the keys again, since the application
can add one in between. The budget (per evaluation) is sized to the input, not
to shapes: what a request can bring is bounded by its body parser's limit (Express's 100 kB default,
Next.js's 1 MB, about 10 MB where an application raises it), and every check reads a JSON body of up to
10 MiB to the end whatever its shape. On an Apple Silicon laptop, on Node 22 and 24, a check reads a 10 MiB
body in about 60 ms (a list of short strings) to 0.6 s (`maxBytes` over a million coordinate pairs) at
`arg:0`, and up to about 1 s for the costliest at `arg:0.**` (a `count` with a `where` on a million
coordinate pairs); that is two to eight times what `JSON.parse` spends on the same body, and a 1 MB body
takes a tenth of it. A walk that reaches the bound stops after 16 million values, in about 1 s.
The leaves of a rule share that walk, so a rule's time grows far slower than its leaves: a 32-leaf rule
of mixed leaves (regex, match types, `deniedKeys`, `count`, `startsWith`, `in`, `maxBytes`, `maxDepth`)
reads a 10 MiB body of 5.2 million numbers in about 0.35 s, small objects or coordinate pairs in
1.1–1.3 s, and 30-deep nesting in about 1.5 s at `arg:0.**`, and reaches the bound on 17 million values
in about 1 s (Node 22 and 24).

Text has no length limit of its own: a check pays for the characters it reads, 256 a step, once however
many of its leaves read them, so every leaf of a check reads a 10 MiB string in full; a long string
reached again through another reference is answered from what the leaf kept (10,000 references to one
300k-character string take a 32-leaf rule well under 0.1 s), and what reaches the bound is more distinct
text than a body holds. A regex is bounded by the patterns a rule may use, not by the
length of the text: only patterns in the linear-time subset are accepted (see Probe rules), so a scan's time
grows with the text alone and it pays the same per character whatever the pattern. A weight per pattern
would make a check with several costly patterns stop on a 10 MiB body, so there is none. In the table
above, most patterns scan the worst 10 MiB for them in 10–25 ms; the costliest per character the subset
accepts, a fixed run after a class (`/[a-z]b{64}/`) or optional parts before a fixed run
(`/a?a?a?a?aaaab/`), take 0.2–0.6 s on Node 22 and 24. A leaf whose text reaches the bound has read 25.6
million characters: tens of milliseconds for most patterns, and about 1.5 s for the costliest, which the
rule's own pattern decides. Patterns are joined into one scan, but the platform's regex engine still
tries each alternative at each position: 32 distinct costly patterns take about 18 s on 10 MiB of text
that matches none of them, and 45–50 s at the bound. No budget can make that cheap without stopping
benign bodies, and such a rule is the rule author's to avoid. A regex leaf runs its pattern in a form that matches the same text and that
the platform runs without backtracking state for each iteration of a repetition: groups do not capture
(a leaf never reads what they captured), an alternation of single characters is their class, and `x{n,}`
is `x{n}x*`. As written, such a repetition throws after about 6 million iterations. A repeated group that
alternates between a single character and longer branches (`(?:a|bc)*`) keeps that state, and over a run of
more than about 6 million of that character stops at a bound. A rule that does not block also has CPU caps per request and per second (see Probe rules).

While a rule can block, a request costs about 10 µs of server CPU more in all. Following it through its
framework's callbacks (see Probe rules) is part of that and grows with the callbacks, not with the
middleware: 25 middleware that call `next()` at once add nothing measurable, and 25 that each call it from
a callback add 3 to 6 µs, about 0.2 µs each. A Fastify handler adds about 2 µs.

The request context costs nothing while no rule needs it: the runtime switches it off. On Node 22, while a
rule that can block is active, it adds about 50 ns to every `await` in a request: about three times the cost
in a loop of nothing but awaits (46 ms against 15 ms for 300 requests of 2,000 awaits), much less in a
handler that does real work between them. That is the price of `scope: "request"`, which keeps a block
where the request's handler answers it, and it is paid only while the rule is active: withdrawing the rule
gives the cost back. Node 24 shows no difference. The egress guard keeps no context before Node 24.

Size: under Node the names go to the probe map and a bundle grows about 7-8% gzip for the bundles above,
with patch sites in the packages with advisories and the framework (Express through its profile) and
block-only sites elsewhere (10-14% with patch sites everywhere); an edge bundle does the same by default
(see Instrumentation for its measurements), and only the packages with advisories and the edge frameworks'
profiles with `edgeAllDependencies: false`. `probes instrument` keeps the original of each file it changes, compressed:
632 KB of originals take 194 KB for the 112 files of an Express app's default set.
<!-- bench:end -->

## Engine coverage on synthetic packages

The engine is tested end to end on synthetic packages under `tests/fixtures/probes/synthetic`: small
packages in the layouts published packages use (a UMD file built inside a factory function, classes with
symbol-keyed methods, ES module packages with CommonJS builds behind nested export conditions, bundled
builds in a folder with its own `package.json`, helpers nested in the exported function, one IIFE around
a whole library), each with a probe rule that exercises a different part of the check language: `regex`,
`deniedKeys`, `maxLength`, `maxKeys`, `equals`, `typeof`, `absent`, `present`, `truthy`, `falsy`, `not`,
`any`, `all`, engine `match` operators, wildcard paths, `this` paths, `args`, and targets by function
name, by file and function, and by fingerprint alone. `tests/probes/synthetic-packages.test.ts` runs every
case in each environment: Node CommonJS, Node ES modules, Node load-time hooks, an esbuild bundle, a Vite
SSR build, a webpack build, and an edge-like realm (no Node globals, code generation from strings
disallowed). In each, dormant probes change nothing, the active rule blocks the unsafe input and passes
benign input, and switching the rule off restores the dormant behaviour.

`tests/probes/synthetic-servers.test.ts` runs synthetic packages on Node servers wired the way frameworks
run them: synchronously in the `request` event, in an `upgrade` listener, as the request body streams in,
in a route's promise chain, and on an upgraded socket long after its request (with `scope: "caller"` and
`outsideRequest: "block"`). Each is deployed as an application would be: dependencies instrumented on disk
by `probes instrument`, then plain `node`, with no preload and no NODE_OPTIONS, and the guard created with
default options. Every one blocks by default.

`tests/probes/exposure-checks.test.ts` runs checks for the harder shapes rules take, each on a mock
function reduced to the shape the check reads: nesting inside text, state one function sets and another
reads, sums across calls (`sum` with a `scope`), values a decoder builds as it goes, values read through a
`view`, return probes, and patch rules that return early.

`tests/fixtures/probes/synthetic-next` is a reduced stand-in for `next`, with files where
`profile:nextjs` looks (`dist/server`, `dist/compiled/next-server/*.prod.js`) and one it leaves out
(`dist/build`), and `tests/probes/synthetic-next.test.ts` runs it, instrumented with the profile, in every
Node environment (Next.js's Node server does not run on edge runtimes).

In published packages, a function can share its name with an export getter defined before it in the same
file, so a rule names the second (`name#2`), or uses the function's fingerprint.
`tests/probes/next-integration.test.ts` runs `next start` with the Next.js preload on a real build when
`PS_TEST_NEXT_APP` names one, and checks that a block inside Next.js is answered 403.
