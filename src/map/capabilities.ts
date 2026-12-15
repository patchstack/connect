// The CAPABILITY CONTRACT: the closed vocabularies that describe what the map can see.
//
// These lists are consumed by layers that ship separately — this extractor, the rule-authoring toolchain,
// and the platform that binds a coordinate into a rule. Each used to keep its own copy, which is a drift
// problem with a silent failure mode: a sink kind added here and missed by an authoring layer makes every
// detector naming it unauthorable, and one missed by the platform makes every flow of that kind unusable.
// Nothing errors — the capability simply never matches, which reads exactly like "not reachable".
//
// So there is ONE definition, here, and it is versioned. The TypeScript unions are derived from these
// arrays (not declared alongside them, which would be a fourth copy), `capabilities.json` is generated
// from them for the other repos to vendor and assert against, and a test fails if the two disagree.
//
// Adding a capability is deliberately a contract change: bump `CAPABILITY_VERSION`, regenerate the
// manifest, and update every layer that vendors it. A new sink family also owes adversarial corpus
// cases before it may generate rules — one capability admits a whole package family at once, so a wrong
// argument-role table mis-pins all of them.

/**
 * Version of this vocabulary. Additive changes (a new member) bump the MINOR; removing or renaming a
 * member is breaking and bumps the MAJOR, because a consumer pinned to the old list will keep emitting a
 * value that can no longer match.
 */
export const CAPABILITY_VERSION = '1.7.0';

/** Sink families the extractor recognizes. A dangerous OPERATION, not a package. */
export const SINK_KINDS = ['db', 'fs', 'http', 'exec', 'eval'] as const;

/**
 * Which argument of a sink call received the tainted value. This decides which mitigation class is even
 * applicable — `command` vs `args`, `path` vs `content`, `sql` vs `values` — so a consumer that cannot
 * read it cannot compile a rule.
 */
export const ARGUMENT_ROLES = [
  'command', 'file', 'args',
  'url', 'init', 'body', 'options',
  'path', 'content',
  'sql', 'values', 'columns', 'column', 'value',
  'code', 'unknown',
] as const;

/**
 * The mitigation classes a flow can support. Deliberately narrower than the roles: only patterns where a
 * request value reaching that argument is inherently dangerous AND a rule can express it.
 */
export const CANDIDATE_FAMILIES = ['ssrf', 'command-injection', 'path-traversal', 'sql-injection', 'code-injection'] as const;

/**
 * Flow confidence tiers, strongest first. Only the first two are *proven*; the rest are distinct kinds of
 * not-knowing rather than weaker degrees of the same thing, which is why consumers must treat this as a
 * set membership test and never as an ordering comparison.
 */
export const CONFIDENCE_TIERS = ['exact-local', 'transformed-local', 'imported', 'heuristic', 'unknown'] as const;

/** The tiers that assert the input actually reaches the sink — the only ones a rule may be pinned from. */
export const PROVEN_CONFIDENCE_TIERS = ['exact-local', 'transformed-local'] as const;

/** The single tier eligible for automatic promotion to blocking (subject to the server's own gates). */
export const AUTO_PROMOTABLE_CONFIDENCE = 'exact-local';

/**
 * Shapes of a recognized call to a dependency's API, for the invocation inventory. Narrower than it looks:
 * these are the three syntactic forms whose RECEIVER we can resolve, not a taxonomy of call syntax.
 */
export const INVOCATION_KINDS = ['call', 'member', 'construct'] as const;

/**
 * How the value being called was traced back to its package — evidence, not decoration. `direct` is an
 * imported binding; `factory` followed a traced call chain (`const db = createClient(...)`); `reexport`
 * crossed one hop into a local module that re-exports a dependency value.
 *
 * A consumer weighing whether to act on an invocation needs this: "called on an imported binding" and
 * "called on something we followed two steps" are different strengths of the same claim.
 */
export const INVOCATION_RESOLUTIONS = ['direct', 'factory', 'reexport'] as const;

/** How a sink's package was established. Absent attribution is deliberately not a member: see `Sink`. */
export const ATTRIBUTIONS = ['import', 'global', 'inferred'] as const;

/** The request address spaces an input can live in — half of an input's identity. */
export const ADDRESS_SPACES = ['post', 'get', 'cookie', 'files', 'server', 'route-param', 'unknown'] as const;

/**
 * Where an input is read from. The other half of an input's identity, and the axis that decides which
 * address space — and therefore which engine parameter — can name it.
 *
 * A runtime array, like every other vocabulary here, because `InputSource` was a bare type union and a
 * union cannot be enumerated at runtime. That is not a stylistic gap: a test asked to cover "every source
 * the map can address" had no way to ask what those were, so it restated the list — and a restated list
 * compared against another restated list passes forever, including after a sixth source is added.
 */
export const INPUT_SOURCES = [
  'json-body', 'form-body', 'multipart', 'body',
  'query', 'route-param', 'header', 'cookie', 'file',
  'server-fn-data', 'unknown',
] as const;

/**
 * How a modeled API is reached from the package, for `PACKAGE_SINK_MODELS[].receiver`:
 *
 *   export       a named export, called on the module object (`tar.x(o)`) or as an imported name
 *                (`import { x } from 'tar'; x(o)`). A dotted `api` names a static member of an export
 *                (`MongoClient.connect`).
 *   module       the module object itself, called (`const spawn = require('cross-spawn'); spawn(c)`);
 *                `api` is the name the package documents for that call.
 *   constructor  an export constructed with `new` (`new Client(url)`).
 *   instance     a method on a value the package returned through a traced factory
 *                (`const User = mongoose.model(...); User.find(filter)`). A record with `constructedFrom`
 *                instead requires the receiver to be constructed from one of those exports, in place
 *                (`new VM().run(code)`) or as the initializer of the name it is called on
 *                (`const vm = new VM(); vm.run(code)`); any other value the package returned does not count.
 *
 * A record without `receiver` is reached as an export, an export's member, or a destructured import.
 */
