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
export const CAPABILITY_VERSION = '1.6.0';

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

/** How a library builds the paths it registers, for `LIBRARY_ROUTE_REGISTRARS[].registration`. */
export const LIBRARY_ROUTE_REGISTRATIONS = ['model-resource', 'service'] as const;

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