export const SINK_MODEL_RECEIVERS = ['export', 'module', 'constructor', 'instance'] as const;

/**
 * Package APIs whose implementation is modeled as a sink.
 *
 * The generic vocabularies above can say that an `eval`/`code` flow exists, but an author deciding
 * whether a particular package supports a sink-side reachability detector also needs to know which APIs
 * the extractor actually recognizes. Publishing this table keeps that decision tied to the recognizer
 * instead of leaving every consumer to guess from the package name.
 *
 * `argumentIndex` is the argument that carries attacker data (0 when absent). `candidateFamily` is the
 * mitigation class a request value in that argument supports, and is absent where none is blockable by a
 * rule: such a model still reports the call and which request values reach it — the reachability a
 * verdict needs — without claiming a rule can be compiled from it.
 *
 * Only APIs that take attacker data as an argument are modeled. A package whose flaws are reached through
 * its own parsing of protocol data (a TLS peer, an SMTP server, a crafted key) has no argument a request
 * value flows into, and stays visible through the import and API-invocation inventories instead.
 */
export const PACKAGE_SINK_MODELS = [
  {
    package: 'node-serialize',
    api: 'unserialize',
    sinkKind: 'eval',
    argumentRole: 'code',
    candidateFamily: 'code-injection',
  },
  // `spawn(command, args, options)`: the module is the spawn function, and `spawn`/`sync` are its
  // members. The command is resolved through a shell on Windows.
  { package: 'cross-spawn', api: 'spawn', receiver: 'module', sinkKind: 'exec', argumentRole: 'command', argumentIndex: 0, candidateFamily: 'command-injection' },
  { package: 'cross-spawn', api: 'spawn', receiver: 'export', sinkKind: 'exec', argumentRole: 'command', argumentIndex: 0, candidateFamily: 'command-injection' },
  { package: 'cross-spawn', api: 'sync', receiver: 'export', sinkKind: 'exec', argumentRole: 'command', argumentIndex: 0, candidateFamily: 'command-injection' },
  // Every undici entry point that opens a connection takes the origin or URL first.
  { package: 'undici', api: 'request', receiver: 'export', sinkKind: 'http', argumentRole: 'url', argumentIndex: 0, candidateFamily: 'ssrf' },
  { package: 'undici', api: 'stream', receiver: 'export', sinkKind: 'http', argumentRole: 'url', argumentIndex: 0, candidateFamily: 'ssrf' },
  { package: 'undici', api: 'pipeline', receiver: 'export', sinkKind: 'http', argumentRole: 'url', argumentIndex: 0, candidateFamily: 'ssrf' },
  { package: 'undici', api: 'connect', receiver: 'export', sinkKind: 'http', argumentRole: 'url', argumentIndex: 0, candidateFamily: 'ssrf' },
  { package: 'undici', api: 'upgrade', receiver: 'export', sinkKind: 'http', argumentRole: 'url', argumentIndex: 0, candidateFamily: 'ssrf' },
  { package: 'undici', api: 'fetch', receiver: 'export', sinkKind: 'http', argumentRole: 'url', argumentIndex: 0, candidateFamily: 'ssrf' },
  { package: 'undici', api: 'Client', receiver: 'constructor', sinkKind: 'http', argumentRole: 'url', argumentIndex: 0, candidateFamily: 'ssrf' },
  { package: 'undici', api: 'Pool', receiver: 'constructor', sinkKind: 'http', argumentRole: 'url', argumentIndex: 0, candidateFamily: 'ssrf' },
  { package: 'undici', api: 'WebSocket', receiver: 'constructor', sinkKind: 'http', argumentRole: 'url', argumentIndex: 0, candidateFamily: 'ssrf' },
  { package: 'undici', api: 'EventSource', receiver: 'constructor', sinkKind: 'http', argumentRole: 'url', argumentIndex: 0, candidateFamily: 'ssrf' },
  // `x`/`extract` write an archive's entries to disk and `t`/`list` parse one; the options object names
  // the archive file and the target directory. No rule family: the danger is the archive's content.
  { package: 'tar', api: 'x', receiver: 'export', sinkKind: 'fs', argumentRole: 'options', argumentIndex: 0 },
  { package: 'tar', api: 'extract', receiver: 'export', sinkKind: 'fs', argumentRole: 'options', argumentIndex: 0 },
  { package: 'tar', api: 't', receiver: 'export', sinkKind: 'fs', argumentRole: 'options', argumentIndex: 0 },
  { package: 'tar', api: 'list', receiver: 'export', sinkKind: 'fs', argumentRole: 'options', argumentIndex: 0 },
  // The connection string decides which server the driver talks to and with which credentials.
  { package: 'mongodb', api: 'MongoClient', receiver: 'constructor', sinkKind: 'db', argumentRole: 'url', argumentIndex: 0 },
  { package: 'mongodb', api: 'MongoClient.connect', receiver: 'export', sinkKind: 'db', argumentRole: 'url', argumentIndex: 0 },
  { package: 'mongoose', api: 'connect', receiver: 'export', sinkKind: 'db', argumentRole: 'url', argumentIndex: 0 },
  { package: 'mongoose', api: 'createConnection', receiver: 'export', sinkKind: 'db', argumentRole: 'url', argumentIndex: 0 },
  // A model's query filter: request data here can carry query operators (`$ne`, `$where`), which the
  // filter sanitizer is meant to strip. A bound value, so no injection family.
  { package: 'mongoose', api: 'find', receiver: 'instance', sinkKind: 'db', argumentRole: 'values', argumentIndex: 0 },
  { package: 'mongoose', api: 'findOne', receiver: 'instance', sinkKind: 'db', argumentRole: 'values', argumentIndex: 0 },
  { package: 'mongoose', api: 'findOneAndUpdate', receiver: 'instance', sinkKind: 'db', argumentRole: 'values', argumentIndex: 0 },
  { package: 'mongoose', api: 'findOneAndDelete', receiver: 'instance', sinkKind: 'db', argumentRole: 'values', argumentIndex: 0 },
  { package: 'mongoose', api: 'findOneAndReplace', receiver: 'instance', sinkKind: 'db', argumentRole: 'values', argumentIndex: 0 },
  { package: 'mongoose', api: 'updateOne', receiver: 'instance', sinkKind: 'db', argumentRole: 'values', argumentIndex: 0 },
  { package: 'mongoose', api: 'updateMany', receiver: 'instance', sinkKind: 'db', argumentRole: 'values', argumentIndex: 0 },
  { package: 'mongoose', api: 'deleteOne', receiver: 'instance', sinkKind: 'db', argumentRole: 'values', argumentIndex: 0 },
  { package: 'mongoose', api: 'deleteMany', receiver: 'instance', sinkKind: 'db', argumentRole: 'values', argumentIndex: 0 },
  { package: 'mongoose', api: 'replaceOne', receiver: 'instance', sinkKind: 'db', argumentRole: 'values', argumentIndex: 0 },
  { package: 'mongoose', api: 'countDocuments', receiver: 'instance', sinkKind: 'db', argumentRole: 'values', argumentIndex: 0 },
  { package: 'mongoose', api: 'exists', receiver: 'instance', sinkKind: 'db', argumentRole: 'values', argumentIndex: 0 },
  // vm2 runs its first argument as JavaScript in a sandbox: `run(code | VMScript)` on a `VM` or `NodeVM`,
  // the `VMScript` it compiles from source, and the static `NodeVM.code(script)`, which builds a NodeVM and
  // runs it. A request value here is code the app executes, and vm2's sandbox escapes turn that into host
  // code. `NodeVM.file` and `runFile` take a path, not code, and `VM` has no static `code`.
  // `run` is held to a constructed VM or NodeVM: values the sandbox hands back (`vm.require(...)`, a
  // global, what `run` returned) are the sandboxed code's objects, and their `run` takes its arguments.
  { package: 'vm2', api: 'run', receiver: 'instance', constructedFrom: ['VM', 'NodeVM'], sinkKind: 'eval', argumentRole: 'code', argumentIndex: 0, candidateFamily: 'code-injection' },
  { package: 'vm2', api: 'VMScript', receiver: 'constructor', sinkKind: 'eval', argumentRole: 'code', argumentIndex: 0, candidateFamily: 'code-injection' },
  { package: 'vm2', api: 'NodeVM.code', receiver: 'export', sinkKind: 'eval', argumentRole: 'code', argumentIndex: 0, candidateFamily: 'code-injection' },
] as const satisfies readonly PackageSinkModel[];

export interface PackageSinkModel {
  package: string;
  api: string;
  receiver?: (typeof SINK_MODEL_RECEIVERS)[number];
  /** For an `instance` record: the exports its receiver must be constructed from (see `receiver`). */
  constructedFrom?: readonly string[];
  sinkKind: (typeof SINK_KINDS)[number];
  argumentRole: (typeof ARGUMENT_ROLES)[number];
  argumentIndex?: number;
  candidateFamily?: (typeof CANDIDATE_FAMILIES)[number];
}

/**
 * Optional rule semantics a guard may support and advertises to the rules service when it fetches rules.
 * A coordinate marked with one of these (`InputField.requiresCapability`) may only be compiled into a rule
 * served to a guard that advertises it: an older guard cannot resolve it, so the rule would never match.
 *
 *   deep-key  the keyless `body` and `query` parameters (the whole parsed body or query string, as a
 *             structure) and the `deep_key` match type, from rule contract 2.14.
 */
export const RUNTIME_CAPABILITIES = ['deep-key'] as const;

/** How a library builds the paths it registers, for `LIBRARY_ROUTE_REGISTRARS[].registration` and `LIBRARY_ROUTE_TABLES[].registration`. */
export const LIBRARY_ROUTE_REGISTRATIONS = ['model-resource', 'service', 'fixed-table'] as const;

/** What express-restify-mongoose parses from the query string on every route it registers, whatever the operation. */
const MODEL_QUERY_KEYS = ['query', 'populate', 'select', 'sort', 'limit', 'skip', 'distinct'] as const;

/**
 * Feathers' REST transport: the HTTP method decides the service method, on the collection or member path
 * alike (GET is `find` or `get` by whether an id is present). The service receives the whole query string as
 * `params.query`. These are the routes both the 4.x and 5.x Express transports serve; 4.x registers no POST
 * on the member path, so that route is listed only for the Koa transport, which exists from 5.x on.
 */
const SERVICE_OPERATIONS = [
  { operation: 'find', method: 'GET', at: 'collection', query: 'whole' },
  { operation: 'get', method: 'GET', at: 'member', query: 'whole' },
  { operation: 'create', method: 'POST', at: 'collection', query: 'whole', body: 'whole' },
  { operation: 'update', method: 'PUT', at: 'member', query: 'whole', body: 'whole' },
  { operation: 'update', method: 'PUT', at: 'collection', query: 'whole', body: 'whole' },
  { operation: 'patch', method: 'PATCH', at: 'member', query: 'whole', body: 'whole' },
  { operation: 'patch', method: 'PATCH', at: 'collection', query: 'whole', body: 'whole' },
  { operation: 'remove', method: 'DELETE', at: 'member', query: 'whole' },
  { operation: 'remove', method: 'DELETE', at: 'collection', query: 'whole' },
] as const satisfies readonly LibraryRouteOperation[];

/**
 * Route registrars: library APIs that register HTTP routes on the app's router themselves, so the routes
 * never appear as `router.get(…)` calls in app source.
 *
 *   model-resource  `serve(router, Model, options?)`. The collection path is
 *                   `<prefix><version>/<name>`, where `prefix` and `version` come from the options (with
 *                   `defaults` when absent) and `name` is the `name` option or the model's registered name.
 *                   The member path is the collection path plus `/:id`, unless `version` already holds
 *                   `/:id`, in which case the collection path is the member path without it.
 *   service         `app.use(path, service, options?)` on an app the package built. The collection path
 *                   is `path` with its slashes trimmed, and the member path adds `/:id`. Only the service
 *                   methods the app exposes are emitted: a literal `options.methods`, or else the methods
 *                   the service visibly has. When neither can be read, the routes get no path.
 *
 * Each operation names the HTTP method, whether it is served on the collection or the member path (plus a
 * `suffix`), and what the library reads from the request for it: named `query` keys, or the whole query
 * string or body (`'whole'`). A route is emitted only when every piece of its path is a literal.
 */
export const LIBRARY_ROUTE_REGISTRARS = [
  {
    package: 'express-restify-mongoose',
    api: 'serve',
    registration: 'model-resource',
    routerArgument: 0,
    modelArgument: 1,
    optionsArgument: 2,
    defaults: { prefix: '/api', version: '/v1' },
    operations: [
      { operation: 'find', method: 'GET', at: 'collection', query: MODEL_QUERY_KEYS },
      { operation: 'count', method: 'GET', at: 'collection', suffix: '/count', query: MODEL_QUERY_KEYS },
      { operation: 'findById', method: 'GET', at: 'member', query: MODEL_QUERY_KEYS },
      { operation: 'findByIdShallow', method: 'GET', at: 'member', suffix: '/shallow', query: MODEL_QUERY_KEYS },
      { operation: 'create', method: 'POST', at: 'collection', query: MODEL_QUERY_KEYS, body: 'whole' },
      { operation: 'update', method: 'POST', at: 'member', query: MODEL_QUERY_KEYS, body: 'whole' },
      { operation: 'update', method: 'PUT', at: 'member', query: MODEL_QUERY_KEYS, body: 'whole' },
      { operation: 'update', method: 'PATCH', at: 'member', query: MODEL_QUERY_KEYS, body: 'whole' },
      { operation: 'deleteMany', method: 'DELETE', at: 'collection', query: MODEL_QUERY_KEYS },
      { operation: 'deleteById', method: 'DELETE', at: 'member', query: MODEL_QUERY_KEYS },
    ],
  },
  {
    package: '@feathersjs/express',
    api: 'use',
    registration: 'service',
    operations: SERVICE_OPERATIONS,
  },
  {
    package: '@feathersjs/koa',
    api: 'use',
    registration: 'service',
    operations: [...SERVICE_OPERATIONS, { operation: 'create', method: 'POST', at: 'member', query: 'whole', body: 'whole' }],
  },
] as const satisfies readonly LibraryRouteRegistrar[];

export interface LibraryRouteOperation {
  /** The library's name for what the route does (`find`, `create`, …). Not unique: one operation can be served on several methods. */
  operation: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  at: 'collection' | 'member';
  suffix?: string;
  /** Query keys the library reads, or `'whole'` when it reads the entire query string. */
  query?: readonly string[] | 'whole';
  /** `'whole'` when the library reads the entire body. */
  body?: 'whole';
}

export interface LibraryRouteRegistrar {
  package: string;
  api: string;
  registration: (typeof LIBRARY_ROUTE_REGISTRATIONS)[number];
  /** model-resource: argument positions of the router, the model and the options. */
  routerArgument?: number;
  modelArgument?: number;
  optionsArgument?: number;
  /** model-resource: the path options' values when the app does not set them. */
  defaults?: { readonly prefix: string; readonly version: string };
  operations: readonly LibraryRouteOperation[];
}

/**
 * Fixed route tables: libraries that serve a known set of routes under a base path, behind one handler the
 * app mounts (a Next.js catch-all route file, `app.all('/api/auth/*', handler)`, `app.use('/auth', handler)`).
 * Each route is `<base path><path>`, where the base path is the handler's mount point. A table's routes are
 * emitted only when the mount point is a literal and agrees with the base path the library is configured
 * with, the options that add or remove routes (`plugins`, `disabledPaths`) are literals, and the version the
 * app declares is inside `versions`; otherwise the handler is recorded with no routes. `handlers` lists the
 * calls that build the handler; a member such as `.handler` is read off the library's instance.
 *
 * `versions` is the range the table was read from, in the published package sources, per package. A route
 * added after the lowest of them carries `since`, the first version that serves it for that package, and a
 * route later removed carries `until`, the first version that no longer does. The versions an app can be
 * running are the ones its lockfile installs or, with no lockfile entry, every version the range in its
 * package.json admits. The table applies only when all of them are inside `versions`, and a route only when
 * all of them are at least `since` and below `until`. An app that declares no version of the table's
 * package gets no routes.
 *
 *   better-auth  core routes under `basePath` (default `/api/auth`). Endpoints a release marks server-only are
 *                not served over HTTP and are left out. Plugins add routes only when their factory is called
 *                in a literal `plugins: [...]`; routes a plugin registers only behind an option (organization
 *                teams and roles) are left out.
 *   next-auth    Auth.js actions under the catch-all route. Version 4 reads the action from a catch-all
 *                parameter named `nextauth`; version 5 from the path after `basePath` (default `/api/auth`).
 *   @auth/express  the same actions under the path `ExpressAuth` is mounted at with `use`.
 */
const AUTHJS_ROUTES = [
  { operation: 'providers', method: 'GET', path: '/providers', query: 'whole' },
  { operation: 'session', method: 'GET', path: '/session', query: 'whole' },
  { operation: 'session', method: 'POST', path: '/session', query: 'whole', body: 'whole', since: { 'next-auth': '4.21.0' } },
  { operation: 'csrf', method: 'GET', path: '/csrf', query: 'whole' },
  // GET `/signin/:provider` is left out: from @auth/core 0.22.0 (next-auth 5.0.0-beta.6, every @auth/express
  // read) the sign-in page throws for a provider id and redirects to the error page.
  { operation: 'signin', method: 'GET', path: '/signin', query: 'whole' },
  { operation: 'signin', method: 'POST', path: '/signin/:provider', query: 'whole', body: 'whole' },
  { operation: 'signout', method: 'GET', path: '/signout', query: 'whole' },
  { operation: 'signout', method: 'POST', path: '/signout', query: 'whole', body: 'whole' },
  { operation: 'callback', method: 'GET', path: '/callback/:provider', query: 'whole' },
  { operation: 'callback', method: 'POST', path: '/callback/:provider', query: 'whole', body: 'whole' },
  { operation: 'verify-request', method: 'GET', path: '/verify-request', query: 'whole' },
  { operation: 'error', method: 'GET', path: '/error', query: 'whole' },
  // From @auth/core 0.26.0, for a WebAuthn provider, which needs `experimental.enableWebAuthn`. Without a
  // provider id the action has no WebAuthn provider and fails.
  { operation: 'webauthn-options', method: 'GET', path: '/webauthn-options/:provider', query: 'whole', since: { 'next-auth': '5.0.0-beta.6', '@auth/express': '0.5.1' }, whenOption: 'experimental.enableWebAuthn' },
] as const satisfies readonly LibraryTableRoute[];

const get = (operation: string, path: string, since?: string, until?: string) =>
  ({ operation, method: 'GET', path, query: 'whole', ...(since ? { since: { 'better-auth': since } } : {}), ...(until ? { until: { 'better-auth': until } } : {}) }) as const;
const post = (operation: string, path: string, since?: string, until?: string) =>
  ({ operation, method: 'POST', path, query: 'whole', body: 'whole', ...(since ? { since: { 'better-auth': since } } : {}), ...(until ? { until: { 'better-auth': until } } : {}) }) as const;
const BETTER_AUTH_PLUGINS = (name: string) => ['better-auth/plugins', `better-auth/plugins/${name}`];

export const LIBRARY_ROUTE_TABLES = [
  {
    package: 'better-auth',
    api: 'betterAuth',
    registration: 'fixed-table',
    versions: { 'better-auth': ['1.0.0', '1.7.30'], '@better-auth/api-key': ['1.5.0', '1.7.30'] },
    // Minor releases have changed a route's method, so a release past the minor read is not assumed.
    breaking: 'minor',
    // A `use` mount strips the mount path. The Node adapter's better-call dependency restores it from
    // better-call 1.0.14, and 1.3.8 is the first release that pins a better-call at or past that.
    mountedWithUse: { 'better-auth': '1.3.8' },
    basePath: { option: 'basePath', default: '/api/auth' },
    handlers: [
      { package: 'better-auth/next-js', api: 'toNextJsHandler', instanceArgument: 0, returns: 'methods', request: 'web' },
      { package: 'better-auth/node', api: 'toNodeHandler', instanceArgument: 0, returns: 'handler', request: 'node' },
      { member: 'handler', returns: 'handler', request: 'web' },
    ],
    routes: [
      get('ok', '/ok'),
      get('error', '/error'),
      post('signInSocial', '/sign-in/social'),
      { operation: 'callbackOAuth', method: 'GET', path: '/callback/:id', query: 'whole' },
      { operation: 'callbackOAuth', method: 'POST', path: '/callback/:id', query: 'whole', body: 'whole' },
      get('getSession', '/get-session'),
      post('getSession', '/get-session', '1.5.0'),
      post('signOut', '/sign-out'),
      post('signUpEmail', '/sign-up/email'),
      post('signInEmail', '/sign-in/email'),
      post('forgetPassword', '/forget-password', undefined, '1.4.0'),
      post('resetPassword', '/reset-password'),
      get('requestPasswordResetCallback', '/reset-password/:token'),
      post('requestPasswordReset', '/request-password-reset', '1.2.9'),
      post('verifyPassword', '/verify-password', '1.4.11'),
      get('verifyEmail', '/verify-email'),
      post('sendVerificationEmail', '/send-verification-email'),
      post('changeEmail', '/change-email'),
      post('changePassword', '/change-password'),
      post('updateSession', '/update-session', '1.5.0'),
      post('updateUser', '/update-user'),
      post('deleteUser', '/delete-user'),
      get('deleteUserCallback', '/delete-user/callback', '1.0.9'),
      get('listSessions', '/list-sessions'),
      post('revokeSession', '/revoke-session'),
      post('revokeSessions', '/revoke-sessions'),
      post('revokeOtherSessions', '/revoke-other-sessions'),
      post('linkSocialAccount', '/link-social'),
      get('listUserAccounts', '/list-accounts'),
      post('unlinkAccount', '/unlink-account', '1.1.8'),
      post('refreshToken', '/refresh-token', '1.2.5'),
      post('getAccessToken', '/get-access-token', '1.2.8'),
      post('accountInfo', '/account-info', '1.2.9', '1.4.0'),
      get('accountInfo', '/account-info', '1.4.0'),
    ],
    plugins: [
      {
        packages: BETTER_AUTH_PLUGINS('admin'),
        api: 'admin',
        routes: [
          get('listUsers', '/admin/list-users'),
          get('getUser', '/admin/get-user', '1.3.8'),
          post('setRole', '/admin/set-role'),
          post('createUser', '/admin/create-user'),
          post('adminUpdateUser', '/admin/update-user', '1.3.0'),
          post('listUserSessions', '/admin/list-user-sessions'),
          post('unbanUser', '/admin/unban-user'),
          post('banUser', '/admin/ban-user'),
          post('impersonateUser', '/admin/impersonate-user'),
          post('stopImpersonating', '/admin/stop-impersonating', '1.0.21'),
          post('revokeUserSession', '/admin/revoke-user-session'),
          post('revokeUserSessions', '/admin/revoke-user-sessions'),
          post('removeUser', '/admin/remove-user'),
          post('setUserPassword', '/admin/set-user-password', '1.1.18'),
          post('userHasPermission', '/admin/has-permission', '1.2.0'),
        ],
      },
      {
        packages: BETTER_AUTH_PLUGINS('organization'),
        api: 'organization',
        routes: [
          post('createOrganization', '/organization/create'),
          post('updateOrganization', '/organization/update'),
          post('deleteOrganization', '/organization/delete'),
          post('setActiveOrganization', '/organization/set-active'),
          get('getOrganization', '/organization/get-organization', '1.7.0'),
          get('getFullOrganization', '/organization/get-full-organization'),
          get('listOrganizations', '/organization/list'),
          post('createInvitation', '/organization/invite-member'),
          post('cancelInvitation', '/organization/cancel-invitation'),
          post('acceptInvitation', '/organization/accept-invitation'),
          get('getInvitation', '/organization/get-invitation'),
          post('rejectInvitation', '/organization/reject-invitation'),
          get('listInvitations', '/organization/list-invitations', '1.2.6'),
          get('getActiveMember', '/organization/get-active-member'),
          post('checkOrganizationSlug', '/organization/check-slug', '1.2.0'),
          post('removeMember', '/organization/remove-member'),
          post('updateMemberRole', '/organization/update-member-role'),
          post('leaveOrganization', '/organization/leave', '1.1.18'),
          get('listUserInvitations', '/organization/list-user-invitations', '1.3.0'),
          get('listMembers', '/organization/list-members', '1.3.4'),
          get('getActiveMemberRole', '/organization/get-active-member-role', '1.3.10'),
          post('hasPermission', '/organization/has-permission'),
        ],
      },
      {
        packages: BETTER_AUTH_PLUGINS('two-factor'),
        api: 'twoFactor',
        routes: [
          post('enableTwoFactor', '/two-factor/enable'),
          post('disableTwoFactor', '/two-factor/disable'),
          post('getTOTPURI', '/two-factor/get-totp-uri'),
          post('verifyTOTP', '/two-factor/verify-totp'),
          post('sendTwoFactorOTP', '/two-factor/send-otp'),
          post('verifyTwoFactorOTP', '/two-factor/verify-otp'),
          post('generateBackupCodes', '/two-factor/generate-backup-codes'),
          post('verifyBackupCode', '/two-factor/verify-backup-code'),
        ],
      },
      {
        packages: BETTER_AUTH_PLUGINS('magic-link'),
        api: 'magicLink',
        routes: [
          post('signInMagicLink', '/sign-in/magic-link'),
          get('magicLinkVerify', '/magic-link/verify'),
        ],
      },
      {
        packages: BETTER_AUTH_PLUGINS('email-otp'),
        api: 'emailOTP',
        routes: [
          post('sendVerificationOTP', '/email-otp/send-verification-otp'),
          post('checkVerificationOTP', '/email-otp/check-verification-otp', '1.3.7'),
          post('verifyEmailOTP', '/email-otp/verify-email'),
          post('signInEmailOTP', '/sign-in/email-otp'),
          post('requestPasswordResetEmailOTP', '/email-otp/request-password-reset', '1.4.18'),
          post('forgetPasswordEmailOTP', '/forget-password/email-otp'),
          post('resetPasswordEmailOTP', '/email-otp/reset-password'),
          post('requestEmailChangeEmailOTP', '/email-otp/request-email-change', '1.5.0'),
          post('changeEmailEmailOTP', '/email-otp/change-email', '1.5.0'),
        ],
      },
      {
        packages: BETTER_AUTH_PLUGINS('username'),
        api: 'username',
        routes: [
          post('signInUsername', '/sign-in/username'),
          post('isUsernameAvailable', '/is-username-available', '1.3.0'),
        ],
      },
      {
        // Exported from 1.3.8 on: an app that imports it is on 1.3.8 or later.
        packages: BETTER_AUTH_PLUGINS('device-authorization'),
        api: 'deviceAuthorization',
        routes: [
          post('deviceCode', '/device/code'),
          post('deviceToken', '/device/token'),
          get('deviceVerify', '/device'),
          post('deviceApprove', '/device/approve'),
          post('deviceDeny', '/device/deny'),
        ],
      },
      {
        // Exported from better-auth/plugins in 1.2.0 to 1.4.x. Before 1.2.5 the delete route is served on DELETE.
        packages: ['better-auth/plugins'],
        api: 'apiKey',
        routes: [
          post('createApiKey', '/api-key/create'),
          get('getApiKey', '/api-key/get'),
          post('updateApiKey', '/api-key/update'),
          { operation: 'deleteApiKey', method: 'DELETE', path: '/api-key/delete', query: 'whole', body: 'whole', until: { 'better-auth': '1.2.5' } },
          post('deleteApiKey', '/api-key/delete', '1.2.5'),
          get('listApiKeys', '/api-key/list'),
        ],
      },
      {
        // Its own package from 1.5.0 on; versions read: 1.5.0 and 1.7.30.
        packages: ['@better-auth/api-key'],
        api: 'apiKey',
        routes: [
          post('createApiKey', '/api-key/create'),
          get('getApiKey', '/api-key/get'),
          post('updateApiKey', '/api-key/update'),
          post('deleteApiKey', '/api-key/delete'),
          get('listApiKeys', '/api-key/list'),
        ],
      },
    ],
  },
  {
    package: 'next-auth',
    api: 'NextAuth',
    exportName: 'default',
    registration: 'fixed-table',
    versions: { 'next-auth': ['4.0.0', '5.0.0-beta.32'] },
    basePath: { option: 'basePath', default: '/api/auth' },
    handlers: [
      // Version 4: `NextAuth(options)` is the handler. Version 5: it returns `{ handlers: { GET, POST } }`.
      { package: 'next-auth', api: 'default', returns: 'handler' },
      { package: 'next-auth', api: 'default', member: 'handlers', returns: 'methods', request: 'web' },
    ],
    routes: AUTHJS_ROUTES,
  },
  {
    package: '@auth/express',
    api: 'ExpressAuth',
    registration: 'fixed-table',
    versions: { '@auth/express': ['0.5.0', '0.12.3'] },
    basePath: { mount: true },
    handlers: [{ package: '@auth/express', api: 'ExpressAuth', returns: 'handler', request: 'node' }],
    routes: AUTHJS_ROUTES,
  },
] as const satisfies readonly LibraryRouteTable[];

export interface LibraryTableRoute {
  /** The library's name for what the route does. Not unique: one operation can be served on several methods. */
  operation: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Under the base path. A `:name` segment is a parameter. */
  path: string;
  /** The first version that serves the route, per package; absent when every version read serves it. */
  since?: Readonly<Record<string, string>>;
  /** The first version that no longer serves the route, per package; absent when the newest version read serves it. */
  until?: Readonly<Record<string, string>>;
  /** An option (a dotted path) that must be the literal `true` in the library's options for the route to be served. */
  whenOption?: string;
  query?: readonly string[] | 'whole';
  body?: 'whole';
}

export interface LibraryTablePlugin {
  /** The modules the plugin factory is imported from. */
  packages: readonly string[];
  /** Its export name. */
  api: string;
  routes: readonly LibraryTableRoute[];
}

export interface LibraryTableHandler {
  /** The module the handler factory is imported from, and its export (`default` for a default export). */
  package?: string;
  api?: string;
  /** The argument holding the library's instance, for a factory that takes one. */
  instanceArgument?: number;
  /** A member read off the instance (`auth.handler`) or off what the factory returns (`handlers`). */
  member?: string;
  /** `handler`: a request handler. `methods`: an object of route-file method exports (`GET`, `POST`, …). */
  returns: 'handler' | 'methods';
  /** The request object the handler reads: a web `Request` or Node's. Undefined when it takes either. */
  request?: 'web' | 'node';
}

export interface LibraryRouteTable {
  package: string;
  /** The API that makes the library's instance. */
  api: string;
  /** Its export name, when that is not `api` (`default` for a default export). */
  exportName?: string;
  registration: 'fixed-table';
  /** The lowest and highest version the table was read from, per package. */
  versions: Readonly<Record<string, readonly [string, string]>>;
  /** The release a declared range may not reach: the next major after the highest version read (the next minor for 0.x), or the next minor. */
  breaking?: 'minor';
  /** The lowest version, per package, whose handler serves its routes when mounted with `use`. */
  mountedWithUse?: Readonly<Record<string, string>>;
  /** Where the base path comes from: an option with a default, or the mount point alone. */
  basePath: { readonly option?: string; readonly default?: string; readonly mount?: true };
  handlers: readonly LibraryTableHandler[];
  routes: readonly LibraryTableRoute[];
  plugins?: readonly LibraryTablePlugin[];
}

/**
 * Library handlers an app mounts with `use` (`app.use('/trpc', createExpressMiddleware(...))`). A `use` with
 * any other call is middleware as far as the map can tell, so only these become endpoints; a route method
 * (`app.all`, `app.post`, …) with a handler built by any call does. The handlers of `LIBRARY_ROUTE_TABLES`
 * are mount handlers too.
 */
export const LIBRARY_MOUNT_HANDLERS = [
  { package: '@trpc/server/adapters/express', api: 'createExpressMiddleware' },
  { package: '@apollo/server/express4', api: 'expressMiddleware' },
  { package: '@as-integrations/express4', api: 'expressMiddleware' },
  { package: '@as-integrations/express5', api: 'expressMiddleware' },
  { package: 'graphql-http/lib/use/express', api: 'createHandler' },
  { package: 'express-graphql', api: 'graphqlHTTP' },
  { package: 'inngest/express', api: 'serve' },
  { package: 'uploadthing/express', api: 'createRouteHandler' },
  { package: '@hono/trpc-server', api: 'trpcServer' },
] as const satisfies readonly { package: string; api: string }[];

/** The whole contract, as the other repos consume it. Key order is stable so the JSON is diffable. */
export const CAPABILITY_MANIFEST = {
  version: CAPABILITY_VERSION,
  sinkKinds: SINK_KINDS,
  argumentRoles: ARGUMENT_ROLES,
  candidateFamilies: CANDIDATE_FAMILIES,
  confidenceTiers: CONFIDENCE_TIERS,
  provenConfidenceTiers: PROVEN_CONFIDENCE_TIERS,
  autoPromotableConfidence: AUTO_PROMOTABLE_CONFIDENCE,
  attributions: ATTRIBUTIONS,
  addressSpaces: ADDRESS_SPACES,
  inputSources: INPUT_SOURCES,
  invocationKinds: INVOCATION_KINDS,
  invocationResolutions: INVOCATION_RESOLUTIONS,
  sinkModelReceivers: SINK_MODEL_RECEIVERS,
  packageSinkModels: PACKAGE_SINK_MODELS,
  runtimeCapabilities: RUNTIME_CAPABILITIES,
  libraryRouteRegistrations: LIBRARY_ROUTE_REGISTRATIONS,
  libraryRouteRegistrars: LIBRARY_ROUTE_REGISTRARS,
  libraryRouteTables: LIBRARY_ROUTE_TABLES,
  libraryMountHandlers: LIBRARY_MOUNT_HANDLERS,
} as const;

/**
 * What a declared capability owes before it counts as supported.
 *
 * Declaring a member of `SINK_KINDS` is a claim that the extractor recognizes that operation. Nothing in
 * the vocabulary enforces it: a kind can be added, the manifest regenerated, and every consumer taught to
 * accept a capability that no recognizer ever emits — a vocabulary entry with no behaviour behind it, and
 * a rule family that can never fire. The corpus does not catch it either, because a fixture that exercises
 * the OTHER kinds still passes a "we emit some sinks" assertion.
 *
 * So each kind names its own control: the minimal shape that must produce a sink of exactly that kind.
 * `tests/map/capabilities.test.ts` runs every control and fails on the one that produces nothing, and the
 * `Record<SinkKind, …>` type means adding a kind without a control is a TYPE error rather than a missing
 * test — the compiler asks the question before CI does.
 */
/** The shape shared by every control, whatever it is allowed to compile. */
interface ControlBase {
  /**
   * Handler body for the control fixture: one statement that must yield a sink of this kind, written the
   * way an app really would. `req.body.<param>` is the tainted input.
   */
  control: string;
  /** Imports the control needs, and the packages they come from. */
  setup: string;
  /** Dependencies the fixture's package.json must declare. */
  deps: string[];
}

/**
 * A capability whose flows can compile a rule owes three exact claims, not just "something generatable".
 *
 * `expectRole` and `expectFamily` are asserted for EQUALITY. A control that merely produces "some
 * candidate with some family" would accept a recognizer that classified an archive-extraction flow as
 * command injection — a rule that inspects the wrong thing and blocks the wrong traffic while the test
 * stays green.
 *
 * `adversarialCaseId` names the corpus case that proves the recognizer does not fire on code which merely
 * RESEMBLES this API. It is an id rather than a search term because coverage has to be a link between two
 * declarations: a grep for an API name is satisfied by a comment.
 */
interface GeneratableControl extends ControlBase {
  ruleGeneratable: true;
  expectRole: (typeof ARGUMENT_ROLES)[number];
  expectFamily: (typeof CANDIDATE_FAMILIES)[number];
  adversarialCaseId: string;
}

/** A capability the map can see but never turns into a rule — reported for review only. */
interface ObservableControl extends ControlBase {
  ruleGeneratable: false;
}

export type CapabilityControl = GeneratableControl | ObservableControl;

export const CAPABILITY_CONTROLS: Record<(typeof SINK_KINDS)[number], CapabilityControl> = {
  db: {
    setup: 'import { Pool } from "pg";\nconst pool = new Pool();',
    control: 'pool.query(req.body.sql);',
    deps: ['pg'],
    ruleGeneratable: true,
    expectRole: 'sql',
    expectFamily: 'sql-injection',
    adversarialCaseId: 'adv/inferred-db-receivers',
  },
  fs: {
    setup: 'import fs from "node:fs";',
    control: 'fs.readFileSync(req.body.path);',
    deps: [],
    ruleGeneratable: true,
    expectRole: 'path',
    expectFamily: 'path-traversal',
    adversarialCaseId: 'adv/lookalike-exports',
  },
  http: {
    setup: '',
    control: 'fetch(req.body.url);',
    deps: [],
    ruleGeneratable: true,
    expectRole: 'url',
    expectFamily: 'ssrf',
    adversarialCaseId: 'adv/shadowed-globals',
  },
  exec: {
    setup: 'import { exec } from "node:child_process";',
    control: 'exec(req.body.cmd);',
    deps: [],
    ruleGeneratable: true,
    expectRole: 'command',
    expectFamily: 'command-injection',
    adversarialCaseId: 'adv/lookalike-exports',
  },
  eval: {
    setup: '',
    control: 'eval(req.body.code);',
    deps: [],
    ruleGeneratable: true,
    expectRole: 'code',
    expectFamily: 'code-injection',
    adversarialCaseId: 'adv/local-eval-lookalikes',
  },
};
