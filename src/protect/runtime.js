// @patchstack/protect — "Protect = respond".
//
// One entry point that composes the node-waf engine + adapters with:
//   - a rule source: an explicit bundle, or fetched from the Patchstack API (token),
//     with a disk cache so the engine keeps working on last-known-good if the API is down
//   - execution modes: 'dry-run' (detect + log, never block — the safe onramp) and 'block' (enforce).
//     This API's default is 'dry-run'. NOTE the scaffolded guard (`patchstack-connect protect`)
//     deliberately passes mode: 'block' and only drops to dry-run when PATCHSTACK_MODE=dry-run — so an
//     installed guard ENFORCES by default even though this constructor's default doesn't. Precedence:
//     PATCHSTACK_MODE env > API `enforcement` > options.mode > dry-run.
//   - fail-open rule evaluation: a rule/engine error never blocks (or crashes) a request. Where the guard
//     fails open *without* inspecting AND KNOWS IT (body caps, live streams, binary bodies, a resolver
//     the fetch pre-screen could not use) it is counted and reported — see `protection.coverage()` /
//     the `onSkip` option. It is not a measure of everything unscreened: an outbound call can miss the
//     address check without this guard being able to tell, so zero is not a claim that nothing was.
//
// Runtime guards: .express(), .node(), .fetch(handler) / .fetchGuard() — same policy,
// every runtime an AI builder deploys to.
// Vendored node-waf engine (this package is self-contained — no @patchstack/node-waf dep).
import { peerTrustedAsProxy, readTrustPolicy, resolveClientIp } from './client-ip.js';
import { RuleEngine } from './engine/index.js';
import { matchValue, walkLeaves, safeRegExp, jwtClaimSpans } from './engine/engine.js';
import { requestField, REQUEST_TARGET } from './engine/normalizer.js';
import { captureValues, createPlanCache, permitsAnything } from './capture-plan.js';
import { PulseRuleClient } from './engine/pulse-client.js';
import { evaluateFetchRequest, fromFetchRequest, malformedMultipartResponse } from './engine/fetch.js';
import { drainAfterResponse, evaluateNodeRequest, fromNodeRequest, malformedMultipart, readRequestBody, shapeNodeRequest, unsupportedCharset } from './engine/node.js';
import { RequestResolver } from './engine/request.js';
import { appendOwn, setOwn } from './engine/own.js';
import { credentialHeaderNames, installEgressGuard } from './egress.js';
import { parseCredentialOrigins } from './credential-origins.js';
import { serviceFetch } from './unscreened-fetch.js';
import { outsideRender } from './outside-render.js';
import { DEFAULT_RESPONSE_RULES, DEFAULT_EGRESS_RULES } from './defaults.js';
import { renderBlockPage } from './block-page.js';
// Rule lifecycle (source / tiered store / refresh) lives in ./rules/ — this file stays focused on
// composing the engine + guards and running the three screening phases.
import { parameterProblem } from './rules/contract.js';
import { makeStore, nodeBuiltin } from './rules/store.js';
import { HOLD_PROBE_RULES, resolveRules } from './rules/source.js';
import { startRefresh, startRecovery, makeRefreshHandler, serialise } from './rules/refresh.js';
import { createDetectionReporter } from './detections.js';
import { createLiveReporter, publicOriginOf } from './live-report.js';
import { reportingState } from './reporting-state.js';
import { hardensWithoutBody, readsOnlyResponseHeaders } from './response-hardening.js';
import { notify } from './notify.js';
import { createMetadataReports, createUpgradeScreens, vitePlugin } from './node-servers.js';
import { SOURCE_REQUEST } from './supabase-guard.js';
import { createFirewallLogReporter, resolveApiBase, telemetryEnabled } from './firewall-log.js';
import { canonicalBuildId, readBuildStamp } from '../build-id.js';
import { activationResponse, ACTIVATION_HEADER } from './activation.js';
import { requestRefresh, SYNC_HEADER } from './rules/request-refresh.js';
import { monotonicNow } from './engine/rule-request.js';
import { endStartupProbes, linkedProbeOwners, probeCapability, probeCoverage } from './probes/link-table.js';
import { probeSelfTest, recordSelfTest, recordedSelfTest, uninstrumentedEntryBundle } from './probes/self-test.js';
import { startStalenessCheck } from './probes/staleness.js';
import { bundledRulesReader } from './rules/reader.js';
import { functionGuard, inFunction as runsInFunction, noteGuardBuild, SELF_STARTED } from './probes/start-state.js';
import { instrumentedCodePresent, instrumentedCodeRegistered, isProxyValue, PROBE_BLOCKED_CODE, probeCanaryRegistered, probesSwitchedOff } from './probes/core.js';
import { noteHostEnvironment } from './probes/switch.js';
import { loadProbeRuntime, probeRuntime } from './probes/load.js';
import { refuseResponse } from './probes/refuse.js';
import { runFollowed } from './probes/request-steps.js';

/** A request opened on the probe runtime the process shares, for a protection whose rules another holds. */
const sharedProbeRequests = {
  run(request, fn, req) {
    const ps = probeRuntime({ load: false });
    return ps ? runFollowed(ps, request, fn, req) : fn();
  },
};

// Linking a protection to the probe runtime (`probes/link-protection.js`) loads with the runtime, only for a
// guard that links probes: a guard that never does never evaluates it.
let probeLink = null;
function loadProbeLink() {
  return Promise.all([loadProbeRuntime(), import('./probes/link-protection.js')]).then(([runtime, link]) => {
    probeLink = link;
    return runtime;
  });
}

// Supabase-tunnel guard for AI-builder apps (Lovable / TanStack Start + Supabase).
export { createSupabaseGuard, GUARD_PATH } from './supabase-guard.js';
export { BodyReadError, readBoundedBody } from './bounded-body.js';
export { JsonBodyError, readBoundedJsonBody } from './bounded-json-body.js';
export { createGraphQLBudget } from './graphql-budget.js';
export { createResolvedRouteGuard } from './resolved-route.js';
export { createRedirectPolicy } from './redirect-policy.js';
export { createOutputProjection, OutputProjectionError } from './output-projection.js';
export { createWebSocketAdmission } from './websocket-admission.js';
// The seam side of `protect --check --runtime`. Exported because a scaffolded guard is a file in the
// app, and it has to be able to answer a verification request without carrying the logic itself.
export { sentinelAnswer, VERIFY_HEADER } from './verify-sentinel.js';

// Per-site live rule client (Patchstack for JavaScript). Re-exported for callers/tests that want to use it directly.
export { PulseRuleClient };
export { createSseSerializer } from './sse-serializer.js';
// Dormant probes (experimental, opt-in): the runtime that switches probes inside instrumented dependencies
// on and off. See `probes/runtime.js`; the instrumentation itself is `@patchstack/connect/probes`. The
// runtime is loaded when it is used (see `probes/load.js`), so a guard without probes does not carry it.
export {
  activateProbeRules,
  configureProbes,
  deactivateProbeRules,
  findProbes,
  installProbeRuntime,
  probeStatus,
  runInProbeRequest,
} from './probes/api.js';
export { ProbeBlockedError, PROBE_BLOCKED_CODE, PROBE_MAP_FILE } from './probes/core.js';
export { startProbeRules } from './probes/link-startup.js';
export { startGuardProbeRules } from './rules/startup.js';

// Server-function guard. Modern Lovable apps mutate data through TanStack server functions
// (browser → server fn → server-side Supabase client), which bypass the browser-side tunnel the
// Supabase guard relies on. This inspects the decoded server-fn call args against the SAME policy
// by feeding them through fetchGuard (the args become the request body, so the engine resolves
// `post.<field>` exactly as it does for a tunneled Supabase insert). Returns a block receipt
// { rule?, message } to throw on, or null to allow (also null in dry-run — the detection is still
// recorded by fetchGuard). Fail-open on any error.
export function createServerFnGuard({ protection }) {
  const guard = protection.fetchGuard();
  return async (data) => {
    let res;
    try {
      const req = new Request('https://patchstack.local/_serverfn', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(data ?? {}),
      });
      res = await guard(req);
    } catch {
      return null; // fail open
    }
    if (!res) return null; // allowed (or dry-run)
    let body = {};
    try {
      body = await res.clone().json();
    } catch {
      /* non-JSON block response */
    }
    return { rule: body.rule, message: body.message || 'Blocked by Patchstack' };
  };
}

/**
 * An option that has to be a list: the value when it is one, the default when it is absent, and the
 * default plus a report when it is neither.
 *
 * Every shape a caller can pass reaches one of those three outcomes, and which one never depends on
 * what the value could be read AS. The engine's own policy for that phase is what applies, exactly as
 * it does when nothing was configured, and the option is named in the report so the mistake is visible
 * rather than absorbed.
 *
 * Ignored rather than adapted: reading one string as a one-element list is a guess about policy, and
 * "the host you named is allowed" and "no host is allowed" are different policies.
 *
 * The report is the whole of the guard's answer, because `createProtection` does not refuse a
 * configuration: a construction that throws is a request that fails, or an application that does not
 * start, depending on where the seam holding it builds it.
 */
function listOption(value, fallback, name, onError) {
  // Absent means `undefined`, and nothing else. The declared type is a list or nothing, so `null` is a
  // value someone wrote, and a value someone wrote and the guard silently discarded is the outcome this
  // whole function exists to avoid.
  if (value === undefined) return fallback;
  if (Array.isArray(value)) return value;
  notify(onError, new Error(`patchstack: \`${name}\` has to be an array; the value configured is ignored`), 'onError');

  return fallback;
}

/**
 * How long `fetchGuard()` waits for a block's detection to be delivered before returning the 403, on a
 * runtime with no execution context to defer the send to. Long enough for a normal POST to land, short
 * enough that a slow or unreachable endpoint does not noticeably hold an attacker's block.
 */
const DETECTION_REQUEST_DELIVERY_MS = 2_000;

/**
 * How long a detection may sit queued on the request seam before a request delivers it itself. A detection
 * older than this means the background flush has not run — the signature of a host that freezes between
 * requests, where the flush timer never fires — so a later request drains it. Comfortably above the
 * reporter's default flush interval, so on a live server the timer always delivers first and batching is
 * untouched: this only ever fires where the timer could not.
 */
const DETECTION_STALE_MS = 10_000;

/**
 * How often a serving guard re-checks its rules in the background, between the request-triggered refreshes
 * a request waits for. A host can run many copies of the app (Cloudflare Workers), each holding its own
 * rules, and only a request reaches every copy: this brings a rule change to all of them within that time,
 * without any request waiting for it. An unchanged answer is a bodiless 304.
 */
const BACKGROUND_CHECK_MS = 30_000;

/**
 * The rule refresh interval a guard with a live source uses when `refreshMs` is not set. Without one, a guard
 * wired by hand would fetch its rules once at boot and never again. `refreshMs: 0` turns refreshing off.
 */
const DEFAULT_LIVE_REFRESH_MS = 300_000;

/**
 * Rules older than this are reported as stale: the rules service has not delivered or confirmed them for
 * that long, so a rule published since may be missing.
 */
const RULE_AGE_WARNING_MS = 24 * 3_600_000;

/**
 * A Vite plugin that screens the dev server (`vite`) and the preview server (`vite preview`). See
 * `node-servers.js`. Vite itself is never imported.
 */
export function createVitePlugin(options = {}) {
  return vitePlugin(createProtection, options);
}

/** What a protection built for its probe rules alone is asked before each request (`probes/self-start.js`). */
export const REQUEST_REFRESH = Symbol.for('@patchstack/connect.requestRefresh');

export function createProtection(options = {}) {
  return functionGuard(options, () => createGuard(options));
}

async function createGuard(options) {
  // A guard runs the probe rules from here: any that started themselves without one give way to it.
  const built = noteGuardBuild(options);
  let protection = null;
  try {
    protection = await buildProtection(options);
    return protection;
  } finally {
    built(protection !== null);
  }
}

async function buildProtection(options) {
  // A copy of the runtime cache entry (`{ bundle, etag, … }`) passed as `rules` is read as the bundle it holds.
  if (options.rules && !Array.isArray(options.rules) && !Array.isArray(options.rules.firewall)
    && options.rules.bundle && Array.isArray(options.rules.bundle.firewall)) {
    options = { ...options, rules: { ...options.rules.bundle, ...(options.rules._patchstack ? { _patchstack: options.rules._patchstack } : {}) } };
  }
  // The guard's own calls to the service it is configured with (rules and their refresh, the token
  // exchange, detection, live and firewall-log reports) go beneath its own egress screen, so screening the
  // application's outbound calls never refuses them, whatever address the configured service has. A
  // `fetchImpl` or `ruleFetchImpl` the caller gives is used as given.
  options = { ...options, fetchImpl: options.fetchImpl ?? serviceFetch, ruleFetchImpl: options.ruleFetchImpl ?? serviceFetch };
  const localBuildId = options.buildId != null ? canonicalBuildId(options.buildId) : readBuildStamp(options.rules);
  // A refresh cannot acquire the identity of source files changed underneath this loaded guard.
  options = { ...options, ...(localBuildId ? {buildId:localBuildId} : {}),
    ...(options.rules && !Array.isArray(options.rules) ? {rules:{...options.rules,_patchstack:{...options.rules._patchstack}}} : {}),
  };
  // Probe rules apply by default where instrumented code has already loaded: instrumenting dependencies (a
  // build plugin, the load-time hooks, `probes instrument`) is the opt-in. `probes: false` keeps them off,
  // and a protection created while another one in the process applies probe rules leaves them to it.
  const autoProbes = options.probes === undefined && instrumentedCodePresent() && linkedProbeOwners() === 0;
  // Not decided once for good: where no instrumented code has loaded yet, delivered probe rules are held
  // (validated, never run) and the guard links when instrumented code appears, on a later refresh.
  let probesAwaited = options.probes === undefined && !probesSwitchedOff() && !instrumentedCodePresent();
  if (autoProbes) options = { ...options, probes: true };
  else if (probesAwaited) options = { ...options, [HOLD_PROBE_RULES]: true };
  // Switched off by the environment by the time the protection is built (an entry that loads its `.env`
  // after the guard's module has): the probe rules the guard applied as it loaded end now, not once the
  // first rules arrive.
  if (probesSwitchedOff()) endStartupProbes();
  // The probe runtime, loaded only for a guard that links probes (instrumented code, or `probes` set); a
  // guard holding probe rules loads it when rules arrive (see `resolveRules`). Awaited before the first
  // rule fetch, which reports the instrumented code it finds.
  const probeRuntimeLoad = options.probes ? loadProbeLink().then(() => true, (error) => {
    notify(options.onError, new Error(`Patchstack: the probe runtime could not be loaded, so probe rules do not run (${error?.message ?? error})`), 'onError');
    return false;
  }) : null;
  const onError = options.onError;
  // Every list option is read here, once. Their readers run more than once — the egress guard and the
  // request-phase check both want `allowHosts`, and the rules are rebuilt on every refresh — and a
  // configuration mistake does not change while the process lives, so reading it per use would report
  // the same immutable mistake for as long as the guard runs.
  // Hosts the egress guard lets through whatever the rules say: the option's, and `PATCHSTACK_EGRESS_ALLOW`
  // (comma-separated) for a deployment whose options cannot change.
  const envAllow = typeof process !== 'undefined' && typeof process.env?.PATCHSTACK_EGRESS_ALLOW === 'string'
    ? process.env.PATCHSTACK_EGRESS_ALLOW.split(',').map((h) => h.trim()).filter(Boolean)
    : [];
  const allowHosts = [...listOption(options.allowHosts, [], 'allowHosts', onError), ...envAllow];
  const configuredResponseRules = listOption(options.responseRules, DEFAULT_RESPONSE_RULES, 'responseRules', onError);
  const configuredEgressRules = listOption(options.egressRules, DEFAULT_EGRESS_RULES, 'egressRules', onError);
  // The guard's own egress rules apply where it was asked to screen egress, or given egress rules.
  const localEgressApplies = options.egress !== undefined || options.egressRules !== undefined;
  // `PATCHSTACK_EGRESS=0` keeps the egress guard off whatever the options say, `egress: true` included.
  const egressOff = options.egress === false || egressSwitchedOff();
  const userOnDetect = options.onDetect ?? defaultOnDetect;

  // Report enforced blocks via existing connector POST /api/logs/log (WP path).
  // Needs api_key from provision / PATCHSTACK_API_KEY / the config files.
  // Opt out: PATCHSTACK_TELEMETRY=off. Never embed api_key in the public widget.
  const apiKey = await resolveApiKey(options);
  const firewallLog =
    apiKey && telemetryEnabled() && options.reportFirewallLog !== false
      ? createFirewallLogReporter({
          apiKey,
          apiBase: resolveApiBase(options.pulseRulesUrl ?? options.baseUrl),
          sourceHost: options.sourceHost,
          fetchImpl: options.fetchImpl,
        })
      : null;

  // Every detection, enforced or not, to the Patchstack for JavaScript detections endpoint. Distinct from the block log
  // above: that records what was STOPPED, in the WordPress-compatible shape; this records what a rule
  // WOULD have stopped, which is otherwise unobservable for a rule carrying `enforcement: dry-run`.
  // Minimal payload by design; see `detections.js`.
  let detections = null;
  // Dormant probes, when `probes` is set (linked once the first bundle is in). A downstream handler runs as
  // part of its request, so a blocking probe rule throws only where a request handler can answer it.
  let probes = null;
  //
  // `fetch(handler)` awaits the handler (`awaited`). On the Node and Express path the caller may not:
  // there a block that comes back out of `next` is answered with the 403 here rather than thrown on.
  // Where another protection in the process holds the probe rules (a guard built twice, as a Next.js app
  // builds it in two layers), this one's requests still open on the shared runtime, so those rules block
  // in them.
  const probeRunner = () => probes ?? (options.probes !== false && linkedProbeOwners() > 0 ? sharedProbeRequests : null);
  const probeRequest = (method, url, fn, response, awaited = false, onBlock = null, req = null) => {
    const runner = probeRunner();
    if (!runner) return fn();
    let path = null;
    try {
      path = typeof url === 'string' ? (url.startsWith('/') ? url : new URL(url).pathname).split('?')[0].slice(0, 512) : null;
    } catch {
      path = null;
    }
    const described = { method: typeof method === 'string' ? method : null, path, ...(req ? { host: () => requestHostFields(req, peerOf), inputs: requestInputsOf(req) } : {}) };
    if (!response) return runner.run({ ...described, awaited: true, ...(onBlock ? { onBlock } : {}), ...(req?.signal ? { signal: req.signal } : {}) }, fn);
    const answered = (err) => {
      if (err?.code !== PROBE_BLOCKED_CODE) throw err;
      answerProbeBlock(response);
      return undefined;
    };
    // The 403 goes out when the probe blocks, before Express or the app can answer the error with a page
    // of its own. Where the router does not await the handler (`awaited`), a block in a promise continuation
    // throws only where its rejection can be kept from ending the process (`contained`), as in the server
    // seam's own request. The request that builds the guard has no other: the seam goes in with the guard.
    let result;
    try {
      result = runner.run({ ...described, response, awaited: true, contained: !awaited, onBlock: () => refuseResponse(response) }, fn, req);
    } catch (err) {
      return answered(err);
    }
    return result && typeof result.then === 'function' ? Promise.resolve(result).then(undefined, answered) : result;
  };
  // What a rule fetch says about probes: the capability unless they are off (`probes: false` or
  // PATCHSTACK_PROBES), the instrumented code loaded (or why there is none), and where the probe rules stand.
  // Where the rule state cannot be read, the fetch goes without it: a refresh must never stop on it, or the
  // guard would keep its rules for good, a withdrawal or probes_off included.
  const probeRuleState = () => {
    try {
      return probes?.activationState() ?? null;
    } catch {
      return null;
    }
  };
  const probeFetchState = () => (options.probes || options[HOLD_PROBE_RULES]
    ? { capability: probeCapability(), coverage: probeCoverage({ list: options.reportDetections !== false, site: siteSources() }), state: probeRuleState() }
    : null);
  // How long a detect-only detection may sit on the request seam before a request delivers it rather than
  // the background flush (see DETECTION_STALE_MS). Configurable so a test need not wait out the real window.
  const detectionStaleMs = Number.isFinite(options.detectionStaleMs) ? Math.max(0, options.detectionStaleMs) : DETECTION_STALE_MS;
  // When the oldest queued detection was first seen pending by a request, so a request can tell a buffer the
  // background flush has drained from one it has abandoned. Held per protection, not per `fetchGuard()`:
  // the shipped middleware templates call `protection.fetchGuard()(request)` on every request, so state
  // kept on the returned guard would start over each time and never reach the staleness window.
  let detectPendingSince = null;

  /**
   * The rule as a callback sees it: its identity, and nothing that carries policy.
   *
   * `onDetect` documents `rule` as `{ id, category }`, and that is what this returns. The rule the engine
   * matches with IS the policy in force, and enforcement lives in its nested parts — `rule_v2`, `when`,
   * and the match and action objects inside them — so handing out the object, or any copy that still
   * shares them, lets a callback change what every later request through this guard is screened for.
   *
   * Projected rather than cloned because this runs on every detection, which an attacker can drive. A
   * deep clone would allocate the whole rule per detection to hand back fields the contract does not
   * promise. The internal reporters keep reading the real rule; only the callback's view is narrowed.
   */
  const ruleIdentity = (rule) => ({ id: rule?.id, category: rule?.category });

  const onDetect = (detection) => {
    // What the platform is told is the engine's account of the request, and a host callback cannot change
    // it. A synchronous callback that replaced `ip`, `clientIpSource`, `rule` or `path` would otherwise
    // decide what the platform is told a rule matched and who it matched — silently, and
    // indistinguishably from a correct report.
    //
    // The callback gets its own object, so what it writes reaches nothing else; each internal reporter
    // builds its own record from the detection itself. Reading before the callback runs is not what
    // carries this — it is defence in depth for the case where the copy is later weakened.
    if (detections) detections.record(detection);
    if (firewallLog && detection?.mode === 'block') {
      firewallLog.record({
        rule: detection.rule,
        method: detection.method,
        path: detection.path,
        ip: detection.ip,
        userAgent: detection.userAgent,
      });
    }

    // Without `capture`: the documented callback carries the rule's identity and the request's own
    // metadata, and a host already holds the request these values came from. Widening it to forward
    // evidence is a decision about the callback contract, not a side effect of collecting any.
    const { capture: _evidence, ...forCallback } = detection ?? {};
    notify(
      userOnDetect,
      {
        ...forCallback,
        ...(typeof forCallback.message === 'string' ? { message: messageForMode(forCallback.message, forCallback.mode) } : {}),
        ...(detection?.rule ? { rule: ruleIdentity(detection.rule) } : {}),
      },
      'onDetect',
    );
  };

  // Node's own HTTP module where there is one, so a held `writeHead` can be judged by Node itself. Loaded
  // here rather than imported: this module also runs on runtimes that have no `node:http`.
  const nodeHttp = await import('node:http').then((m) => m.default ?? m, () => null);

  // One tiered store (memory → filesystem/pluggable) shared by the initial load and every refresh.
  const store = makeStore(options);
  // Startup must not hang on the network: hosted platforms (Replit et al.) fail a deploy whose health
  // check is slow, and the guard can always boot from last-known-good / the bundled fallback. Refreshes
  // keep the full budget. Override with { bootTimeoutMs }. In a hosted function a visitor's request waits
  // for it, and one more in each function the request passes (a proxy, then the route): less there.
  const inFunction = runsInFunction();
  const bootTimeoutMs = Number(options.bootTimeoutMs) > 0 ? Number(options.bootTimeoutMs) : inFunction ? 2_000 : 5_000;
  // One deadline for everything boot waits on: the credential exchange, the rules request, and the second
  // attempt with the bundled reader when the key is refused. Each resolution gets what is left of it.
  const bootDeadline = monotonicNow() + bootTimeoutMs;
  const bootBudget = () => Math.max(1, Math.ceil(bootDeadline - monotonicNow()));
  // Resolved once and threaded through ctx: reading it is a filesystem hit on
  // runtimes that have one, and refreshes should not repeat it.
  // `let`: both are replaced when the site refuses the key (see `leaveRefusedKey`).
  let pulseAuth = await resolvePulseAuth(options);
  // Rules are fetched with the site credential when there is one, and otherwise with the read-only
  // rules-reader shipped in the guard's own rules file — the case of a published app built without the
  // site credential. The reader is used for nothing else: reporting and the activation responder need
  // the site credential, and without it they stay off.
  const reader = bundledRulesReader(options.rules);
  let rulesAuth = pulseAuth ?? reader;
  // Set when Patchstack refused the key for this site and the guard went on with the reader instead.
  let keyRefused = false;
  // A site UUID with no credential behind it, said out loud ONCE at boot.
  //
  // Resolution reads the config files, so it needs a filesystem and a working directory. The
  // runtimes this guard is built for do not all have one: on a Worker or an edge function the file is
  // absent and only `PATCHSTACK_PULSE_AUTH` / `PATCHSTACK_API_KEY` can carry the credential.
  //
  // Every site-addressed Patchstack for JavaScript endpoint requires a verified, site-bound credential; only a first-time
  // provisioning call is anonymous. So a missing credential is not a future problem — the rules fetch is
  // refused now. And the refusal is invisible, because a failed fetch fails open onto the cached or
  // bundled bundle: the guard then screens every request, reports healthy, and never receives another
  // rule. That silence is the whole problem — an app protected by rules frozen at install time looks
  // exactly like an app protected by current ones.
  //
  // A warning, not a throw. Booting is protection; refusing to boot over a missing credential would
  // trade a stale rule set for no rule set at all.
  if (options.siteUuid && !rulesAuth) {
    const message =
      'Patchstack: this guard has no credential for site ' +
      options.siteUuid +
      ', so it cannot fetch rule updates or report attacks, and keeps the rules it was given. ' +
      'No key is needed for this: the guard rules file that `npx @patchstack/connect setup` keeps current carries a ' +
      'read-only rules credential (`_patchstack.rules_reader`). Pass that file as `rules` and run setup again. ' +
      'Do not ask anyone for a key in a hosted builder. On a host you manage yourself, PATCHSTACK_API_KEY ' +
      '(or { pulseAuth }) also works.';
    notify(onError, new Error(message), 'onError');
    console.warn(message);
  }
  // The state sent on the fetch, computed from what is knowable before it: the store says whether the
  // platform has ever delivered rules here, which is the honest origin at the moment of asking. The
  // resolved state is recomputed from the actual origin immediately after, and every later fetch carries
  // whatever the guard is in by then.
  const cachedOrigin = async () => {
    const prior = await store.read();
    if (prior?.bundle) return 'cache';

    return options.rules ? 'bundled' : 'empty';
  };
  const stateFor = (origin) =>
    reportingState({
      siteUuid: options.siteUuid,
      ruleOrigin: origin,
      hasCredential: Boolean(pulseAuth),
      // An app deployed without the key reports on the bundled read-only credential; its events are
      // stored unverified. `rulesAuth` is that credential when no key resolved.
      readerCredential: Boolean(rulesAuth) && !pulseAuth,
      configOptOut: options.reportDetections === false,
    });

  // Read once and reused below, so the state reported on the fetch and the state compared against the
  // settled one are the same value rather than two reads of a store the fetch has since written to.
  const preFetchState = stateFor(await cachedOrigin()).state;
  // The site's own hostnames and values for probe rules (`$site.…`): the platform's and the local
  // configuration's, resolved once; the bundle's join them at each apply. Never the request's own host.
  // The merging code loads with the probe rules it serves (site-kit.js): a guard that runs none carries
  // none of it at startup. Probes linked later (`linkAwaitedProbes`) load it then.
  let siteMerge = null;
  let platformSite = [];
  let localSite = null;
  const loadSiteMerge = async () => {
    if (siteMerge) return;
    try {
      const { siteKit: kit } = await import('./probes/site-kit.js');
      const env = typeof process !== 'undefined' ? process.env : undefined;
      platformSite = kit.platformHosts(env);
      localSite = kit.localSite(options, await readSiteConfig(options, kit), env);
      siteMerge = kit;
    } catch {
      // Not loadable: the site is the bundle's alone, as merged below.
    }
  };
  if (options.probes || options[HOLD_PROBE_RULES]) await loadSiteMerge();
  // `$request.host` takes the forwarded host only from a peer the `trustedProxy` policy trusts.
  const trustProxyForHost = readTrustPolicy(options.trustedProxy) !== null ? (peer) => peerTrustedAsProxy(options.trustedProxy, peer) : false;
  // The site's hostnames and values delivered with the rules last applied.
  let deliveredSite = null;
  let probesOffSaid = false;
  const mergedSite = () => siteMerge?.mergeSite({ bundle: deliveredSite, platform: platformSite, local: localSite }) ?? null;
  const siteSources = () => mergedSite()?.sources ?? [];
  const probeRuntimeLoaded = probeRuntimeLoad ? await probeRuntimeLoad : false;
  // A key that this site refuses can never fetch its rules or report for it: a revoked key, or one made for
  // another project, such as a copy of the app that registered a site of its own and kept that site's key
  // beside this site's UUID. A guard holding it is silently frozen on the rules it has. The reader in the
  // rules file was issued for THIS site, so the guard goes on exactly as an app deployed without the key does.
  // True when it did so now, which is once at most: asked at boot, and after a refresh the service refused.
  const refusesKey = (source) => Boolean(pulseAuth && reader) && reader !== pulseAuth && /^API returned 40[13]$/.test(source?.reason ?? '');
  const leaveRefusedKey = (source) => {
    if (!refusesKey(source)) return false;
    const message =
      'Patchstack: the API key this guard found was refused for site ' + options.siteUuid +
      ': it is invalid, revoked, or made for another project. The guard is fetching rules and reporting with the read-only ' +
      'credential in its rules file instead. Run npx @patchstack/connect login in the project and redeploy ' +
      'to replace the key.';
    notify(onError, new Error(message), 'onError');
    console.warn(message);
    keyRefused = true;
    pulseAuth = undefined;
    rulesAuth = reader;
    return true;
  };
  let bundle = await resolveRules(options, store, {
    probes: probeFetchState(),
    timeoutMs: bootBudget(),
    boot: true,
    pulseAuth: rulesAuth,
    egress: !egressOff,
    detectionState: preFetchState,
  });
  if (leaveRefusedKey(bundle.source)) {
    bundle = await resolveRules(options, store, {
      probes: probeFetchState(),
      timeoutMs: bootBudget(),
      boot: true,
      pulseAuth: rulesAuth,
      egress: !egressOff,
      detectionState: stateFor(await cachedOrigin()).state,
    });
  }
  // Reports the live deployment from the running server (host, and build when the guard carries one), so a
  // server-rendered app registers as deployed without waiting for a browser to load the widget. Uses the
  // same credential the rules fetch does; a no-op without one, or without a site.
  const newLiveReporter = () => createLiveReporter({
    siteUuid: options.siteUuid,
    pulseAuth: rulesAuth,
    baseUrl: options.pulseRulesUrl,
    fetchImpl: options.fetchImpl,
    buildId: localBuildId,
  });
  let liveReporter = newLiveReporter();
  let synchronization = bundle.synchronization ?? null;
  let lastCheckedAt = bundle.source?.ok ? Date.now() : null;
  // When the rules service last delivered or confirmed the rules in force, as resolved: the cache entry's
  // stamp, the stamp setup writes into a bundled rules file, or now for a fresh answer. Null when unknown.
  let rulesFetchedAt = typeof bundle.fetchedAt === 'number' ? bundle.fetchedAt : null;
  let requestRefresher = null;
  let refreshStopped = false;

  /**
   * Where the rules in force came from, and whether the last resolution was clean.
   *
   * With a live source, rules that are not current are a protection gap the application may not know it
   * has: a failed fetch, a rejected update and held build-scoped rules are all reported through
   * `onError`, and without one they were reported nowhere. So when no `onError` is given, each distinct
   * cause is written to the console once — enough to be seen, without repeating on every refresh.
   */
  let ruleSource = { ...(bundle.source ?? { ok: true, origin: 'empty' }) };
  const warnedSources = new Set();
  const hasLiveSource = Boolean(options.siteUuid || options.token);
  const noteRuleSource = (source) => {
    ruleSource = { ...(source ?? { ok: true, origin: ruleSource.origin }) };
    if (!hasLiveSource || typeof onError === 'function' || ruleSource.ok !== false || ruleSource.interrupted === true) return;
    const prerenderingInNextBuild = typeof process !== 'undefined' && process.env?.NEXT_PHASE === 'phase-production-build';
    if (prerenderingInNextBuild) return;
    const cause = `${ruleSource.origin}:${ruleSource.reason ?? ''}`;
    if (warnedSources.has(cause)) return;
    warnedSources.add(cause);
    const running =
      ruleSource.origin === 'cache'
        ? 'the last rules it received'
        : ruleSource.origin === 'bundled'
          ? 'its bundled fallback rules'
          : 'no rules at all';
    console.warn(
      `[patchstack] the guard's rules are not current (${ruleSource.reason ?? 'the rules source did not answer'}); ` +
        `it is running on ${running}. Pass { onError } to handle this yourself.`,
    );
  };
  noteRuleSource(bundle.source);
  // Rules the service has not delivered or confirmed for a long time, said once per stale spell. A guard that
  // cannot reach the rules service otherwise runs its last rules indefinitely, which looks exactly like
  // running current ones.
  let staleWarned = false;
  const noteRuleAge = () => {
    if (!hasLiveSource || rulesFetchedAt === null) return;
    const age = Date.now() - rulesFetchedAt;
    if (age <= RULE_AGE_WARNING_MS) {
      staleWarned = false;
      return;
    }
    if (staleWarned) return;
    staleWarned = true;
    const message =
      `Patchstack: the guard's rules were last delivered or confirmed by the rules service ` +
      `${Math.floor(age / 3_600_000)} hours ago (${new Date(rulesFetchedAt).toISOString()}); rules published since ` +
      'then are not in force. Check that the app can reach the Patchstack API and has a working credential.';
    if (typeof onError === 'function') notify(onError, new Error(message), 'onError');
    else console.warn(`[patchstack] ${message}`);
  };
  noteRuleAge();
  // ON by default for an enrolled site running Patchstack-delivered rules, and off otherwise — a local
  // install and a guard running its own bundle send nothing. That default is a change in what an
  // installed app does on the network, so it is disclosed in `AGENT-INSTALL.md` and in the option
  // documentation rather than being inferred from behaviour.
  //
  // It needs a credential. The detections endpoint is site-addressed and site-bound-token-only, so a
  // reporter built without one queues events, posts them, and is refused — spending an outbound request
  // per batch to accomplish nothing, while `reportDetections: true` in the config says reporting is on.
  // Refusing to build it is the honest outcome; `protection.detectionReporting` says which it is.
  //
  // Derived from enrolment rather than from a config flag: reporting is on for a site the platform
  // manages, and off everywhere else. `reportingState` holds the whole decision so every combination is
  // enumerable in a test instead of reachable only by constructing a guard.
  let detectionReporting = 'not-enrolled';
  /**
   * The origin of the rules in force.
   *
   * Held separately from the reported state so a request can carry a state derived FRESH from it. Sending
   * the previously reported state would mean an opt-out that appeared under a running guard was not
   * reported on the next request — only on the one after it.
   */
  let currentOrigin;

  /**
   * Bring reporting into line with the rules now in force.
   *
   * Called at boot and after every refresh, because the inputs are not all boot-time facts: a guard that
   * started on a failed fetch and fell back to its cached or bundled rules can receive platform rules on
   * a later refresh, and an opt-out can appear in the environment under a running process. A state fixed
   * at startup leaves the first case silent for the life of the process.
   *
   * The credential is resolved once at boot. Refused later, it gives way to the read-only one (`leaveRefusedKey`).
   *
   * Starts and stops the reporter accordingly. Stopping flushes what it holds — the events already
   * collected were collected while reporting was on, and dropping them would lose evidence rather than
   * decline to gather it.
   */
  const applyReportingState = async (origin) => {
    currentOrigin = origin;
    const next = stateFor(origin);
    const changed = next.state !== detectionReporting;
    detectionReporting = next.state;

    if (next.reports && !detections) {
      detections = createDetectionReporter({
        siteUuid: options.siteUuid,
        baseUrl: options.pulseRulesUrl,
        // The site key when present; otherwise the bundled read-only credential, which the detections
        // endpoint now accepts and the platform records as unverified.
        pulseAuth: pulseAuth ?? rulesAuth,
        // The bundle the guard is actually running, so a hit can be attributed to the rules that
        // produced it rather than to whatever is current when the report is read.
        rulesEtag: (await store.read())?.etag ?? null,
        fetchImpl: options.fetchImpl,
        flushMs: options.detectionFlushMs,
      });
    } else if (!next.reports && detections) {
      detections.stop();
      detections = undefined;
    }

    if (changed && next.state === 'unavailable-no-credential') {
      const message =
        'Patchstack: this site is enrolled and running managed rules, but no API credential resolved, ' +
        'so no security event could be delivered. Reporting is off.';
      notify(onError, new Error(message), 'onError');
      console.warn(message);
    }

    return next;
  };

  /**
   * Apply the settled state, and correct the platform if the request that just went out declared another.
   *
   * Both the boot fetch and every refresh declare a state BEFORE resolution decides where the rules came
   * from, so either can settle somewhere else. This is the single place that reconciles the two, so the
   * two paths cannot drift apart: a guard whose only refresh is a one-shot manual call would otherwise
   * leave the platform holding the pre-resolution answer for the life of the process.
   *
   * @param {'api'|'cache'|'bundled'|'empty'|undefined} origin
   * @param {string} declared the state carried by the request that produced `origin`
   */
  const applyAndAcknowledge = async (origin, declared) => {
    const settled = await applyReportingState(origin);
    if (settled.state !== declared && detections) detections.announce(settled.state);

    return settled;
  };

  await applyAndAcknowledge(bundle.source?.origin, preFetchState);
  // Mode is mutable so a Patchstack for JavaScript refresh can flip dry-run ↔ block when SaaS enables production.
  // Precedence: PATCHSTACK_MODE env (local override) > API enforcement > options.mode > dry-run.
  let mode = resolveMode(options, bundle);
  // Opt-in: without `probes`, delivered probe rules are ignored and instrumented code stays dormant.
  probes = options.probes && probeRuntimeLoaded && !(autoProbes && linkedProbeOwners() > 0) ? probeLink.linkProbes(options.probes, { onError, record: (detection) => detections?.record(detection), selfStarted: options[SELF_STARTED] === true }) : null;
  // Probe rules a guard applied as its module loaded are taken over by the protection that applies probe
  // rules (on its first bundle), and end here where this one applies none, unless a protection of this
  // process is linked already: they are that one's to take over, so they stay on without a break.
  if (!probes && !probesAwaited && linkedProbeOwners() === 0) endStartupProbes();
  // On Node, every request and upgrade the process's HTTP servers receive runs as a probe request, from
  // the first byte the server parses: routing, header and body parsing, and upgrade listeners that run
  // before any guard. `probes: { serverSeam: false }` leaves the servers alone.
  let releaseEntries = null;
  const beforeRequest = (request, context) => {
    const linking = linkOnRequest();
    const refresh = requestRefresher?.check(Boolean(request.headers?.[SYNC_HEADER]));
    if (refresh?.wait) return refresh.promise;
    if (refresh) hostWaitUntil(request, [context])?.(refresh.promise);
    return linking;
  };
  const installSeam = async () => {
    if (probes && nodeHttp?.Server && !(typeof options.probes === 'object' && options.probes.serverSeam === false)) {
      const runtime = await loadProbeRuntime().catch(() => null);
      if (!runtime || refreshStopped) return;
      runtime.installNodeServerSeam();
      // A hosted function runs a route no guard is wired into in a process of its own, frozen between
      // requests: only a request can bring its rules up to date there.
      // Probe rules that started themselves hold requests on their own, before this is built (`self-start.js`).
      if (options[SELF_STARTED] !== true) releaseEntries ??= runtime.holdEntryRequests(beforeRequest);
    }
  };
  await installSeam();
  // Instrumented code that loaded after this guard was built (a route imported lazily, a Worker that
  // loads a dependency with its route) links probes on the next request, or the next refresh, whichever
  // comes first, with the rules held so far.
  //
  // Where the guard holds probe rules and the app instruments its dependencies (the self-test's canary
  // carries a probe), or runs off Node (a Worker, an edge function: only a build puts probes there), it
  // links as soon as it holds them, before any request: a dependency that loads with the first request's
  // route is probed in that request, which runs as a probe request from its start.
  const heldProbeRules = () => Array.isArray(appliedBundle?.probes) && appliedBundle.probes.length > 0 && appliedBundle.probes_off !== true;
  const offNode = () => typeof globalThis.process?.versions?.node !== 'string' || globalThis.navigator?.userAgent === 'Cloudflare-Workers';
  const linkReady = () => instrumentedCodePresent() || (!probesSwitchedOff() && heldProbeRules() && (probeCanaryRegistered() || offNode()));
  const linkAwaitedProbes = async () => {
    if (!probesAwaited || probes || refreshStopped) return;
    if (!linkReady()) return;
    probesAwaited = false;
    if (linkedProbeOwners() > 0) {
      // Another protection in this process runs probe rules: this one stops claiming and holding them, and
      // leaves the startup rules to it.
      options = { ...options, [HOLD_PROBE_RULES]: false };
      return;
    }
    try {
      await loadProbeLink();
    } catch (error) {
      notify(onError, new Error(`Patchstack: the probe runtime could not be loaded, so probe rules do not run (${error?.message ?? error})`), 'onError');
      return;
    }
    if (probes || refreshStopped) return;
    options = { ...options, probes: true };
    await loadSiteMerge();
    if (probes || refreshStopped) return;
    probes = probeLink.linkProbes(true, { onError, record: (detection) => detections?.record(detection), selfStarted: options[SELF_STARTED] === true });
    // The probe rules of the bundle held so far apply now, not at the next refresh.
    applyBundle(appliedBundle);
    await installSeam();
  };
  // Run before a request is screened: null unless instrumented code has loaded since the guard was built.
  const linkOnRequest = () => (probesAwaited && !probes && !refreshStopped && linkReady()
    ? linkAwaitedProbes().catch((err) => notify(onError, err, 'onError'))
    : null);
  // Said once per pairing, in the app's own log: a mode set in the environment wins over the one chosen
  // on the platform, and nothing on the platform shows that it did.
  const warnedModeOverrides = new Set();
  const noteModeOverride = (delivered) => {
    const local = typeof process !== 'undefined' ? process.env?.PATCHSTACK_MODE : undefined;
    const chosen = delivered?.enforcement;
    if ((local !== 'block' && local !== 'dry-run') || (chosen !== 'block' && chosen !== 'dry-run') || local === chosen) return;
    if (typeof process !== 'undefined' && process.env?.NEXT_PHASE === 'phase-production-build') return;
    const pairing = `${local}>${chosen}`;
    if (warnedModeOverrides.has(pairing)) return;
    warnedModeOverrides.add(pairing);
    console.warn(
      `[patchstack] PATCHSTACK_MODE=${local} is set in this environment, so the guard runs in ${local}. ` +
        `The mode chosen in the Patchstack dashboard (${chosen}) is not applied. Remove PATCHSTACK_MODE to follow the dashboard.`,
    );
  };
  noteModeOverride(bundle);
  // Rule-derived runtime state. Held in `let` bindings the guard methods below close over, so a
  // refresh (see the loop near the end) can hot-swap the engines by reassigning them — the
  // egress interception and the protection object itself stay in place, no re-install.
  let requestRules;
  let responseRules;
  let egressRules;
  let screenCap; // max body we'll buffer/screen (rules can raise it)
  let engine;
  let responseRuleSet;
  let egressRuleSet;
  let deliveredRuleCount = 0;

  // Split the delivered ruleset by phase (default "request"), merging phase defaults +
  // per-call overrides. Detection is fully rule-driven — nothing hardcoded.
  // How many egress rules the last bundle delivered from the live rules service with its opt-in
  // (`egress_enabled`); with `egress` unset, the guard is installed while there are any (see
  // `syncLiveEgress`). Bundled rules, and live ones without the opt-in, never install it.
  let deliveredEgressCount = 0;
  let syncLiveEgress = () => {};
  // The bundle applied last (the boot one, then each refresh's), applied again where only the probe switch changed.
  let appliedBundle = bundle;
  const applyBundle = (delivered) => {
    appliedBundle = delivered;
    const incoming = delivered.firewall ?? [];
    deliveredRuleCount = incoming.length;
    requestRules = byPhase(incoming, 'request');
    responseRules = [...configuredResponseRules, ...byPhase(incoming, 'response')];
    screenCap = responseScreenCap(responseRules);
    // With `egress` left unset, only delivered egress rules apply: the guard is there for them alone.
    const deliveredEgress = byPhase(incoming, 'egress');
    egressRules = egressOff ? [] : [...(localEgressApplies ? configuredEgressRules : []), ...deliveredEgress];
    const liveOptIn = delivered.egress_enabled === true
      && (delivered.source?.origin === 'api' || delivered.source?.origin === 'cache');
    deliveredEgressCount = liveOptIn ? deliveredEgress.length : 0;
    engine = new RuleEngine({
      firewall: requestRules,
      whitelists: delivered.whitelists,
      whitelist_keys: delivered.whitelist_keys,
      onError,
    });
    // One engine per response rule so we can find ALL matches (to redact each). `action:
    // "redact"` masks the offending span(s); anything else withholds the whole response.
    responseRuleSet = responseRules.map((rule) => {
      const unscoped = [];
      const rewrites = rule.action === 'redact' || rule.action === 'encode';
      // What the rule masks, and whether it is decided on headers alone. A rule this cannot read is loaded
      // and reported rather than failing the whole load: it masks nothing, is not treated as header-only,
      // and — like any rule with nothing to mask — withholds a response it matches.
      let derived;
      try {
        const redactors = rewrites ? extractRedactors(rule, (parameter) => unscoped.push(parameter)) : null;
        // A redact/encode condition that carries body-transforming mutations (base64_decode, urldecode,
        // json_decode, …) detects on the DECODED body but the span redactors run on the RAW body — so
        // they mask nothing and the secret is served while the log says "redacted". Flag it so screenText
        // fails such a rule CLOSED (block) instead of serving a no-op redaction.
        const mutatedSpan = rewrites && hasSpanMutations(rule);
        derived = {
          redactors,
          mutatedSpan,
          // A redaction that reads response headers only, and masks spans in them, and an explicit block
          // that reads response headers only, are decided and carried out without the body — so they
          // still apply to a response whose body was not screened.
          redactsHeaders:
            rule.action === 'redact' &&
            !mutatedSpan &&
            (redactors ?? []).some((r) => !r.jsonPath) &&
            readsOnlyResponseHeaders(rule),
          blocksOnHeaders: rule.action === 'block' && readsOnlyResponseHeaders(rule),
        };
      } catch (err) {
        notify(onError, err, 'onError');
        derived = { redactors: null, mutatedSpan: false, redactsHeaders: false, blocksOnHeaders: false };
      }
      if (unscoped.length) {
        notify(
          onError,
          new Error(
            `Patchstack: response rule ${JSON.stringify(rule.id ?? null)} has a condition whose parameter names no place in the response to mask (${unscoped.map((p) => JSON.stringify(p ?? null)).join(', ')}); its matches are not masked`,
          ),
          'onError',
        );
      }
      return {
        rule,
        engine: new RuleEngine({ firewall: [rule], onError }),
        ...derived,
        // Optional cheap pre-filter: literal anchor(s) that MUST appear for the (expensive) regex to
        // have any chance of matching. Lets screenText skip the full scan on responses with no candidate
        // — the common case — cutting CPU/latency and shrinking the regex/ReDoS surface.
        // Case-insensitive, and checked against the header values as well as the body, since a rule may
        // read either.
        prefilter: Array.isArray(rule.prefilter) && rule.prefilter.length
          ? rule.prefilter.map((s) => String(s).toLowerCase())
          : null,
      };
    });
    // One engine per rule, as the response phase does. It preserves the identity of every rule that
    // matches: each is evaluated on its own, and each match is attributable to the rule that made it.
    egressRuleSet = egressRules.map((rule) => ({
      rule,
      engine: new RuleEngine({ firewall: [rule], onError }),
    }));
    if (probes) {
      deliveredSite = delivered.site ?? null;
      const site = mergedSite();
      probes.apply(delivered.probes, mode, { site, trustProxy: trustProxyForHost, rejected: delivered.probes_rejected });
      if (delivered.probes_off === true && !probesOffSaid) {
        probesOffSaid = true;
        console.warn('[patchstack] probe rules are switched off by Patchstack for now (probes_off)');
      }
      announceProbes();
    } else if (probesAwaited && Array.isArray(delivered.probes) && delivered.probes.length === 0) {
      // Rules that withdraw every probe rule (or switch them off) end those the guard applied as it loaded,
      // though instrumented code has not loaded yet: it would load under rules this protection dropped.
      endStartupProbes();
    }
    syncLiveEgress();
  };

  applyBundle(bundle);
  await linkAwaitedProbes();
  if (options.probes !== false) runProbeSelfTest();
  // Where instrumented code loaded with probe rules switched off, nothing links them: said here instead.
  if (probesSwitchedOff() && instrumentedCodeRegistered() && await loadProbeRuntime().then(() => true, () => false)) announceProbes();

  // Fail-open COVERAGE, for the bypasses the guard can OBSERVE. It deliberately passes traffic through
  // rather than risk breaking the app: an oversized request body, a response past the screening cap, a
  // live stream, a binary body, a parse failure, or an outbound call the FETCH pre-screen could not
  // resolve. Each is a real hole in enforcement, and each is counted and reported to `onSkip`, so a
  // host can alert on it and `protection.coverage()` can be surfaced — "always-on" is not "always
  // inspected".
  //
  // Two things are outside it. A resolver failure on the node path is not a bypass at all: that
  // resolver is the connection's, so the call fails rather than going out unscreened. And connection
  // provenance is not observable — whether an outbound call resolved through the screening resolver is
  // decided by the agent and the socket pool, so such a call can miss the address check without
  // appearing in these counts.
  // `onSkip` is a TRUSTED SERVER callback: `detail` carries operational context (sizes, statuses,
  // outbound hostnames) for logging/alerting. Do not forward it to a client response.
  const skipCounts = Object.create(null);
  const onSkip = typeof options.onSkip === 'function' ? options.onSkip : null;
  const recordSkip = (phase, reason, detail) => {
    const key = `${phase}:${reason}`;
    skipCounts[key] = (skipCounts[key] ?? 0) + 1;
    // A reporting callback must never affect request handling — including an async one, whose rejection
    // lands after a try/catch here would have returned.
    notify(onSkip, { phase, reason, detail, count: skipCounts[key] }, 'onSkip');
  };
  // The inspection limits a request-phase evaluation reached (see RuleEngine#evaluate).
  const recordEvaluationSkips = (result) => {
    for (const reason of result?.skips ?? []) recordSkip('request', reason);
  };

  const maskFn =
    typeof options.maskWith === 'function'
      ? options.maskWith
      : () => (typeof options.maskWith === 'string' ? options.maskWith : '[REDACTED]');

  // Given a request/egress result, enforce (block mode) or just record (dry-run).
  //
  // A rule may carry its own `enforcement: 'dry-run'`, which wins over block mode for that rule alone.
  // Auto-generated rules arrive that way: their coordinate comes from best-effort static analysis, so they
  // are served to detect until a probe or a human has justified them, WITHOUT holding back the
  // hand-authored rules on the same site. A rule with no `enforcement` follows the bundle exactly as
  // before, so an older server that never sends the field behaves identically.
  const ruleMode = (rule) => (rule?.enforcement === 'dry-run'
    || (rule && 'build_scope' in rule && typeof process !== 'undefined' && process.env.PATCHSTACK_DEV_SYNC === '1')
    ? 'dry-run' : mode);

  // Plans derived once per rule, and only ever consulted where there is somewhere for evidence to go.
  const planCache = createPlanCache();

  /**
   * The evidence for one match, taken here and nowhere else.
   *
   * The resolver stays inside this function. What leaves is the bounded result — a fixed number of
   * values, each of fixed length, and counts of what did not fit. Handing the resolver onward instead
   * would put the whole request within reach of every consumer of a detection, which is the opposite of
   * a plan that names what may be read.
   *
   * Nothing is derived when reporting is off. That is a cost decision rather than a safeguard — with no
   * reporter there is no event for evidence to travel on, and the block log reads named fields only — so
   * skipping the work changes what an app spends, not what leaves it.
   */
  const evidenceFrom = (result) => {
    if (!detections || !result?.rule) return undefined;
    let entry;
    try {
      entry = planCache.for(result.rule);
    } catch (err) {
      notify(onError, err, 'onError');

      return undefined;
    }

    // The reference travels even when the plan permits nothing, because "this rule was allowed to show
    // you nothing" and "this rule showed you nothing" are different facts, and only the first is policy.
    if (!permitsAnything(entry.plan)) return { plan: entry.reference };

    return { plan: entry.reference, ...captureValues(entry.plan, result.resolver) };
  };

  /**
   * `describe` is called only when a detection is actually raised.
   *
   * A function rather than a value: the description costs a URL parse, a header read and an identity,
   * and most requests match nothing, so none of it is done until there is a detection to describe.
   */
  const decide = (phase, result, block, allow, describe = () => ({})) => {
    if (!result || !result.blocked) return allow();
    const ctx = describe() ?? {};
    const effectiveMode = ruleMode(result.rule);
    onDetect({
      phase,
      // The mode this detection was actually handled under, not the site's: a consumer counting blocks
      // would otherwise over-report, and the whole point of a dry-run rule is that it did not block.
      mode: effectiveMode,
      category: result.rule?.category,
      rule: result.rule,
      message: result.message,
      method: ctx.method,
      path: ctx.path,
      ip: ctx.ip,
      // Which call this was. Named here rather than spread from `ctx` for the same reason as everything
      // else in this payload: a field reaches the wire because someone listed it.
      event: ctx.event ?? null,
      // Provenance travels with the address. Without it a consumer cannot tell an observed peer from a
      // value read out of a forwarded header, and `null` from "there was no address to establish".
      clientIpSource: ctx.clientIpSource,
      userAgent: ctx.userAgent,
      // Derived from the reading this decision was made on, before that reading goes out of scope.
      capture: evidenceFrom(result),
    });
    return effectiveMode === 'block' ? block() : allow();
  };

  // The rules a response whose body was not read can still be screened against: header hardening,
  // redactions of header values, and blocks decided on headers. None reads the body, and none needs one
  // to act on.
  const decidedByHeaders = (_rule, entry) => Boolean(entry?.redactsHeaders || entry?.blocksOnHeaders);
  const decidedWithoutBody = (rule, entry) => hardensWithoutBody(rule) || decidedByHeaders(rule, entry);

  // Response phase core: screen a text body → { verdict: 'pass'|'block'|'redact', body? }.
  // redact masks matched spans; block withholds; block wins over redact. Enforcement only in
  // block mode (dry-run records via onDetect but returns 'pass').
  const screenText = (text, meta, reqCtx, only) => {
    let blockRule = null;
    const redactions = [];
    const headerMutations = [];
    let lowerText = null; // lazily lowercased body and header values, only if a rule uses a prefilter
    const responseSkips = new Set(); // each inspection limit counted once per response
    for (const entry of responseRuleSet) {
      const { rule, engine: re, redactors, prefilter, mutatedSpan } = entry;
      // `only` narrows the set to the rules a caller is entitled to run. The no-body path uses it to
      // exclude every rule that reads the body, rather than evaluating one against an empty string —
      // `not_contains` matches everything when there is nothing there, so that is not an undecided rule
      // but a wrongly decided one.
      if (only && !only(rule, entry)) continue;
      // Cheap pre-filter: if none of the rule's literal anchors is in the response, its regex can't
      // match — skip the full scan (the common no-secret case) before touching the engine.
      if (prefilter) {
        if (lowerText === null) lowerText = prefilterText(text, meta.headers);
        if (!prefilter.some((p) => lowerText.includes(p))) continue;
      }
      let result;
      try {
        // Include the originating request's method, path and headers so a response rule's `when`
        // route/method scope and any Host/Origin comparison resolve against the request that produced
        // this response.
        result = re.evaluate({ ...(reqCtx || {}), _response: { ...meta, body: text } });
      } catch (err) {
        notify(onError, err, 'onError');
        continue;
      }
      for (const reason of result.skips ?? []) {
        if (responseSkips.has(reason)) continue;
        responseSkips.add(reason);
        recordSkip('response', reason);
      }
      if (!result.blocked) continue;
      // Per-rule enforcement applies to every phase, not just the request. A generated response rule in
      // dry-run must not redact or withhold a body either: "detect until justified" is meaningless if the
      // rule still rewrites what the user sees.
      const responseMode = ruleMode(rule);
      // The same request metadata a request-phase detection carries, taken from the originating request's
      // own resolution. Omitting it left a response detection with no client at all, so a reviewer could
      // not tell which request produced it.
      onDetect({
        phase: 'response',
        mode: responseMode,
        category: rule.category,
        rule,
        message: result.message,
        ...requestMetaFromContext(reqCtx),
        // A response detection names its capture policy like any other. Response sources are never
        // capturable, so a response-only rule reports a plan that permitted nothing — which is the
        // policy, and a different fact from a rule that found nothing.
        capture: evidenceFrom(result),
      });
      if (responseMode !== 'block') continue; // dry-run: observe only
      if (redactors && redactors.length) {
        // Span redactors on a mutation-decoded rule can't map back to the raw body → fail closed.
        const spanRedactors = redactors.filter((r) => !r.jsonPath);
        if (mutatedSpan && spanRedactors.length) {
          if (!blockRule) blockRule = rule;
        } else {
          redactions.push({ rule, redactors });
        }
      } else if (isHeaderMutation(rule.action)) headerMutations.push(rule);
      else if (!blockRule) blockRule = rule;
    }
    if (mode !== 'block' || (!blockRule && !redactions.length && !headerMutations.length)) return { verdict: 'pass' };
    if (blockRule) return { verdict: 'block' };
    let body = text;
    // Each span redactor masks where its condition read (`redactorScope`): a body condition the body and
    // every (string) header value — so a secret that leaks in a header (Set-Cookie, an echoed X-Api-Key,
    // …) is masked too — and a header condition only the header it read.
    const headers = { ...(meta.headers || {}) };
    // Whether the response is a JSON document, asked only once a span rewrite needs it, and the lexed
    // structure of the body as it stands — reused by the next span rewrite while the body is unchanged.
    let responseIsJson;
    let structure;
    for (const { rule, redactors } of redactions) {
      const mask = maskFn(rule.category);
      // action `encode` HTML-escapes the matched value in place (neutralize stored XSS at output);
      // `redact` masks it. jsonPath redactors act on a structural JSON location, span redactors on
      // text spans in their scope. Apply structural first (on clean JSON), then spans.
      const transform = rule.action === 'encode' ? htmlEscape : null;
      const pathRedactors = redactors.filter((r) => r.jsonPath);
      const spanRedactors = redactors.filter((r) => !r.jsonPath);
      if (pathRedactors.length) body = applyPathRedactors(body, pathRedactors, mask, screenCap, transform);
      if (!spanRedactors.length) continue;
      const beforeSpan = body;
      // A redactor masks the body only when its condition read the body; one that read only a header
      // leaves the body unchanged, and so never reaches the structure check below.
      const bodySpans = spanRedactors.filter((r) => r.scope.body === true);
      if (bodySpans.length) body = applyRedactors(body, bodySpans, mask, transform);
      // Span rewrites may change JSON string values, but not keys, containers or other values, and a
      // rewrite that would produce an invalid document is withheld rather than sent. Each result is
      // checked before it becomes input to another transformation. A response that was a JSON document
      // stays one at every step — path masking re-serialises valid JSON, and each span step is checked
      // here — so the document's own validity is the only parse this needs.
      if (body !== beforeSpan) {
        responseIsJson ??= isJson(text);
        if (responseIsJson) {
          if (structure?.text !== beforeSpan) structure = { text: beforeSpan, tokens: lexJson(beforeSpan) };
          const tokens = lexJson(body);
          if (!sameJsonStructure(structure.text, structure.tokens, body, tokens)) return { verdict: 'block' };
          structure = { text: body, tokens };
        }
      }
      if (transform) continue; // encoding is a body/output concern — headers aren't HTML
      for (const name of Object.keys(headers)) {
        const value = headers[name];
        const headerSpans = spanRedactors.filter((r) => masksHeader(r, name));
        if (typeof value === 'string') {
          setOwn(headers, name, applyRedactors(value, headerSpans, mask));
        } else if (Array.isArray(value)) {
          // Multi-valued headers (Set-Cookie) — redact each entry.
          setOwn(
            headers,
            name,
            value.map((item) => (typeof item === 'string' ? applyRedactors(item, headerSpans, mask) : item)),
          );
        }
      }
    }
    for (const rule of headerMutations) applyHeaderMutation(headers, rule);
    return { verdict: 'redact', body, headers };
  };

  // Minimal request context for the response phase: what a response rule's `when` scope and any
  // request-header reference (Host/Origin) need — method, path, and request headers. No body.
  /**
   * Present an Express request to the engine with the resolved address, without touching the original.
   *
   * Every field the engine reads is materialised as an OWN property. The engine normalises with
   * `{ ...req, ...normalizeRequest(req) }`, and a spread copies own enumerable properties only — so a
   * prototype-linked view would arrive carrying just the two properties added here, and a rule scoped to
   * a method, or reading an uploaded file or a parsed cookie, would silently find nothing.
   *
   * The application's own request object is left alone: `req.ip` on Express is an accessor the framework
   * defines from its own `trust proxy` setting, and overwriting it would change what the application sees.
   */
  const shapeExpressRequest = (req) => {
    const client = resolveClientIp({
      peer: req?.socket?.remoteAddress,
      headers: req?.headers ?? {},
      trustedProxy: options.trustedProxy,
    });

    return {
      client,
      shaped: {
        // Own copies of everything a rule can address. Listed rather than spread, so a field the engine
        // gains has to be added here deliberately instead of appearing to work by accident.
        // Through the same gate as the engine's own normalisation: this projection turns whatever it reads
        // into an OWN property, so reading a polluted prototype here would launder it into evidence that
        // no later own-property check could tell from the real thing.
        method: requestField(req, 'method'),
        url: requestField(req, 'url'),
        originalUrl: requestField(req, 'originalUrl'),
        headers: requestField(req, 'headers'),
        // The header list as the transport delivered it, and the mark that `originalUrl` is the request
        // line itself: Node sets both on the request it parsed, so a raw-request rule reads real bytes.
        rawHeaders: requestField(req, 'rawHeaders'),
        query: requestField(req, 'query'),
        body: requestField(req, 'body'),
        files: requestField(req, 'files'),
        cookies: requestField(req, 'cookies'),
        socket: requestField(req, 'socket'),
        // The verbatim body, when a caller kept one. A `raw` rule reads it directly, and the engine
        // otherwise reconstructs raw by re-serialising the parsed body — which cannot carry what parsing
        // did not keep: a body that failed to parse at all, a duplicate key where only the last value
        // survives, or the exact bytes a signature was written against.
        //
        // Own property only. Evidence is what this request actually carried: a value reachable through a
        // polluted prototype is not, and materialising it here would turn it into evidence indistinguish-
        // able from real bytes — firing every raw rule that matches it. The adapters that capture real
        // bytes define `_rawBody` on the request object itself.
        ...(Object.hasOwn(req ?? {}, '_rawBody') ? { _rawBody: req._rawBody } : {}),
        // The resolved address, and the resolution itself for the consumers downstream.
        ip: client.ip ?? '',
        _clientIp: client,
      },
    };
  };

  /**
   * The transport peer for a Fetch request, from the host's `peerAddress` callback.
   *
   * A WHATWG Request carries no peer, so on a Fetch runtime the address is only known to the host (Deno's
   * handler info, Bun's server, a Node adapter's socket). The callback gets the request the host served —
   * for a request rebuilt from another, the original — and the host's own handler arguments. What it
   * returns is validated as an address by the resolver; a callback that throws supplies no peer.
   */
  const peerOf = (request, hostArgs) => {
    if (typeof options.peerAddress !== 'function') return undefined;
    try {
      return options.peerAddress(request?.[SOURCE_REQUEST] ?? request, ...hostArgs);
    } catch (err) {
      notify(onError, err, 'onError');

      return undefined;
    }
  };
  // A trust policy names the peers a forwarded header may be believed from, so without a usable peer it
  // can never apply and every address reads `unavailable`. Said once per guard, because it holds for
  // every request.
  let warnedNoPeer = false;
  const warnNoPeer = () => {
    if (warnedNoPeer) return;
    warnedNoPeer = true;
    const message =
      '[patchstack] trustedProxy is set, but this Fetch runtime supplied no peer address, so forwarded ' +
      'headers are not used and client addresses read as unavailable. Pass { peerAddress } to supply one.';
    if (typeof onError === 'function') notify(onError, new Error(message), 'onError');
    else console.warn(message);
  };
  // The address resolved for each screened Fetch request, so a later response screen for the same request
  // names the same client rather than resolving again without the host's arguments.
  const clientByRequest = new WeakMap();
  // The host's arguments each Fetch request was screened with, for a probe rule that blocks later in it.
  const hostArgsByRequest = new WeakMap();
  // The client for a response screened on its own: the request phase's answer when there was one,
  // otherwise resolved here the same way the request phase would have.
  const clientForResponse = (request, hostArgs) => {
    const known = clientByRequest.get(request);
    if (known) return known;
    const client = resolveClientIp({
      peer: peerOf(request, hostArgs),
      headers: headerObject(request.headers),
      trustedProxy: options.trustedProxy,
    });
    if (options.trustedProxy !== undefined && client.source === 'unavailable') warnNoPeer();

    return client;
  };

  /**
   * Screen a fetch request once, and hand back both the decision and the address it resolved.
   *
   * Shared by `fetchGuard()` and `fetch(handler)` so the response phase can reuse the request phase's
   * resolution instead of making its own.
   */
  const screenFetchRequest = async (request, hostArgs = []) => {
    let result;
    let shaped;
    if (hostArgs.length > 0) hostArgsByRequest.set(request, hostArgs);
    // What runs before the screen (the activation answer, a due rule refresh) failing is reported, and the
    // request is screened all the same.
    try {
      await linkOnRequest();
      const activated = await answerActivation(request);
      if (activated) return {blocked:activated, client:undefined};
    } catch (err) {
      notify(onError, err, 'onError');
    }
    try {
      const refresh = requestRefresher?.check(Boolean(request?.headers?.get?.(SYNC_HEADER)));
      if (refresh?.wait) await refresh.promise;
      else if (refresh) hostWaitUntil(request, hostArgs)?.(refresh.promise);
    } catch (err) {
      notify(onError, err, 'onError');
    }
    try {
      await noteLive(request);
      shaped = await fromFetchRequest(request, {
        peer: peerOf(request, hostArgs),
        trustedProxy: options.trustedProxy,
        maxBodyBytes: options.maxBodyBytes,
      });
      if (shaped?._clientIp) {
        clientByRequest.set(request, shaped._clientIp);
        if (options.trustedProxy !== undefined && shaped._clientIp.source === 'unavailable') warnNoPeer();
      }
      if (shaped?._bodyInspectionSkip) {
        recordSkip('request', shaped._bodyInspectionSkip, {
          limit: options.maxBodyBytes ?? 1024 * 1024,
          ...(shaped._bodyEncoding ? { encoding: shaped._bodyEncoding } : {}),
        });
      }
      if (shaped?._bodyCharset) recordSkip('request', 'body-charset', { charset: shaped._bodyCharset });
      if (shaped?._multipartHeaders) recordSkip('request', 'multipart-headers');
      result = evaluateFetchRequest(engine, shaped);
      recordEvaluationSkips(result);
    } catch (err) {
      notify(onError, err, 'onError');

      return { blocked: null, client: undefined }; // fail open
    }
    const blocked = decide(
      'request',
      result,
      () => blockResponse(result, request),
      // A JSON, form or text body in a charset the guard does not read, sent to Next.js: a Pages Router API
      // route reads it in that charset, and the guard cannot tell which route a request ends at (a rewrite,
      // a basePath or a locale changes the path after it). Refused when blocking; elsewhere a Fetch handler
      // reads the body as UTF-8, which was screened, and the skip is only reported.
      () => {
        if (mode !== 'block') return null;
        if (shaped?._bodyCharset && isNextRequest(request) && PARSED_AS_TEXT.test(shaped.headers?.['content-type'] ?? '')) return unsupportedCharsetResponse();
        // A multipart body whose part headers the parsers could read differently: refused when blocking.
        return shaped?._multipartHeaders ? malformedMultipartResponse() : null;
      },
      () => requestMeta(shaped, request),
    );

    // A block has just recorded a detection. Send it now, on the request that produced it and while the
    // process is awake, instead of waiting for the background flush interval — some hosts (a builder's
    // per-request or frozen-between-requests runtime) never run that timer, so a lone blocked attack would
    // otherwise sit unsent and never reach the firewall log. Non-blocking and best-effort: the edge path
    // additionally rides `ctx.waitUntil(settle())` (see `fetch()`), and nothing here is awaited or allowed
    // to affect screening.
    if (blocked && detections) {
      try { detections.flush(); } catch { /* never let reporting affect screening */ }
    }

    return { blocked, client: shaped?._clientIp };
  };

  const reqContextFromFetch = (request, client) => {
    try {
      const u = new URL(request.url);
      const headers = headerObject(request.headers);
      // A fetch Request doesn't expose the Host header (it's set at send time), so derive it from the
      // URL — response rules that compare origins (open-redirect / CORS) need the request Host.
      if (!headers.host) headers.host = u.host;
      // `client` is the resolution the request phase already made for this request, when there was one.
      // Resolving again here could disagree with it, and a response detection naming a different address
      // than the request detection for the same request describes two clients that do not exist.
      const resolved = client ?? { ip: null, source: 'unavailable' };
      const target = requestField(request, REQUEST_TARGET);

      return {
        ...(typeof target === 'string' ? { [REQUEST_TARGET]: target } : {}),
        method: request.method,
        originalUrl: u.pathname + u.search,
        headers,
        ip: resolved.ip ?? '',
        _clientIp: resolved,
        // The request itself, so the identity can be asked for LATER. This context is built on every
        // request whether or not anything matches, so asking here would mint one for every request —
        // and asking of the context rather than of the request would give the response a different
        // identity from the request that caused it, reporting one call as two.
        _eventOf: request,
      };
    } catch {
      return undefined;
    }
  };
  // The response phase evaluates against the ORIGINATING request, so the resolution travels with it: a
  // response rule reading `server.ip`, and a response detection's record, get the same address the
  // request phase used.
  const reqContextFromNode = (req, client) =>
    req
      ? {
          method: req.method,
          originalUrl: req.url,
          headers: req.headers || {},
          ip: client?.ip ?? '',
          _clientIp: client ?? { ip: null, source: 'unavailable' },
          // The request itself, for the same reasons as on the fetch path above: asked for later, and
          // asked of the request rather than of this context.
          _eventOf: req,
        }
      : undefined;

  // Screen a fetch Response (used by .fetch() and — via protection.screenResponse — the Supabase guard).
  const screenResp = async (response, reqCtx) => {
    const read = await readTextResponse(response, screenCap);
    if (read.skip) {
      // Nothing was screened — a leak/PII rule cannot have applied. Record it (a live stream and a
      // binary body are by design; a body-cap or read failure is a coverage hole worth alerting on).
      if (read.skip !== 'not-a-response') {
        recordSkip('response', read.skip, {
          status: response?.status,
          ...(read.encoding ? { encoding: read.encoding } : {}),
          ...(read.charset ? { charset: read.charset } : {}),
        });
      }
      if (read.skip === 'not-a-response') return response;

      // Header hardening still applies: it needs no body, and a header does not become expensive
      // because the body beside it is large. `readTextResponse` reads a CLONE, so the
      // original body is untouched and can be handed on as it is.
      return hardenHeadersOnly(response, reqCtx);
    }
    const text = readJsonEscapes(read.text);
    const headers = headerObject(response.headers);
    const r = screenText(text, { status: response.status, headers }, reqCtx);
    if (r.verdict === 'block' || (r.verdict === 'redact' && outgrowsCharset(read.ascii, r.body))) return leakResponse();
    if (r.verdict === 'redact') {
      if (r.body !== text) return rebuildResponse(response, r.headers, withBom(read.bom, r.body));
      if (r.headers && headersChanged(headers, r.headers)) return rebuildResponse(response, r.headers);
    }
    return response;
  };

  /**
   * Did the mutations actually change a header?
   *
   * Presence and value are separate questions. A header that was absent and is now set is a change
   * whatever it is set to, including the empty string — a rule that sets one deliberately empty is a rule
   * doing something, and folding absence into `''` discards it. Removal is `null`, a change only where
   * the header was there to remove. A multi-valued header (`Set-Cookie`) is compared entry by entry,
   * since hardening one cookie of several is a change and re-emitting them unchanged is not.
   */
  const headerValueChanged = (was, value) => {
    const had = was !== undefined && was !== null;

    if (value === null || value === undefined) return had;
    if (!had) return true;

    if (Array.isArray(value) || Array.isArray(was)) {
      const a = Array.isArray(was) ? was : [was];
      const b = Array.isArray(value) ? value : [value];

      return a.length !== b.length || b.some((item, i) => String(item) !== String(a[i]));
    }

    return String(value) !== String(was);
  };

  const headersChanged = (before, after) =>
    Object.entries(after).some(([name, value]) => headerValueChanged(before[name], value));

  /**
   * The header argument of `writeHead(status[, statusMessage][, headers])`, and how to put changed
   * values back into it.
   *
   * Its shape is preserved. An object cannot carry a name twice, but either array form can — two
   * `Set-Cookie`s — so rebuilding one as an object would silently drop all but the last.
   */
  const writeHeadHeaderIndex = (args) => {
    const at = typeof args[1] === 'string' ? 2 : 1;
    const value = args[at];

    return value !== null && typeof value === 'object' ? at : -1;
  };

  const writeHeadEntries = (headers) => {
    if (!Array.isArray(headers)) return Object.entries(headers);
    // `[[name, value], …]` and a flat `[name, value, name, value, …]` are both accepted here.
    if (headers.length && headers.every((entry) => Array.isArray(entry) && entry.length === 2)) {
      return headers.map(([name, value]) => [String(name), value]);
    }

    const entries = [];
    for (let i = 0; i + 1 < headers.length; i += 2) entries.push([String(headers[i]), headers[i + 1]]);

    return entries;
  };

  /** The same headers as a lower-cased map, a repeated name collapsing into the array it stands for. */
  const writeHeadHeaderObject = (headers) => {
    const out = {};
    for (const [name, value] of writeHeadEntries(headers)) {
      const key = name.toLowerCase();
      appendOwn(out, key, value);
    }

    return out;
  };

  /** `changed` is keyed by lower-cased name; a null or undefined value removes the header. */
  const rewriteWriteHeadHeaders = (headers, changed) => {
    const replaced = new Set();
    const entries = [];

    for (const [name, value] of writeHeadEntries(headers)) {
      const key = name.toLowerCase();
      if (!changed.has(key)) {
        entries.push([name, value]);

        continue;
      }

      // The rule's value stands for every entry under this name, so later ones are dropped rather
      // than left behind next to it.
      if (replaced.has(key)) continue;
      replaced.add(key);

      const replacement = changed.get(key);
      if (replacement === null || replacement === undefined) continue;
      entries.push([name, replacement]);
    }

    // An object holds a multi-valued header as one property whose value is the array, so the array
    // stays whole. Expanded into repeated entries it would reach `Object.fromEntries`, which keeps
    // only the last — two hardened cookies would ship as one.
    if (!Array.isArray(headers)) return Object.fromEntries(entries);

    // An array carries each value under its own copy of the name, so here it is expanded.
    const paired = headers.length > 0 && headers.every((entry) => Array.isArray(entry) && entry.length === 2);
    const expanded = entries.flatMap(([name, value]) =>
      Array.isArray(value) ? value.map((item) => [name, item]) : [[name, value]],
    );

    return paired ? expanded : expanded.flat();
  };

  /**
   * Apply the header mutations that need no body, and pass the body through untouched.
   *
   * Reading the body would defeat the cap that sent the response down this path.
   */
  const hardenHeadersOnly = (response, reqCtx) => {
    try {
      const meta = { status: response.status, headers: headerObject(response.headers) };
      const r = screenText('', meta, reqCtx, decidedWithoutBody);
      if (r.verdict === 'block') return leakResponse();
      if (r.verdict !== 'redact' || !r.headers) return response;

      // A matched rule is not a changed header. `harden-cookie` on a response that sets no cookie,
      // `remove-header` for a header that is absent, and `ensure` where the header is already there all
      // match and mutate nothing. Keep the original response's metadata when its headers did not change.
      if (!headersChanged(meta.headers, r.headers)) return response;

      return rebuildResponse(response, r.headers);
    } catch (err) {
      // Fail open, like every other path: an unhardened response is worse than none, and a thrown
      // error here would withhold a response the guard was only meant to add a header to.
      notify(onError, err, 'onError');

      return response;
    }
  };

  // Wrap a Node ServerResponse so its (buffered, text) body is screened before it's sent.
  // Opt-in (buffering can delay a streamed response); over 512 KiB it stops buffering and
  // passes through unscanned.
  const wrapNodeResponse = (res, reqCtx, opts) => {
    const headersOnly = opts?.headersOnly === true;
    const streamOnWrite = opts?.streamOnWrite === true;
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    // The response's own header operations, for this wrapper's use. While a `writeHead` is held the
    // application sees them throw, as they would once a head was sent — but this wrapper still has to
    // put the hardened and rewritten values in place before the real `writeHead` runs.
    const setHeaderNow = typeof res.setHeader === 'function' ? res.setHeader.bind(res) : null;
    const removeHeaderNow = typeof res.removeHeader === 'function' ? res.removeHeader.bind(res) : null;
    // Whether a head has REALLY gone. `headersSent` is redefined below to include a held one, so the
    // original is kept: a getter on a real ServerResponse, a plain value on a response-like object.
    const sentAccessor = accessorOf(res, 'headersSent');
    let sentValue = sentAccessor ? undefined : res.headersSent;
    const reallySent = () => Boolean(sentAccessor ? sentAccessor.call(res) : sentValue);
    const chunks = [];
    let size = 0;
    let passBody = false;
    let withheld = false;
    // Whether the rules decided on headers alone have already been run for this response.
    let headScreened = false;
    const MAX = screenCap;

    /**
     * Header hardening, applied before the first byte leaves.
     *
     * On this path the body is buffered and screened at `end`, but a body over the cap abandons
     * buffering and flushes what it has — and once a byte has gone, the headers have gone with it. So
     * the mutations that need no body are applied up front, where they still can be: over the cap, a
     * binary body, a live stream, or an ordinary one.
     *
     * Runs once, and the rules it answers are then left out of the pass at `end` — a rule that matched
     * has already been reported, and reporting it again would say two responses were hardened when one
     * was. The pass at `end` keeps the rules this one cannot answer, which is how a body-READING
     * hardening rule is still honoured.
     *
     * `content-length` is left alone. The pass at `end` drops it because it rewrote the body; nothing is
     * rewritten here, so the length still describes what the client will receive.
     */
    let hardened = false;
    let answeredWithoutBody = false;
    const hardenBeforeFlush = (effective) => {
      if (hardened) return null;
      hardened = true;
      try {
        // Nothing can be changed once the headers are on the wire, and saying so is better than
        // throwing from inside a write.
        if (reallySent() || !setHeaderNow) return null;

        const set = typeof res.getHeaders === 'function' ? res.getHeaders() : {};
        // What the client will actually receive. `writeHead` supplies its own status and its own
        // headers, and its headers beat anything set beforehand — so a rule judging only the set it
        // does not see would be judging a response nobody gets.
        const headers = effective && effective.headers ? { ...set, ...effective.headers } : set;
        const status = effective && effective.status !== undefined ? effective.status : res.statusCode;
        const r = screenText('', { status, headers }, reqCtx, hardensWithoutBody);
        // These rules have now been evaluated and their detections recorded, whatever the verdict, so
        // the pass at `end` must not evaluate them a second time and report the same detection twice.
        answeredWithoutBody = true;
        if (r.verdict !== 'redact' || !r.headers) return null;

        // `content-length` needs no special handling: nothing here rewrites the body, so the length
        // still describes what the client will receive and the value written back is the one already
        // there. The pass at `end` drops it for the opposite reason.
        const changed = new Map();
        for (const [name, value] of Object.entries(r.headers)) {
          if (!headerValueChanged(headers[name], value)) continue;

          changed.set(name.toLowerCase(), value);
          try {
            if (value === null || value === undefined) removeHeaderNow?.(name);
            else setHeaderNow(name, value);
          } catch {
            // An unusable header name from a rule is skipped, like everywhere else on this path.
          }
        }

        return changed.size ? changed : null;
      } catch (err) {
        notify(onError, err, 'onError');

        return null;
      }
    };

    // The rules the pass above did not answer: the ones that read the body, which is why a
    // body-reading hardening rule is still honoured at `end`.
    const stillToAnswer = (rule) => !hardensWithoutBody(rule);
    // What is left for the screen at `end`: neither the hardening answered before the head, nor the rules
    // decided on headers alone once they have run.
    const notYetAnswered = (rule, entry) =>
      (!answeredWithoutBody || stillToAnswer(rule)) && !(headScreened && decidedByHeaders(rule, entry));

    /**
     * `writeHead`, held until the first byte actually leaves.
     *
     * Calling it sends the status line and headers, `Content-Length` included — and the body this path
     * screens is not known until `end`, so a head sent early may not describe the body that follows.
     * So the call is recorded, `res` is returned so a chained
     * `.end()` still works, and the real `writeHead` runs when the body is written: with the
     * application's own arguments, the hardened header values put back into them, and — when the body
     * changed — the status and length that describe the body actually sent.
     *
     * Its arguments are what a rule is shown, because they carry the status the response goes out with
     * and headers that beat anything set beforehand. Set with `setHeader` alone, a header the
     * application also passes here would be overwritten on the way out.
     */
    let pendingHead = null;
    // Set once this wrapper starts sending. Node writes an implicit head through `res.writeHead` too,
    // and from then on every call is the real one.
    let sending = false;
    const origWriteHead = typeof res.writeHead === 'function' ? res.writeHead.bind(res) : null;
    if (origWriteHead) {
      res.writeHead = function (...args) {
        if (sending || reallySent()) return origWriteHead(...args); // Node's own behaviour, and its error
        // A head is already held: to the application it has been sent, and a second one is refused the
        // way Node refuses it.
        if (pendingHead) throw headersSentError('write');
        // Node judges the call now, as it would have: an invalid status or header throws its own error
        // here rather than when the body is written, and the status and reason phrase it settles on are
        // the ones a handler reading them afterwards should see.
        const judged = judgeWriteHead(args);
        if (judged) {
          res.statusCode = judged.statusCode;
          res.statusMessage = judged.statusMessage;
          // The header state Node would have left behind, applied while the head is still unheld so the
          // response's own setters accept it.
          mirrorHeaders(judged.headers);
          pendingHead = args;
        } else {
          pendingHead = args;
          if (typeof args[0] === 'number') res.statusCode = args[0];
          if (typeof args[1] === 'string') res.statusMessage = args[1];
        }

        return res;
      };
    }

    /**
     * Node's `writeHead`, run on a detached copy of this response: throws Node's own error, or returns the
     * status, reason phrase and header state Node settled on.
     *
     * A copy rather than a fresh response, because what `writeHead` does depends on the state it finds —
     * a reason phrase already set is kept, and headers already set are merged with the ones it is given,
     * by rules that differ between Node versions. Replaying them on a copy lets Node decide, rather than
     * this wrapper guessing.
     */
    function judgeWriteHead(args) {
      const ServerResponse = nodeHttp?.ServerResponse;
      if (typeof ServerResponse !== 'function') return null;
      const detached = new ServerResponse({ method: res.req?.method ?? 'GET', httpVersionMajor: 1, httpVersionMinor: 1, headers: {} });
      if (res.statusMessage !== undefined) detached.statusMessage = res.statusMessage;
      for (const [name, value] of headerEntries(res)) detached.setHeader(name, value);
      detached.writeHead(...args);

      return { statusCode: detached.statusCode, statusMessage: detached.statusMessage, headers: headerEntries(detached) };
    }

    /** A response's headers under the names they were set with. */
    function headerEntries(target) {
      const names = typeof target.getRawHeaderNames === 'function'
        ? target.getRawHeaderNames()
        : typeof target.getHeaderNames === 'function' ? target.getHeaderNames() : [];

      return names.map((name) => [name, target.getHeader(name)]);
    }

    /**
     * Bring this response's header state to `entries`, touching only the names that differ. `writeHead`
     * only ever adds or replaces headers in that state, so nothing here needs removing.
     */
    function mirrorHeaders(entries) {
      if (!setHeaderNow) return;
      for (const [name, value] of entries) {
        const current = res.getHeader?.(name);
        if (current === undefined || headerValueChanged(current, value)) setHeaderNow(name, value);
      }
    }

    // Everything else the application can observe answers as it would once a head had been sent. Not where
    // the response defines the flag as its own and fixed (an adapter's response object): that one keeps
    // answering for the real head, and the header operations below still refuse while one is held.
    const ownSent = Object.getOwnPropertyDescriptor(res, 'headersSent');
    if (!ownSent || ownSent.configurable) Object.defineProperty(res, 'headersSent', {
      configurable: true,
      enumerable: true,
      get: () => pendingHead !== null || reallySent(),
      // A response-like object that tracks the flag itself keeps doing so.
      set: (value) => {
        if (!sentAccessor) sentValue = value;
      },
    });
    for (const [method, verb] of [['setHeader', 'set'], ['removeHeader', 'remove'], ['appendHeader', 'append']]) {
      const original = typeof res[method] === 'function' ? res[method].bind(res) : null;
      if (!original) continue;
      res[method] = function (...args) {
        if (pendingHead) throw headersSentError(verb);

        return original(...args);
      };
    }
    // An explicit flush asks for the head now, so it goes now — hardened, and screened by the rules
    // decided on headers alone, which is the last point at which they can still change it. The body that
    // follows can then only change where no length was promised, which `end` already accounts for.
    if (typeof res.flushHeaders === 'function') {
      const origFlushHeaders = res.flushHeaders.bind(res);
      res.flushHeaders = function () {
        const unread = screenUnreadHead();
        if (unread?.withhold) {
          sendWithheld();

          return undefined;
        }
        sendHead(unread);

        return origFlushHeaders();
      };
    }

    /**
     * The hardening that needs no body, run once: before the body is screened, so the pass at `end`
     * leaves out the rules it already answered, and its header values reused when the head is sent.
     */
    let hardenDone = false;
    let hardenedValues = null;
    const hardenOnce = () => {
      if (hardenDone) return hardenedValues;
      hardenDone = true;
      if (!pendingHead) {
        hardenedValues = hardenBeforeFlush();

        return hardenedValues;
      }
      const at = writeHeadHeaderIndex(pendingHead);
      hardenedValues = hardenBeforeFlush({
        status: typeof pendingHead[0] === 'number' ? pendingHead[0] : undefined,
        headers: at === -1 ? null : writeHeadHeaderObject(pendingHead[at]),
      });

      return hardenedValues;
    };

    /** The status and headers the client will receive: the held `writeHead` over what was set. */
    const effectiveHead = () => {
      const set = typeof res.getHeaders === 'function' ? { ...res.getHeaders() } : {};
      // A response-like object with `getHeader` but not `getHeaders` still answers the two names the
      // decision below depends on.
      if (typeof res.getHeaders !== 'function' && typeof res.getHeader === 'function') {
        for (const name of ['content-type', 'content-length']) {
          const value = res.getHeader(name);
          if (value !== undefined) set[name] = value;
        }
      }
      if (!pendingHead) return { status: res.statusCode, headers: set };
      const at = writeHeadHeaderIndex(pendingHead);

      return {
        status: typeof pendingHead[0] === 'number' ? pendingHead[0] : res.statusCode,
        headers: at === -1 ? set : { ...set, ...writeHeadHeaderObject(pendingHead[at]) },
      };
    };

    /**
     * The rules decided on headers alone — redactions of header values, and blocks — for a response whose
     * body will not be screened.
     *
     * Such a rule is decided the same way whether or not the body is read, so it runs once per response —
     * at an explicit flush, or on a branch that does not screen the body — and is left out of the screen at
     * `end`. Returns `{ withhold: true }` for a block, the header changes for `sendHead`, or undefined when
     * there are none. A head that had already gone can take neither, which is recorded, as it is for a
     * screened body.
     */
    const screenUnreadHead = () => {
      if (headScreened) return undefined;
      headScreened = true;
      try {
        const head = effectiveHead();
        const r = screenText('', head, reqCtx, decidedByHeaders);
        if (r.verdict === 'block') {
          if (!reallySent()) return { withhold: true };
          recordSkip('response', 'headers-sent', { action: 'block' });

          return undefined;
        }
        if (r.verdict !== 'redact' || !r.headers) return undefined;
        const changed = new Map();
        for (const [name, value] of Object.entries(r.headers)) {
          if (headerValueChanged(head.headers[name], value)) changed.set(name.toLowerCase(), value);
        }
        if (changed.size && reallySent()) {
          recordSkip('response', 'headers-sent', { headers: [...changed.keys()] });

          return undefined;
        }

        return changed.size ? { headers: changed } : undefined;
      } catch (err) {
        notify(onError, err, 'onError');

        return undefined;
      }
    };

    /**
     * Send the head, if the application asked for one explicitly. `changes` is what the screen at `end`
     * decided: a new status, and header values keyed by lower-cased name (null removes one). Applied to
     * both places a header can live — the held arguments and the response's own header state — because
     * whichever holds a name is the one that is sent.
     */
    const sendHead = (changes) => {
      if (sending) return;
      const hardened = hardenOnce();
      sending = true;
      if (!pendingHead) {
        if (changes) applyToResponse(changes);

        return;
      }
      const args = [...pendingHead];
      pendingHead = null;
      const merged = new Map(hardened ?? []);
      for (const [name, value] of changes?.headers ?? []) merged.set(name, value);
      if (changes?.status !== undefined) {
        args[0] = changes.status;
        // A status message belongs to the status it came with.
        if (typeof args[1] === 'string') args.splice(1, 1);
      }
      // Both places a header can live: the held arguments, which beat anything set, and the response's
      // own headers, which Node merges with them — so a name the arguments do not carry still goes out.
      const headerAt = writeHeadHeaderIndex(args);
      if (headerAt !== -1 && merged.size) args[headerAt] = rewriteWriteHeadHeaders(args[headerAt], merged);
      applyToResponse({ headers: merged });
      origWriteHead(...args);
    };

    /**
     * Send the generic withheld response in place of the application's, before its head has gone.
     *
     * Only its own framing goes out. Every header the application set is dropped: they described a
     * response that is not the one sent, and a header can be what the verdict was about. Anything the
     * application writes afterwards is discarded.
     */
    const sendWithheld = (cb) => {
      const body = JSON.stringify({ error: 'Response withheld by Patchstack (sensitive data detected)' });
      const headers = new Map();
      for (const name of Object.keys(effectiveHead().headers)) headers.set(name.toLowerCase(), null);
      headers.set('content-type', 'application/json');
      headers.set('content-length', String(Buffer.byteLength(body)));
      headers.set('transfer-encoding', null);
      withheld = true;
      sendHead({ status: 500, headers });

      return origEnd(body, cb);
    };

    /** Header changes onto the response's own header state, for the head Node writes implicitly. */
    const applyToResponse = (changes) => {
      if (changes.status !== undefined) res.statusCode = changes.status;
      for (const [name, value] of changes.headers ?? []) {
        try {
          if (value === null || value === undefined) removeHeaderNow?.(name);
          else setHeaderNow?.(name, value);
        } catch {
          // An unusable header name from a rule is skipped, like everywhere else on this path.
        }
      }
    };

    const collect = (chunk, enc) => {
      if (chunk == null) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === 'string' ? enc : 'utf8');
      size += buf.length;
      if (size > MAX) {
        // Too big to screen — abandon buffering, but FLUSH what we already captured (the head) plus
        // this chunk before switching to pass-through, so the client gets a complete body (not a
        // truncated one missing everything before the cap was hit).
        const unread = screenUnreadHead();
        if (unread?.withhold) {
          sendWithheld();

          return;
        }
        sendHead(unread);
        for (const c of chunks) origWrite(c);
        chunks.length = 0;
        origWrite(buf);
        passBody = true;
        recordSkip('response', 'body-cap', { bytes: size });
        return;
      }
      chunks.push(buf);
    };
    const skipBody = (reason, cb) => {
      const bodyless = res.req?.method === 'HEAD' || res.statusCode < 200 || [204, 205, 304].includes(res.statusCode);
      if (reason && !bodyless) recordSkip('response', reason);
      const unread = screenUnreadHead();
      if (unread?.withhold) return sendWithheld(cb);
      sendHead(unread);
      passBody = true;
    };
    res.write = function (chunk, enc, cb) {
      if (!withheld && !passBody && chunks.length === 0) {
        const value = effectiveHead().headers['content-type'];
        const contentType = Array.isArray(value) ? value[0] : value;
        if (baseContentType(contentType) === 'text/event-stream') skipBody('live-stream');
        else if (headersOnly || streamOnWrite) skipBody('streamed-body');
      }
      if (withheld) {
        if (typeof enc === 'function') enc();
        else if (typeof cb === 'function') cb();

        return true;
      }
      if (passBody) return origWrite(chunk, enc, cb);
      collect(chunk, enc);
      if (typeof enc === 'function') enc();
      else if (typeof cb === 'function') cb();
      return true;
    };
    res.end = function (chunk, enc, cb) {
      if (typeof chunk === 'function') { cb = chunk; chunk = undefined; enc = undefined; }
      else if (typeof enc === 'function') { cb = enc; enc = undefined; }
      if (withheld) {
        if (typeof cb === 'function') cb();

        return res;
      }
      if (!passBody && headersOnly) {
        skipBody(chunk == null ? null : 'streamed-body', cb);
        if (withheld) return res;
      }
      if (passBody) return origEnd(chunk, enc, cb);
      collect(chunk, enc);
      if (withheld) {
        if (typeof cb === 'function') cb();

        return res;
      }
      if (passBody) return origEnd(cb); // collect flushed the head and final chunk on overflow
      hardenOnce();

      const passThrough = (changes) => {
        if (changes?.withhold) return sendWithheld(cb);
        sendHead(changes);
        for (const c of chunks) origWrite(c);

        return origEnd(cb);
      };

      const buffer = Buffer.concat(chunks);
      const head = effectiveHead();
      let ct = head.headers['content-type'];
      if (Array.isArray(ct)) ct = ct[0];
      const kind = screenableContentType(ct);
      // Skip live streams / binary bodies (incl. an octet-stream that sniffs as binary) — untouched.
      if (kind === 'skip' || (kind === 'sniff' && looksBinary(buffer))) {
        recordSkip('response', kind === 'skip' ? (baseContentType(ct) === 'text/event-stream' ? 'live-stream' : 'non-text-content-type') : 'binary-body');

        return passThrough(screenUnreadHead());
      }
      // Encoded bytes cannot be screened as text: sent exactly as they are, under their own coding. The
      // coding is read from the head that will be sent, which includes a held `writeHead`'s own headers.
      const codings = declaredCodings(head.headers['content-encoding']);
      if (codings.length > 0 && stillEncoded(buffer)) {
        recordSkip('response', 'encoded-body', { encoding: codings.join(', ') });

        return passThrough(screenUnreadHead());
      }
      // A body in a charset that does not read as UTF-8 is sent as it is.
      const reading = charsetReading(ct, buffer);
      if (reading.skip) {
        recordSkip('response', 'unsupported-charset', { charset: reading.skip });

        return passThrough(screenUnreadHead());
      }
      const text = readJsonEscapes(buffer.toString('utf8', reading.bom ? 3 : 0));
      let r;
      try {
        r = screenText(text, head, reqCtx, notYetAnswered);
      } catch (err) {
        notify(onError, err, 'onError');

        return passThrough();
      }
      if (r.verdict === 'redact' && outgrowsCharset(reading.ascii, r.body)) r = { verdict: 'block' };
      if (r.verdict === 'redact') r = { ...r, body: withBom(reading.bom, r.body) };
      if (r.verdict !== 'block' && r.verdict !== 'redact') return passThrough();

      // The body is about to change, so the head must describe the new one. If the head has already
      // gone — by a route this wrapper does not hold — a changed body can only be sent safely when the
      // response is chunked, since then no length was promised. Anything else is cut off rather than
      // sent under a length it does not have, or sent as the original the verdict was about.
      if (reallySent() && res.chunkedEncoding !== true) {
        notify(onError, new Error('Patchstack: response withheld — its headers were sent before the body could be screened'), 'onError');
        res.destroy?.();

        return res;
      }

      if (r.verdict === 'block') {
        if (reallySent()) {
          // Chunked, so the body can still change, but the status already went out as the application's.
          res.destroy?.();

          return res;
        }
        // One framing: the length describes this body, so any transfer coding the application chose
        // for its own goes with it.
        return sendWithheld(cb);
      }

      // Redact: the rule's header values, and a length for the rewritten body. A length is always
      // replaced rather than left behind, because the one the application set described the original.
      const changed = new Map();
      if (r.headers) {
        for (const [name, value] of Object.entries(r.headers)) {
          if (name.toLowerCase() === 'content-length') continue;
          if (!headerValueChanged(head.headers[name], value)) continue;
          changed.set(name.toLowerCase(), value);
        }
      }
      if (!reallySent()) {
        // The rewritten body keeps the application's framing: a declared length is replaced by the new
        // one (and nothing else frames it), and a response without one is left to its transfer coding.
        const declared = head.headers['content-length'];
        if (declared === undefined) {
          changed.set('content-length', null);
        } else {
          changed.set('content-length', String(Buffer.byteLength(r.body)));
          changed.set('transfer-encoding', null);
        }
        sendHead({ headers: changed });
      } else if (changed.size) {
        // The body is still redacted, but header values cannot follow a head that has gone.
        recordSkip('response', 'headers-sent', { headers: [...changed.keys()] });
      }

      return origEnd(r.body, cb);
    };
  };

  // Egress phase: is this outbound call blocked? (records detection either way)
  const allow = new Set(allowHosts.map((h) => String(h).toLowerCase()));
  const egressShouldBlock = (url, host, method) => {
    if (host && allow.has(host.toLowerCase())) return false;

    // The outbound request's own method and path. An egress detection has no client address and no user
    // agent by nature: the call is the application's, not a visitor's, so there is nobody to attribute it
    // to. Its destination host reaches the report through capture, for a rule that names `egress.url` or
    // `egress.host` — which the internal-host rules do.
    let egressPath = null;
    try {
      const u = new URL(url);
      egressPath = u.pathname + u.search;
    } catch {
      egressPath = typeof url === 'string' ? url : null;
    }

    // Every rule is asked, and every match is reported under its own rule. Two rules matching one call
    // are two matches of one outbound attempt, not two attempts — and the identity below is what says so,
    // so a consumer counting attempts is not counting rules.
    //
    // Minted once for the call, before any rule is asked, so every match on it reports the same one.
    const egressEvent = mintEvent();
    let block = false;
    for (const { rule, engine: re } of egressRuleSet) {
      let result;
      try {
        result = re.evaluate({ _egress: { url, host, method } });
      } catch (err) {
        notify(onError, err, 'onError');

        continue;
      }
      if (!result.blocked) continue;

      // A dry-run rule records the outbound attempt without preventing it. Blocking a request the app
      // makes is at least as disruptive as blocking one it receives.
      const egressMode = ruleMode(rule);

      onDetect({
        phase: 'egress',
        mode: egressMode,
        category: rule?.category,
        rule,
        message: result.message,
        // One identity for this outbound call, shared by every rule that matches it — the egress phase
        // evaluates all of them rather than stopping at the first, so without this two rules refusing one
        // call would count as two calls refused.
        //
        // Its own identity, not the identity of whatever request the application was serving when it made
        // the call. An outbound attempt is a thing that happened in its own right, and a call made outside
        // any request — a job, a timer — has no request to belong to.
        event: egressEvent,
        method: typeof method === 'string' ? method : null,
        path: egressPath,
        capture: evidenceFrom(result),
      });

      // Any enforcing match blocks, whatever else matched and in whatever order: an observing rule
      // beside an enforcing one records the attempt and does not soften it.
      if (egressMode === 'block') block = true;
    }

    return block;
  };

  const runtimeStatus = () => ({
    siteUuid: options.siteUuid ?? null,
    buildId: localBuildId,
    matched: synchronization?.matched === true,
    mapRules: synchronization?.mapRules ?? 'unknown',
    etag: synchronization?.etag ?? null,
    lastCheckedAt,
    rulesFetchedAt,
    source: {...ruleSource},
    mode,
    devSync: typeof process !== 'undefined' && process.env.PATCHSTACK_DEV_SYNC === '1',
    rules: {request:requestRules.length, response:responseRules.length, egress:egressRules.length,
      delivered: deliveredRuleCount, local: configuredResponseRules.length + (localEgressApplies ? configuredEgressRules.length : 0),
      scoped: [...requestRules, ...responseRules, ...egressRules].filter(rule => 'build_scope' in rule).length,
      scopedBlocking: [...requestRules, ...responseRules, ...egressRules].filter(rule => 'build_scope' in rule && ruleMode(rule) === 'block').length},
  });
  /**
   * First real request on a new origin: tell Patchstack the deployment is live.
   *
   * Gated on having a credential (`rulesAuth` — the site key, or the bundled read-only reader), NOT on
   * detection reporting being on. A guard serving live traffic is deployed whether or not its MANAGED rules
   * have resolved: a keyless app whose rule fetch has not landed yet still screens on its bundled rules, and
   * the reader still authenticates this report. The one thing that silences it is an EXPLICIT opt-out —
   * `PATCHSTACK_REPORT_DETECTIONS=0` or `PATCHSTACK_TELEMETRY=0` — because that is the operator choosing to
   * send nothing, not the environment being unable to. The reporter is also a no-op without a site, and
   * skips local origins. Inline and best-effort (see live-report.js); it never affects screening.
   *
   * Every seam calls this, because the server it runs on does not change what "deployed" means: a guard
   * mounted as Express or Node middleware is as live as one wrapping a fetch handler.
   *
   * The origin is the public address a visitor used, not `request.url` — behind a reverse proxy (every
   * hosted builder's deploy) that URL often carries the internal host the app binds to, so the forwarded
   * headers the proxy sets are what name the live site.
   */
  const liveReportDue = (request) => {
    const reportingOptedOut = detectionReporting === 'disabled-by-config'
      || detectionReporting === 'disabled-by-telemetry-opt-out';
    if (!rulesAuth || reportingOptedOut) return false;
    try { return liveReporter.due(publicOriginOf(request)); } catch { return false; }
  };
  const noteLive = async (request) => {
    if (!liveReportDue(request)) return;
    try {
      await liveReporter.note(publicOriginOf(request), options.manifestChecksum ?? options.rules?._patchstack?.manifest_checksum);
    } catch { /* never let the live report affect screening */ }
  };
  /** A Node request as the one thing {@link noteLive} reads: its headers, behind a `get`. */
  const nodeHeadersOf = (req) => ({
    url: req.originalUrl || req.url || '/',
    headers: {
      get: (name) => {
        const value = req.headers?.[name];
        return Array.isArray(value) ? value.join(', ') : value ?? null;
      },
    },
  });
  const answerActivation = request => options.activationCheck === false ? null : activationResponse(request, pulseAuth, () => ({
    ...runtimeStatus(), manifestChecksum: options.manifestChecksum ?? null,
  }));
  const withRequestSync = handler => (req, res, next) => {
    const linking = linkOnRequest();
    if (linking) {
      linking.then(() => withRequestSync(handler)(req, res, next));
      return;
    }
    // A client that left while the guard started or fetched its rules gets no handler: the request's
    // `close` is past, and nothing would end what a handler starts.
    const run = () => (res?.destroyed === true ? undefined : handler(req, res, next));
    const screen = () => {
      const refresh = requestRefresher?.check(Boolean(req.headers?.[SYNC_HEADER]));
      if (refresh?.wait) refresh.promise.then(run).catch(next);
      else run();
    };
    // Screened in the same tick unless there is a live report to send first: at most one a minute, and
    // a bounded number per origin each day (see live-report.js).
    const proceed = () => {
      const request = nodeHeadersOf(req);
      if (liveReportDue(request)) noteLive(request).then(screen, screen);
      else screen();
    };
    const challenge = req.headers?.[ACTIVATION_HEADER];
    if (!challenge || options.activationCheck === false || !pulseAuth) return proceed();
    Promise.resolve().then(() => answerActivation({method:req.method, url:req.originalUrl || req.url || '/', headers:new Headers({[ACTIVATION_HEADER]:challenge})})).then(async response => {
      if (!response) return proceed();
      res.statusCode = response.status;
      response.headers.forEach((value, key) => res.setHeader(key, value));
      res.end(await response.text());
    }).catch(err => { notify(onError, err, 'onError'); proceed(); });
  };

  // `probeRequest(request, fn)` on the fetch path.
  const fetchProbeRequest = async (request, fn) => {
    if (!probeRunner()) return fn();
    let probeBlocked = false;
    const refused = async () => {
      await deliverReports(true, request, hostArgsByRequest.get(request) ?? []);
      return probeBlockedResponse();
    };
    let result;
    try {
      result = await probeRequest(request?.method, request?.url, fn, undefined, true, () => {
        probeBlocked = true;
      }, request);
    } catch (err) {
      if (err?.code !== PROBE_BLOCKED_CODE && !probeBlocked) throw err;
      return refused();
    }
    return probeBlocked ? refused() : result;
  };

  /**
   * Deliver this request's detections before it is answered, for a seam whose host offers no `waitUntil`.
   *
   * Such a host can freeze or end the process the instant it answers, cutting off a report still in
   * flight, so a block waits for its report to land before the 403 goes out, and a detect-only match is
   * delivered by a later request once it has outlived the flush interval. Bounded and fail-open.
   */
  const deliverInRequest = async (blocked) => {
    if (blocked && detections) {
      // A block just recorded a detection, and there is nothing to defer its delivery to. A hosted
      // builder's runtime can freeze or end the instant it answers, cutting off the fire-and-forget send —
      // so wait for the report to land BEFORE handing back the 403, while the process is still alive. Bounded and fail-open: a slow or down endpoint
      // delays an attacker's block by at most this budget, never holds it, and never throws.
      try { await detections.settle(DETECTION_REQUEST_DELIVERY_MS); } catch { /* fail open */ }
      detectPendingSince = null;
    } else if (detections && detections.pending()) {
      // A detect-only match recorded a detection but did not block, so there is no 403 to gate on — and
      // on a freeze-between-requests host the background flush never runs, so that detection would never
      // reach the firewall log. Deliver it here, but ONLY once it has outlived the flush interval: on a
      // live server the timer drains the buffer first (this never fires, batching intact); on a frozen
      // host the buffer survives the freeze and a later request flushes it. Bounded and fail-open.
      const now = Date.now();
      if (detectPendingSince === null) {
        detectPendingSince = now;
      } else if (now - detectPendingSince >= detectionStaleMs) {
        try { await detections.settle(DETECTION_REQUEST_DELIVERY_MS); } catch { /* fail open */ }
        detectPendingSince = null;
      }
    } else {
      detectPendingSince = null;
    }
  };

  /**
   * Hand this request's detections to the host where it offers `waitUntil`: a middleware that only screens
   * (Next.js on Vercel) is frozen once the route answers, so a queued detect-only report would wait for a timer
   * that never runs. So is a send already on its way, such as the state announced at startup: cut off with the
   * request, it would hold up every report after it. Elsewhere they are delivered within the request.
   */
  const deliverReports = async (blocked, request, hostArgs) => {
    const keep = detections && (blocked || detections.pending() || detections.sending()) ? hostWaitUntil(request, hostArgs) : null;
    if (!keep) return deliverInRequest(blocked);
    keep(detections.settle());
    detectPendingSince = null;
  };

  // Detections a metadata-only `node({ inspectBody: false })` pass reported and let through, so a later
  // pass on the same request does not report them again. See `node-servers.js`.
  const { recordMetadataReport, alreadyReportedFor } = createMetadataReports(ruleMode);

  const screenUpgrades = createUpgradeScreens({
    // The engine is replaced whenever the rules change: read it at each request, never hold one.
    evaluate: (shaped, evaluateOptions) => engine.evaluate(shaped, evaluateOptions),
    decide,
    recordEvaluationSkips,
    reportError: (err) => notify(onError, err, 'onError'),
    blockBody,
    requestMeta: nodeRequestMeta,
    trustedProxy: options.trustedProxy,
  });

  const protection = {
    get mode() {
      return mode;
    },
    /** Dormant-probe state, or null when the guard was created without `probes`. */
    probeStatus() {
      return probes ? probes.status() : null;
    },
    get rules() {
      return { request: requestRules, response: responseRules, egress: egressRules };
    },

    /**
     * Enforcement coverage: how often the guard failed open rather than inspecting, in the cases it can
     * observe itself — keyed `<phase>:<reason>` (e.g. `response:body-cap`, `request:body-cap`,
     * `response:live-stream`, `egress:resolver-failed` for a fetch call whose address could not be
     * resolved). "Always-on" is not "always inspected", so surface this (or pass `onSkip`) rather than
     * assuming coverage.
     *
     * Not a total, in two ways. An outbound call can miss the address check without being counted:
     * whether it resolved through the screening resolver depends on the agent and the socket pool,
     * which this guard cannot observe. And a resolver failure on the node path appears nowhere here
     * because it is not a bypass — that resolver is the connection's, so the call fails instead.
     * Zero skips means nothing the guard can see was bypassed, not that nothing was.
     */
    coverage() {
      return { skipped: { ...skipCounts } };
    },

    // Screen a fetch Response through the response-phase rules (redact/block). Used by
    // .fetch(), and by the Supabase guard on its forwarded upstream response.
    // A standalone response screen with no request phase of its own — the Supabase guard's forwarded
    // upstream response. It resolves once here, which is the only resolution for this call.
    screenResponse: (response, request, ...hostArgs) =>
      screenResp(response, request ? reqContextFromFetch(request, clientForResponse(request, hostArgs)) : undefined),

    screenNodeResponse(response, request, options) {
      if (!nodeHttp?.ServerResponse || !(response instanceof nodeHttp.ServerResponse)) {
        recordSkip('response', 'unsupported-node-response');
        return;
      }
      wrapNodeResponse(response, request ? reqContextFromFetch(request, clientForResponse(request, [])) : undefined, options);
    },

    // (request) => Response | null   (null = allow, caller proceeds). Request phase only.
    fetchGuard() {
      return async (request, ...hostArgs) => {
        const { blocked } = await screenFetchRequest(request, hostArgs);
        await deliverReports(blocked, request, hostArgs);

        return blocked;
      };
    },

    // Run the rest of a request — a framework's `next()` or `resolve(event)`, after `fetchGuard()` — as a
    // probe request, so a probe rule blocks inside it on any runtime, edge and serverless included. For a
    // fetch `Request` it resolves to what `fn` returns, or to a 403 response after a block, even where the
    // framework caught the error and rendered a page of its own. With a Node `response` (a Fastify hook's
    // `reply.raw`) it returns what `fn` returns, and a block answers that response with 403 at once.
    // Without probes, `fn` runs as it is.
    probeRequest(request, fn, response) {
      if (response) return probeRequest(request?.method, request?.originalUrl || request?.url, fn, response, true, null, request);
      return fetchProbeRequest(request, fn);
    },

    // Wrap a fetch handler: screens the request, then the response (redact/block).
    fetch(handler) {
      return async function (request, ...rest) {
        // A serverless/edge host (Cloudflare Workers, and the hosted builders that deploy onto it) freezes
        // the runtime the moment it answers the visitor — cancelling the detection report in flight, which
        // arrives at the platform as a client-closed request and stores nothing. Where the host offers
        // `waitUntil` (see hostWaitUntil) the report rides past the response; where it offers none, the
        // report is delivered within the request, as fetchGuard does.
        const keep = hostWaitUntil(request, rest);
        // A Worker's settings come with each request (`fetch(request, env)`) where process.env lacks them:
        // PATCHSTACK_PROBES there switches the probe rules off from this request on.
        if (noteHostEnvironment(rest[0])) applyBundle(appliedBundle);
        // With `waitUntil` the report rides past the response; without it, it is delivered in the request.
        const deliver = (blocked) => {
          if (!detections) return undefined;
          if (keep) {
            keep(detections.settle());
            return undefined;
          }
          return deliverInRequest(blocked);
        };

        // The request phase's own resolution is carried into the response phase rather than the response
        // screening making a second one. Two resolutions for one request can disagree, and a response
        // detection naming a different address than the request detection describes two clients that do
        // not exist.
        const { blocked, client } = await screenFetchRequest(request, rest);
        if (blocked) {
          await deliver(true);

          return blocked;
        }
        let response;
        // A framework that catches what its routes throw (Hono answers 500) still answers a block with 403:
        // the block is noted when it happens, and whatever the handler returns afterwards is replaced.
        let probeBlocked = false;
        const refused = async () => {
          await deliver(true);
          return probeBlockedResponse();
        };
        try {
          response = await probeRequest(request.method, request.url, () => handler.call(this, request, ...rest), undefined, true, () => {
            probeBlocked = true;
          }, request);
        } catch (err) {
          // A probe rule blocked a call the handler made: answered as any other block, with no detail.
          if (err?.code !== PROBE_BLOCKED_CODE && !probeBlocked) throw err;
          return refused();
        }
        if (probeBlocked) return refused();
        const screened = await screenResp(response, reqContextFromFetch(request, client));
        await deliver(false);

        return screened;
      };
    },

    // Express middleware (request phase; expects express-parsed req.query/req.body).
    // Pass { screenResponses: true } to also screen the outgoing response (buffers it).
    express(exprOptions = {}) {
      return withRequestSync((req, res, next) => {
        let result;
        // Resolved once, before evaluation, and reused by the engine, the response screening and the
        // block record below. Three consumers deriving it separately could attribute one request to
        // three different addresses.
        const { shaped, client } = shapeExpressRequest(req);
        try {
          result = engine.evaluate(shaped, { passOver: alreadyReportedFor(req) });
          recordEvaluationSkips(result);
        } catch (err) {
          notify(onError, err, 'onError');
          if (exprOptions.screenResponses) wrapNodeResponse(res, reqContextFromNode(req, client));
          return probeRequest(req.method, req.originalUrl || req.url, next, res, routerAwaitsHandlers(req), null, req);
        }
        decide(
          'request',
          result,
          () => {
            if (isDocumentNavigation((n) => req.headers?.[n])) {
              res.status(403).type('html').send(renderBlockPage({ url: req.originalUrl || req.url || '/', code: result?.rule?.id }));
            } else {
              res.status(403).json(blockBody(result));
            }
          },
          () => {
            if (exprOptions.screenResponses) wrapNodeResponse(res, reqContextFromNode(req, client));
            probeRequest(req.method, req.originalUrl || req.url, next, res, routerAwaitsHandlers(req), null, req);
          },
          () => nodeRequestMeta(req, client),
        );
      });
    },

    // Node / Connect middleware — buffers the body itself (request phase). Register it BEFORE any body
    // parser: it reads the request stream, and exposes what it read as `req.body` so a parser is not
    // also needed; a parser after it reads the same bytes. (`.express()` is the other way round — it
    // reads a body somebody else parsed.)
    // Pass { screenResponses: true } to also screen the outgoing response (buffers it).
    node(nodeOptions = {}) {
      const inspectBody = nodeOptions.inspectBody !== false;
      const maxBytes = nodeOptions.maxBodyBytes ?? 1024 * 1024;
      return withRequestSync((req, res, next) => {
        if (!inspectBody) {
          screenNodeRequest(req, res, next, '');
          return;
        }

        // Registered after a body parser, the stream is already at its end: 'data' and 'end' will not fire
        // again, and waiting for them would hold the request open for as long as the client allows. Screen
        // the body the parser left instead — a guard that stops serving the app is a worse outcome than the
        // registration order it was trying to insist on.
        if (req.readableEnded || req.body !== undefined) {
          screenNodeRequest(req, res, next, undefined, req.body);
          return;
        }

        // A body longer than the cap is screened up to the cap, as on the Fetch path, and reported. A
        // content-encoded body is decoded first, the cap counting decoded bytes.
        readRequestBody(req, maxBytes, (err, read) => {
          if (err) {
            // The body could not be read: the rest of the request is screened without it.
            notify(onError, err, 'onError');
            screenNodeRequest(req, res, next, '', undefined, true);
            return;
          }
          if (read.skip) recordSkip('request', read.skip, requestBodySkipDetail(read.skip, read, maxBytes));
          if (read.unreadCharset !== null) recordSkip('request', 'body-charset', { charset: read.unreadCharset });
          if (read.handedBack) drainAfterResponse(req, res);
          screenNodeRequest(req, res, next, read, undefined, read.skip !== null || read.unreadCharset !== null);
        });
      });

      // `parsedBody`, when given, is a body somebody else already parsed: it replaces the shaped body
      // rather than being re-serialized, because re-encoding it would have to guess a format and a form
      // body handed back as JSON resolves no `post.<field>` at all. `body` is the body text, or the
      // `readRequestBody` result this guard read it into. `truncated` says the body is not to be handed on
      // as `req.body`: only its beginning was read, or it is in a charset this guard does not read.
      function screenNodeRequest(req, res, next, body, parsedBody, truncated = false) {
        let shaped;
        let result;
        const read = typeof body === 'object' && body !== null ? body : null;
        try {
          shaped = read
            ? shapeNodeRequest(req, read, { trustedProxy: options.trustedProxy })
            : fromNodeRequest(req, body, { trustedProxy: options.trustedProxy });
          if (parsedBody !== undefined && parsedBody !== null) shaped.body = parsedBody;
          if (shaped?._multipartHeaders) recordSkip('request', 'multipart-headers');
          result = evaluateNodeRequest(engine, shaped, { inspectBody, passOver: alreadyReportedFor(req) });
          recordEvaluationSkips(result);
        } catch (err) {
          notify(onError, err, 'onError');
          return probeRequest(req.method, req.originalUrl || req.url, next, res, false, null, req);
        }
        decide(
          'request',
          result,
          () => {
            // The body was handed back to the request; it is read off and dropped, so the connection is
            // not held by a request nobody will read.
            if (typeof req.resume === 'function') req.resume();
            res.statusCode = 403;
            if (isDocumentNavigation((n) => req.headers?.[n])) {
              res.setHeader('content-type', 'text/html; charset=utf-8');
              res.end(renderBlockPage({ url: req.url || '/', code: result?.rule?.id }));
            } else {
              res.setHeader('content-type', 'application/json');
              res.end(JSON.stringify(blockBody(result)));
            }
          },
          () => {
            // A body in a charset this guard does not read is refused when blocking, rather than passed on
            // unscreened.
            if (read?.unreadCharset && mode === 'block') {
              if (typeof req.resume === 'function') req.resume();
              return unsupportedCharset(res);
            }
            // So is a multipart body whose part headers the parsers could read differently.
            if (shaped?._multipartHeaders && mode === 'block') {
              if (typeof req.resume === 'function') req.resume();
              return malformedMultipart(res);
            }
            // This guard consumed the request stream to screen it; re-expose the parsed
            // body so a downstream handler (without its own body-parser) can read it. A body cut off at
            // the cap is not re-exposed: what was parsed is only its beginning, not the request's body.
            if (inspectBody && req.body === undefined && !truncated) req.body = shaped.body;
            // A detection let through here is not reported again by a later pass on the same request.
            if (!inspectBody && result?.blocked) recordMetadataReport(req, result.rule, ruleMode(result.rule));
            // The resolution the shaping already made, carried into the response phase and the record.
            if (nodeOptions.screenResponses) wrapNodeResponse(res, reqContextFromNode(req, shaped?._clientIp));
            probeRequest(req.method, req.originalUrl || req.url, next, res, false, null, req);
          },
          () => nodeRequestMeta(req, shaped?._clientIp),
        );
      }
    },

    // Screen the `upgrade` requests (WebSocket handshakes) of a Node HTTP server before any of its
    // `upgrade` listeners runs. Returns a function that removes the screen. See `node-servers.js`.
    screenUpgrades,
  };

  // Said once per guard: each holds for every outbound call this guard would otherwise cover.
  const warnedEgress = new Set();
  const warnEgress = (message) => {
    if (warnedEgress.has(message)) return;
    warnedEgress.add(message);
    if (typeof onError === 'function') notify(onError, new Error(message), 'onError');
    else console.warn(message);
  };
  const redirectHeadersConfigured =
    options.redirectSensitiveHeaders !== undefined &&
    !(Array.isArray(options.redirectSensitiveHeaders) && options.redirectSensitiveHeaders.length === 0);
  if (!options.egress && redirectHeadersConfigured) {
    warnEgress(
      '[patchstack] redirectSensitiveHeaders is set, but egress is not enabled, so outbound Fetch redirects ' +
        'are not followed by the guard and the setting has no effect. Pass { egress: true } to apply it.',
    );
  }
  if (!options.egress && options.egressCredentialOrigins !== undefined) {
    warnEgress('[patchstack] egressCredentialOrigins needs { egress: true } to screen outbound requests.');
  }

  const egressGuardOptions = () => ({
    shouldBlock: egressShouldBlock,
    onBlock: options.onEgressBlock,
    // Route egress coverage gaps (a DNS resolver failure / no resolver on this runtime) into the
    // same skip accounting as the request/response phases.
    onSkip: ({ reason, detail }) => recordSkip('egress', reason, detail),
    onWarning: warnEgress,
    dnsScreen: options.screenDns !== false,
    allowHosts,
    redirectSensitiveHeaders: options.redirectSensitiveHeaders,
    egressCredentialOrigins: options.egressCredentialOrigins,
    sockets: options.egressSockets === true,
  });

  // Egress interception wraps the global fetch, node:http/https and node:net. `egress: true` installs it
  // now. Left unset, it is installed while the rules the live service delivered (fetched now, or cached
  // from a fetch) carry egress rules and its opt-in, and released when they stop, so a site turns it on
  // from its rules without a restart and pays nothing for it until then. Bundled rules never turn it on.
  // `egress: false` (or `PATCHSTACK_EGRESS=0`) keeps it off.
  if (egressOff) {
    // Nothing is installed.
  } else if (options.egress) {
    // The outbound guard failing to install leaves the request screen in place: a protection that failed
    // here would leave the guard templates passing every request through unscreened. A configuration it
    // refuses still fails the protection, before anything is installed.
    credentialHeaderNames(options.redirectSensitiveHeaders);
    parseCredentialOrigins(options.egressCredentialOrigins);
    try {
      protection.uninstallEgress = await installEgressGuard(egressGuardOptions());
    } catch (err) {
      notify(onError, new Error(`Patchstack: outbound calls are not screened, the outbound guard could not be installed (${err?.message ?? err})`), 'onError');
    }
  } else if (options.egress === undefined) {
    let installing = null;
    let uninstall = null;
    let stopped = false;
    let announced = false;
    syncLiveEgress = () => {
      const wanted = deliveredEgressCount > 0 && !stopped;
      if (wanted && !installing) {
        if (!announced) {
          announced = true;
          // eslint-disable-next-line no-console
          console.warn('[patchstack] outbound calls are now screened: the delivered rules turned on the egress guard (egress: false or PATCHSTACK_EGRESS=0 keeps it off)');
        }
        installing = installEgressGuard(egressGuardOptions()).then((release) => {
          if (stopped || deliveredEgressCount === 0) {
            release();
            installing = null;
            return;
          }
          uninstall = release;
        }, (err) => {
          installing = null;
          notify(onError, err, 'onError');
        });
      } else if (!wanted && uninstall) {
        const release = uninstall;
        uninstall = null;
        installing = null;
        release();
      }
    };
    // Returns the pending install, if there is one, which releases the guard as it lands.
    protection.uninstallEgress = () => {
      stopped = true;
      const pending = installing;
      syncLiveEgress();
      return pending ?? undefined;
    };
    syncLiveEgress();
    // The guard installs asynchronously: a protection is returned once it is in place.
    if (installing) await installing;
  }

  // Live rule refresh. The guard otherwise reads its rules once, at process start — so a rule that
  // only becomes relevant after boot (a dependency added mid-session and flagged by Patchstack for JavaScript, a
  // zero-day published) never applies until the process restarts. A refresh re-fetches and
  // hot-swaps the engines in place; the same tick can be driven by a poll loop (`refreshMs`), a
  // manual `protection.refresh()`, or an authenticated push (`protection.refreshHandler()`).
  const cwd = workingDirectory(options);
  const live = Boolean(options.siteUuid || options.token);
  const configuredRefreshMs = rulesRefreshMs(options.refreshMs ?? undefined);
  // A live guard refreshes unless told not to: `refreshMs: 0` (or any value that is not positive) is the
  // opt-out, and leaving it unset is not.
  const refreshDefaulted = live && configuredRefreshMs === undefined;
  const refreshMs = refreshDefaulted ? DEFAULT_LIVE_REFRESH_MS : configuredRefreshMs;
  const refreshSecret = options.refreshSecret ?? (typeof process !== 'undefined' ? process.env.PATCHSTACK_REFRESH_SECRET : undefined);
  // The manifest re-post rides only on a refresh the caller asked for. The default interval exists to keep
  // rules current, and must not start scanning the project and posting from a guard that never did.
  const refreshable = live && ((refreshMs > 0 && !refreshDefaulted) || Boolean(refreshSecret));

  // On the Patchstack for JavaScript (siteUuid) path, re-post the dependency manifest before re-fetching. Adding
  // one package may run no package-manager script that reports it (`pnpm add <pkg>`); reporting here lets
  // the server flag a newly-added vulnerable dependency and the SAME tick's rule fetch pick up its
  // rule. Loaded once, up front, only when a refresh path is enabled — a refresh-off production
  // guard never pulls in the scan pipeline; a load/report failure never blocks the rule refresh.
  let reporter = null;
  if (refreshable && options.siteUuid && options.reportManifest !== false && cwd && !keyRefused) {
    try {
      ({ reportManifest: reporter } = await import('./refresh-manifest.js'));
    } catch (err) {
      notify(onError, err, 'onError'); // scan pipeline unavailable (e.g. an edge runtime) — rules still refresh
    }
  }

  let recovery = null;
  const requestInterval = options.requestRefreshMs ?? refreshMs ?? 0;
  // The 30-second background re-check is for guards whose interval was chosen for them by a template or the
  // caller. A guard on the default interval refreshes every 5 minutes: on a request only once its rules are
  // that old, which is what keeps a host that freezes between requests current.
  const backgroundMs = refreshDefaulted && options.requestRefreshMs === undefined ? 0 : BACKGROUND_CHECK_MS;
  // A request-triggered refresh is the ONLY one a freeze-between-requests host runs — its background timer
  // never fires — and on such a host the fetch cannot continue after the response, so it has to finish
  // in-request. The old 250ms budget aborted a cold fetch mid-handshake, so the refresh never completed and
  // backed off: rules froze at boot until a redeploy. The budget has to cover a cold fetch. It still bounds
  // only the one due request per interval (single-flight), and a warm host returns well under it.
  const requestBudget = Number.isFinite(options.requestRefreshTimeoutMs) ? Math.max(50, Math.min(options.requestRefreshTimeoutMs, 3000)) : 2500;
  let activeRefresh = null;
  // Which refresh is the current one. One the settle bound below gave up on can still finish later; it
  // must not apply or store what it read, or it would put back rules older than a refresh started since.
  let refreshGeneration = 0;
  const performRefresh = async (fromRequest = false, generation = refreshGeneration) => {
    const superseded = () => generation !== refreshGeneration;
    if (refreshStopped) return {ok:false};
    // Not with a refused key: the manifest post reads the same key from the project and is refused every tick.
    if (reporter && !fromRequest && !keyRefused) {
      try {
        await reporter(cwd);
      } catch (err) {
        notify(onError, err, 'onError'); // a failed report must not stop the rule refresh
      }
    }
    // Derived from the origin in force, re-reading the environment, rather than resent from the last
    // reported value: an opt-out that appeared since the previous request has to travel on THIS one. Held
    // in a binding because the acknowledgement below compares against exactly what this request carried.
    const declaredState = stateFor(currentOrigin).state;
    await linkAwaitedProbes();
    const resolve = (credential) => resolveRules(options, store, {
      probes: probeFetchState(),
      timeoutMs: fromRequest ? requestBudget : options.refreshTimeoutMs,
      pulseAuth: credential,
      egress: !egressOff,
      detectionState: declaredState,
      superseded,
    });
    let next = await resolve(rulesAuth);
    if (refreshStopped || superseded()) return {ok:false};
    // A key revoked while the app runs: everything built with it goes on with the reader, as after a restart.
    // Only once the reader is let in: a service that refuses both for a moment says nothing about the key.
    if (refusesKey(next.source)) {
      const read = await resolve(reader);
      if (refreshStopped || superseded()) return {ok:false};
      if (read.source?.ok && leaveRefusedKey(next.source)) {
        detections?.setCredential(rulesAuth);
        liveReporter = newLiveReporter();
        next = read;
      }
    }
    synchronization = next.synchronization ?? null;
    if (next.source?.ok) lastCheckedAt = Date.now();
    rulesFetchedAt = typeof next.fetchedAt === 'number' ? next.fetchedAt : null;
    noteRuleAge();
    mode = resolveMode(options, next);
    noteModeOverride(next);
    applyBundle(next);
    await linkAwaitedProbes();
    noteRuleSource(next.source);
    if (next.source?.ok !== false) recovery?.stop();
    // Recomputed from the origin this refresh resolved. Within one process the reachable changes are a
    // rules source that STARTS being the platform's, and an opt-out appearing in the environment. It
    // cannot stop being the platform's: once a bundle has been accepted the memory tier holds it, so a
    // later failed fetch still resolves to `cache`. A refused key gives way to the reader above.
    await applyAndAcknowledge(next.source?.origin, declaredState);
    // After the swap, and only after it: later detections belong to the bundle now running. A refresh
    // that fell back to the cached or bundled ruleset kept the previous rules, and `store.read()` then
    // still holds the previous identity — which is exactly the answer that stays true.
    if (detections) detections.setRulesEtag((await store.read())?.etag ?? null);

    // The tick's own outcome, separate from the guard's. `resolveRules` deliberately absorbs an API or
    // network failure and returns usable rules, which is right for protection and wrong for a poller:
    // a scheduler that only counts THROWN errors reads a fleet-wide outage as a healthy poll and keeps
    // knocking at the normal interval. Reported, not thrown — a caller's manual `refresh()` must not
    // start failing because the platform is down and the cached rules held.
    if (!fromRequest && next.source?.interrupted !== true) requestRefresher?.note(next.source?.ok !== false);
    return next.source ?? { ok: true };
  };
  // How long one refresh may hold the single flight. Its fetches have their own timeouts, but a fetch a
  // framework holds open ignores them, and a refresh that never settled would stop every later one: no new
  // rules and no switch-off for the life of the process.
  const refreshSettleMs = Math.max(60_000, 2 * (Number(options.refreshTimeoutMs) > 0 ? Number(options.refreshTimeoutMs) : 30_000));
  // The bound is kept on the clock as well: a host that ends a request's work with its response ends the
  // refresh and the timer below together. Shorter there for a refresh a request started, whose fetches have
  // the request's budget: the next one due must not wait for it.
  let activeUntil = 0;
  const refreshBound = (ms) => {
    let timer;
    const expired = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: false }), Math.ceil(ms));
      timer?.unref?.();
    });
    return { expired, clear: () => clearTimeout(timer) };
  };
  const runRefreshTick = (fromRequest = false) => {
    const left = activeUntil - monotonicNow();
    if (activeRefresh && left > 0) {
      if (fromRequest) return activeRefresh;
      const bound = refreshBound(left);
      return Promise.race([activeRefresh, bound.expired]).catch(() => {}).then(() => { bound.clear(); return runRefreshTick(); });
    }
    // From outside any render this one started in: Next.js holds a fetch made inside a prerender open.
    const generation = ++refreshGeneration;
    const work = outsideRender(() => performRefresh(fromRequest, generation));
    const bound = refreshBound(refreshSettleMs);
    activeUntil = monotonicNow() + (fromRequest ? 2 * requestBudget : refreshSettleMs);
    const current = Promise.race([work, bound.expired]).finally(() => { bound.clear(); if (activeRefresh === current) activeRefresh = null; });
    activeRefresh = current;
    return current;
  };

  requestRefresher = requestRefresh(() => runRefreshTick(true), {
    intervalMs: live && (options.token || rulesAuth) && Number.isFinite(requestInterval) && requestInterval > 0 ? Math.max(1000, requestInterval) : 0,
    backgroundMs,
    timeoutMs: requestBudget,
  });
  if (ruleSource.interrupted === true) requestRefresher.expire();

  if (options[SELF_STARTED] === true) protection[REQUEST_REFRESH] = beforeRequest;

  // Explicit triggers queue one follow-up tick. Requests instead share any active work, without
  // queuing another fetch for every visitor. Both paths use the same underlying single flight.
  const refreshTick = serialise(runRefreshTick);

  if (live) {
    // Manual one-shot refresh (also the primitive the loop + push endpoint run).
    protection.refresh = () => refreshTick();
    // Authenticated push endpoint — the platform/SaaS hits it for an immediate refresh. No secret
    // configured → the handler 404s (never an open refresh trigger).
    protection.refreshHandler = () => makeRefreshHandler(refreshTick, refreshSecret);
  }

  const startupDeadline = options.startupRulesRetry === true && localBuildId ? Date.now() + 60_000 : 0;
  const startupInterval = () => Date.now() < startupDeadline
    && (ruleSource.ok !== true || synchronization?.matched !== true || synchronization.mapRules !== 'ready') ? 5000 : undefined;
  // Only with a credential to ask with: the site-addressed rules endpoint refuses a request without one, the
  // credential is resolved once at boot, and asking again forever would change nothing. The boot warning
  // above already says what is missing. A loop the caller configured runs regardless, as it always has.
  const canAsk = Boolean(options.token || rulesAuth);
  const loop = refreshMs > 0 && live && (canAsk || !refreshDefaulted)
    ? startRefresh(refreshTick, { refreshMs, startupInterval, onError })
    : null;
  // The first resolution was not clean and no configured loop will try again soon: retry on a short,
  // lengthening schedule until one is clean, rather than serving stale or fallback rules until the next
  // interval or for the life of the process. The default loop's interval is long, so it does not replace this.
  recovery = live && canAsk && (!loop || refreshDefaulted) && ruleSource.ok === false ? startRecovery(refreshTick, { onError }) : null;
  // A function's boot that ran out of time asks again at once, with a refresh's own timeout, and no request
  // waits for it.
  if (inFunction && live && canAsk && ruleSource.reason === 'Request timed out' && ruleSource.interrupted !== true) {
    const late = Promise.resolve(refreshTick()).catch((err) => notify(onError, err, 'onError'));
    hostWaitUntil(null, [])?.(late);
  }

  // One method, always present, that reaches everything holding a timer, a buffer or a process-wide
  // hook: the refresh loop, the block log, the detection reporter, the outbound screen. Always present
  // because a lifecycle method that exists only for some configurations is one a caller cannot rely on
  // — and each of these components can be the only one installed, so any of them can be the one left
  // running.
  //
  // Returns a promise that settles when the reporter has finished draining, so a host shutting down can
  // await it rather than racing the last batch against process exit. Bounded and best-effort — a runtime
  // that terminates regardless still wins — and ignoring the return behaves exactly as before.
  protection.stop = () => {
    refreshStopped = true;
    probesAwaited = false;
    requestRefresher.stop();
    loop?.stop();
    recovery?.stop();
    // This protection's outbound screen leaves the shared guard; other protections keep theirs. A guard
    // still being installed is released as it lands, which the returned promise waits for.
    const egressLeaving = protection.uninstallEgress?.();
    // This protection's probe rules leave the runtime; other protections keep theirs.
    probes?.detach();
    releaseEntries?.();
    // Both reporters, because the promise says every buffer this reaches is finished with. Waiting only
    // for one would resolve while the other still had records outstanding — and resolve immediately in a
    // configuration where the one being waited for was never built.
    const outstanding = [firewallLog?.stop(), detections?.stop(), egressLeaving].filter(
      (wait) => wait && typeof wait.then === 'function',
    );

    return Promise.all(outstanding).then(() => undefined);
  };
  // The rule refresh only: the poll loop and the recovery retries. The reporters and this protection's
  // outbound screen keep running; `stop()` ends those as well.
  protection.stopRefresh = () => {
    requestRefresher.stop();
    loop?.stop();
    recovery?.stop();

    return Promise.resolve();
  };
  // Which of the three states reporting is in: requested and running, requested but undeliverable, or
  // not requested. A boolean would collapse the middle one into "off", which is the reassuring reading.
  // A getter, because the state follows refreshes: a property assigned once would report the boot value
  // for the life of the process, including after reporting started or stopped.
  Object.defineProperty(protection, 'ruleSource', {
    get: () => ({ ...ruleSource }),
    enumerable: true,
  });
  Object.defineProperty(protection, 'synchronization', {get:runtimeStatus, enumerable:true});
  Object.defineProperty(protection, 'detectionReporting', {
    get: () => detectionReporting,
    enumerable: true,
  });
  // Delivery health while there is a reporter: what was attempted, acknowledged, refused, and dropped.
  // Undefined when there is none, so "no reporter" and "a reporter with nothing to show" stay apart.
  Object.defineProperty(protection, 'detectionHealth', {
    get: () => (detections ? () => detections.health() : undefined),
    enumerable: true,
  });
  // The same for the block log, when there is one: accepted, delivered, failed, dropped, and still queued.
  Object.defineProperty(protection, 'blockLogHealth', {
    get: () => (firewallLog ? () => firewallLog.health() : undefined),
    enumerable: true,
  });

  return protection;
}

/** The accessor behind `name` on `obj` or its prototype chain, or null when it is a plain value. */
function accessorOf(obj, name) {
  for (let o = obj; o; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, name);
    if (d) return typeof d.get === 'function' ? d.get : null;
  }
  return null;
}

/** The error Node raises for a header operation once the head has gone. */
function headersSentError(verb) {
  return Object.assign(new Error(`Cannot ${verb} headers after they are sent to the client`), { code: 'ERR_HTTP_HEADERS_SENT' });
}

/**
 * Resolve runtime enforcement mode.
 * Precedence: PATCHSTACK_MODE env > Patchstack for JavaScript `enforcement` on the rules bundle > options.mode > dry-run.
 */
// The bodies Next.js's API routes parse as text in their declared charset: JSON, forms and text.
const PARSED_AS_TEXT = /^\s*(?:application\/(?:[\w.+-]*\+)?json|application\/x-www-form-urlencoded|text\/[\w.+-]+)\s*(?:;|$)/i;

/** Whether `request` is a Next.js request (a `NextRequest`, which carries `nextUrl`). */
function isNextRequest(request) {
  return typeof request === 'object' && request !== null && 'nextUrl' in request;
}

/** The answer to a request whose body is in a charset the guard does not read. */
function unsupportedCharsetResponse() {
  return new Response(JSON.stringify({ error: 'Unsupported charset', message: 'The request body charset is not supported.' }), {
    status: 415,
    headers: { 'content-type': 'application/json' },
  });
}

function resolveMode(options, bundle) {
  const env = typeof process !== 'undefined' ? process.env?.PATCHSTACK_MODE : undefined;
  if (env === 'block' || env === 'dry-run') return env;
  if (bundle?.enforcement === 'block' || bundle?.enforcement === 'dry-run') return bundle.enforcement;
  if (options?.mode === 'block') return 'block';
  if (options?.mode === 'dry-run') return 'dry-run';
  return 'dry-run';
}

/**
 * The two files a credential can live in, in the order they are read.
 *
 * Setup writes the credential to the local file and the public identity to the other one, because the
 * public file is meant to be committed. The committed file is still read second: installs that predate
 * the split keep their credential there, and a guard that stopped authenticating on upgrade would lose
 * live rules and reporting on every one of them.
 */
const CREDENTIAL_FILES = ['.patchstackrc.local.json', '.patchstackrc.json'];

function workingDirectory(options) {
  if (options?.cwd !== undefined) return options.cwd;
  try {
    // Some edge runtimes expose a process facade whose filesystem methods throw when called.
    return typeof process !== 'undefined' && typeof process.cwd === 'function' ? process.cwd() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A credential field from the config files, or undefined.
 *
 * fs/path are imported LAZILY — this module must stay loadable on edge runtimes (Next edge middleware,
 * Workers, Deno, Supabase Functions), where a static `node:fs` import fails to resolve and would take the
 * guard down.
 */
async function readCredentialField(options, field) {
  const cwd = workingDirectory(options);
  if (!cwd) return undefined;

  let readFileSync;
  let join;
  try {
    const [fs, pathMod] = await Promise.all([import('node:fs'), import('node:path')]);
    readFileSync = fs.readFileSync;
    join = pathMod.join;
  } catch {
    return undefined; // no filesystem on this runtime
  }

  for (const filename of CREDENTIAL_FILES) {
    try {
      const value = JSON.parse(readFileSync(join(cwd, filename), 'utf8'))?.[field];
      if (typeof value === 'string' && value.length > 0) return value;
    } catch {
      /* missing or unparseable — try the next one */
    }
  }

  return undefined;
}

/**
 * The `site` object of `.patchstackrc.json` (`{ hosts, values }`), for probe rules that compare with the
 * site's own hostnames and values; undefined when there is none or no file system.
 */
async function readSiteConfig(options, kit) {
  const cwd = workingDirectory(options);
  if (!cwd) return undefined;
  try {
    const [fs, pathMod] = await Promise.all([import('node:fs'), import('node:path')]);
    return kit.siteConfigIn(fs, pathMod, cwd);
  } catch {
    return undefined;
  }
}

/**
 * The host fields of a Node request or a fetch `Request` for `$request.host` (see probes/checks.js), read
 * when a check first asks: its `Host`, the first forwarded host, and the peer address the probe runtime
 * checks against the `trustedProxy` policy. An Express app's own `trust proxy` setting, asked about that
 * peer as Express asks, trusts the forwarded host too.
 */
function requestHostFields(req, peerOf) {
  const headers = req.headers;
  if (headers && typeof headers.get === 'function') {
    let host = headers.get('host');
    if (!host && typeof req.url === 'string') {
      try {
        host = new URL(req.url).host;
      } catch {
        host = null;
      }
    }
    const peer = peerOf(req, []);
    return { host: host ?? undefined, forwardedHost: headers.get('x-forwarded-host') ?? undefined, peer: typeof peer === 'string' ? peer : undefined };
  }
  if (!headers || typeof headers !== 'object') return null;
  const peer = typeof req.socket?.remoteAddress === 'string' ? req.socket.remoteAddress : undefined;
  let framework = false;
  try {
    const trusts = typeof req.app?.get === 'function' ? req.app.get('trust proxy fn') : null;
    framework = peer !== undefined && typeof trusts === 'function' && trusts(peer, 0) === true;
  } catch {
    framework = false;
  }
  const forwarded = headers['x-forwarded-host'];
  return {
    host: typeof headers.host === 'string' ? headers.host : undefined,
    forwardedHost: typeof forwarded === 'string' ? forwarded : Array.isArray(forwarded) ? forwarded[0] : undefined,
    peer,
    trustProxy: framework,
  };
}

/**
 * The reader of a request's inputs for `fromRequest` probe checks: `(coordinate) => values | null`,
 * resolved as request rules resolve them (`get.<name>`, `post.<path>`, `cookie.<name>`, `query`, `body`).
 * Built on first use, from the request as the application has it then: the query string from its URL,
 * and the body a Node framework parsed onto it (`req.body`, own data of a plain object or a string). A
 * fetch `Request`'s body, or a Node body nothing parsed, is not read: coordinates in it are null, so a check
 * on them is inconclusive.
 */
function requestInputsOf(req) {
  let resolver = null;
  let bodyKnown = false;
  const build = () => {
    const headers = req.headers;
    let url = '/';
    let cookie;
    if (headers && typeof headers.get === 'function') {
      url = typeof req.url === 'string' ? req.url : '/';
      cookie = headers.get('cookie') ?? undefined;
    } else {
      url = typeof req.originalUrl === 'string' ? req.originalUrl : typeof req.url === 'string' ? req.url : '/';
      cookie = typeof headers?.cookie === 'string' ? headers.cookie : undefined;
      const descriptor = Object.getOwnPropertyDescriptor(req, 'body');
      let body = descriptor && Object.prototype.hasOwnProperty.call(descriptor, 'value') ? descriptor.value : undefined;
      // A text body counts where it is JSON; other text is not read as fields.
      if (typeof body === 'string' && body.length <= MAX_INPUT_BODY_TEXT) {
        try {
          body = JSON.parse(body);
        } catch {
          body = undefined;
        }
      }
      const proto = body && typeof body === 'object' && !isProxyValue(body) ? Object.getPrototypeOf(body) : undefined;
      if (proto === Object.prototype || proto === null || Array.isArray(body)) {
        bodyKnown = true;
        return { url, query: queryOf(url), body, headers: cookie ? { cookie } : {} };
      }
    }
    return { url, query: queryOf(url), body: {}, headers: cookie ? { cookie } : {} };
  };
  return (coordinate) => {
    resolver ??= new RequestResolver(build());
    if ((coordinate === 'body' || coordinate.startsWith('post.')) && !bodyKnown) return null;
    return resolver.resolve(coordinate);
  };
}

/** The longest URL, or text body, whose fields `fromRequest` checks read. */
const MAX_INPUT_BODY_TEXT = 65536;

/** A URL's query string as request rules read it: each name to its value, or its values. */
function queryOf(url) {
  const query = {};
  try {
    const at = url.indexOf('?');
    if (at === -1 || url.length > MAX_INPUT_BODY_TEXT) return query;
    for (const [key, value] of new URLSearchParams(url.slice(at + 1))) {
      // A repeated key grows its own array in place: one copy per value would be quadratic in the repeats.
      if (!Object.prototype.hasOwnProperty.call(query, key)) Object.defineProperty(query, key, { value, enumerable: true, writable: true, configurable: true });
      else if (Array.isArray(query[key])) query[key].push(value);
      else query[key] = [query[key], value];
    }
  } catch {
    // An unreadable query adds nothing.
  }
  return query;
}

/** Whether `PATCHSTACK_EGRESS=0` (or `false`, `off`) keeps the egress guard off. */
function egressSwitchedOff() {
  const value = typeof process !== 'undefined' ? process.env?.PATCHSTACK_EGRESS : undefined;
  return typeof value === 'string' && ['0', 'false', 'off', 'no'].includes(value.trim().toLowerCase());
}

/** WP-format api_key for connector /api/logs/log. Never use the public site UUID. */
async function resolveApiKey(options) {
  if (typeof options?.apiKey === 'string' && options.apiKey.length > 0) return options.apiKey;
  if (typeof process !== 'undefined') {
    const fromEnv = process.env?.PATCHSTACK_API_KEY;
    if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  }

  return readCredentialField(options, 'apiKey');
}

/**
 * Credential for the authenticated rules lookup (ADR-0018). Same resolution
 * order and the same edge-runtime caution as resolveApiKey, and falls back to
 * it so guards installed before pulseAuth existed keep authenticating.
 *
 * Returning undefined does not fail the boot — protection still runs on the cached or bundled rules —
 * but the fetch then goes out unauthenticated and the platform refuses it, so the guard stops receiving
 * rules. That is why the caller warns about it at boot rather than treating it as a normal state.
 */
/**
 * The rules refresh interval: `PATCHSTACK_RULES_REFRESH_SECONDS`, when set to a positive number, overrides
 * the one the guard was written with, so a deployment can change it without editing the guard.
 */
function rulesRefreshMs(configured) {
  const raw = typeof process !== 'undefined' ? process.env?.PATCHSTACK_RULES_REFRESH_SECONDS : undefined;
  const seconds = Number(raw);
  if (raw === undefined || raw === '' || !Number.isFinite(seconds) || seconds <= 0) return configured;
  return Math.max(5, seconds) * 1000;
}

export async function resolvePulseAuth(options) {
  if (typeof options?.pulseAuth === 'string' && options.pulseAuth.length > 0) return options.pulseAuth;
  if (typeof process !== 'undefined') {
    const fromEnv = process.env?.PATCHSTACK_PULSE_AUTH;
    if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  }
  const fromFile = await readCredentialField(options, 'pulseAuth');
  if (fromFile !== undefined) return fromFile;

  return resolveApiKey(options);
}

// --- phase / response helpers -------------------------------------------

function byPhase(rules, phase) {
  return (rules ?? []).filter((r) => (r.phase ?? 'request') === phase);
}

// Classify a content-type for response screening: 'text' = screen; 'sniff' = screen only if the
// bytes aren't binary (octet-stream is often a misdeclared JSON export/config); 'skip' = pass
// through unscreened (live streams, known binary families). SSE is matched on the EXACT base type,
// not a loose substring — `application/json; profile="event-stream"` is not a stream.
function baseContentType(ct) {
  return String(ct || '').toLowerCase().split(';')[0].trim();
}
/**
 * Vercel's context for the request being handled, which carries its `waitUntil`, or null.
 *
 * Vercel sets it on every function and middleware invocation; `@vercel/functions` reads it the same way.
 * It is the only place a Next.js middleware that receives the request alone can reach `waitUntil`.
 */
function vercelRequestContext() {
  try {
    const context = globalThis[Symbol.for('@vercel/request-context')]?.get?.();
    return typeof context?.waitUntil === 'function' ? context : null;
  } catch {
    return null;
  }
}

/**
 * Supabase Edge Functions' runtime global, which carries its `waitUntil`, or null. A function there receives
 * the request alone, so this global is the only place it can be reached.
 */
function edgeRuntimeContext() {
  try {
    const runtime = globalThis.EdgeRuntime;
    return runtime && typeof runtime === 'object' && typeof runtime.waitUntil === 'function' ? runtime : null;
  } catch {
    return null;
  }
}

/**
 * The Workers runtime's own `waitUntil`, which acts on the request being served, or null. A framework on a
 * Worker (Astro, SvelteKit, React Router, Nuxt) calls its middleware without the execution context.
 */
function workerContext() {
  const workers = nodeBuiltin('cloudflare:workers');
  return typeof workers?.waitUntil === 'function' ? workers : null;
}

/**
 * The host's way to keep work alive after the response (`waitUntil` on Cloudflare Workers), or null.
 *
 * Hosts offer it in different places, so it is found by shape: an execution-context argument beside the
 * request (a Worker's own `fetch(request, env, ctx)`), on the request itself, where Nitro and srvx put
 * it (`request.waitUntil`, `request.runtime.cloudflare.context`) because they call the app with the
 * request alone, in the Workers runtime itself, in Vercel's request context, or on Supabase's `EdgeRuntime`
 * global. A host that refuses the work is treated as offering none.
 */
function hostWaitUntil(request, hostArgs) {
  const ctx = hostArgs.find((arg) => arg && typeof arg === 'object' && typeof arg.waitUntil === 'function')
    ?? (request && typeof request.waitUntil === 'function' ? request : null)
    ?? (typeof request?.runtime?.cloudflare?.context?.waitUntil === 'function' ? request.runtime.cloudflare.context : null)
    ?? workerContext()
    ?? vercelRequestContext()
    ?? edgeRuntimeContext();
  if (!ctx) return null;

  return (promise) => {
    try {
      ctx.waitUntil(promise);
    } catch {
      /* refused: what it carried is retried on a later request */
    }
  };
}

function screenableContentType(ct) {
  const base = baseContentType(ct);
  if (base === 'text/event-stream') return 'skip'; // live token/SSE stream — never buffer
  if (base === '') return 'text';
  if (/(json|text|xml|html|javascript|csv|yaml|x-www-form-urlencoded)/.test(base)) return 'text';
  if (base === 'application/octet-stream') return 'sniff'; // maybe a text/JSON export mislabeled
  return 'skip'; // image/video/audio/font/pdf/zip/wasm/… — don't buffer binary
}
/** What a response rule's prefilter looks for its anchors in, lower-cased: the body and every header value. */
function prefilterText(body, headers) {
  const values = [];
  for (const value of Object.values(headers ?? {})) {
    if (Array.isArray(value)) values.push(...value.map(String));
    else if (value !== undefined && value !== null) values.push(String(value));
  }

  return [body, ...values].join('\n').toLowerCase();
}

// Cheap binary sniff over a byte prefix: a NUL byte, or many control chars, means "don't treat as text".
function looksBinary(bytes) {
  const n = Math.min(bytes.length, 512);
  let ctrl = 0;
  for (let i = 0; i < n; i++) {
    const b = bytes[i];
    if (b === 0) return true;
    if (b < 9 || (b > 13 && b < 32)) ctrl++;
  }
  return n > 0 && ctrl / n > 0.1;
}

/** The `onSkip` detail for a request body the Node adapter read only in part, or could not decode. */
function requestBodySkipDetail(reason, read, limit) {
  if (reason === 'read-failed') return { bytes: read.size };
  const detail = reason === 'body-cap' || reason === 'decode-ratio' ? { bytes: read.size, limit } : {};
  return read.encoding ? { ...detail, encoding: read.encoding } : detail;
}

/** The content codings a `Content-Encoding` value declares, `identity` left out. Empty: not encoded. */
function declaredCodings(value) {
  const raw = Array.isArray(value) ? value.join(',') : String(value ?? '');

  return raw.toLowerCase().split(',').map((c) => c.trim()).filter((c) => c !== '' && c !== 'identity');
}

/**
 * Whether a body under a declared content coding is still encoded — not readable as text.
 *
 * The header alone does not say: `fetch()` decodes a compressed response and keeps its
 * `Content-Encoding`, so a proxied response can declare `gzip` and carry plain text. Encoded output is
 * binary-looking or not valid UTF-8; text that is neither is read as the text it is.
 */
function stillEncoded(bytes) {
  if (looksBinary(bytes)) return true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);

    return false;
  } catch {
    return true;
  }
}

// Charset labels whose bytes read as UTF-8. ASCII is a subset of it.
const UTF8_CHARSETS = new Set(['utf-8', 'utf8', 'unicode-1-1-utf-8', 'us-ascii', 'ascii']);
// Encodings with more than one byte per character, whose bytes never read as ASCII text.
const WIDE_CHARSET = /^(?:utf-?(?:16|32)|ucs-?[24]|unicode|iso-10646)/;

/** The `charset` parameter of a Content-Type value, lower-cased, or null. */
function declaredCharset(ct) {
  const m = /;\s*charset\s*=\s*(?:"([^"]*)"|([^;\s]*))/i.exec(String(ct ?? ''));
  const label = m ? (m[1] ?? m[2] ?? '').trim().toLowerCase() : '';

  return label || null;
}

/**
 * How a body's bytes read for screening, which reads text as UTF-8.
 *
 * A byte-order mark decides first, as it does for a client. A UTF-8 one is left out of the text screened
 * and put back in front of a rewritten body (`bom`), so the client keeps reading it as UTF-8 whatever the
 * declared charset says. Otherwise the declared charset does: a UTF-8
 * label, or none, reads as UTF-8. Any other label reads identically only over plain ASCII bytes — no
 * byte above 0x7F, no NUL, and no ESC, which switches a stateful encoding — and a rewrite of it must then
 * stay ASCII. Anything else cannot be read here: `{ skip: <charset> }`.
 */
function charsetReading(ct, bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { ascii: false, bom: true };
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return { skip: 'utf-16le' };
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return { skip: 'utf-16be' };
  const charset = declaredCharset(ct);
  if (!charset || UTF8_CHARSETS.has(charset)) return { ascii: false };
  if (WIDE_CHARSET.test(charset)) return { skip: charset };
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b >= 0x80 || b === 0x00 || b === 0x1b) return { skip: charset };
  }

  return { ascii: true };
}

/** `{ text, ascii, bom }` to screen, or an `unsupported-charset` skip naming the charset. */
function decodeForScreening(ct, bytes) {
  const reading = charsetReading(ct, bytes);
  if (reading.skip) return { skip: 'unsupported-charset', charset: reading.skip };

  // The decoder drops a UTF-8 byte-order mark, which `bom` records.
  return { text: new TextDecoder().decode(bytes), ascii: reading.ascii, bom: reading.bom === true };
}

/** A rewritten body with the UTF-8 byte-order mark its original carried. */
function withBom(bom, body) {
  return bom ? '\uFEFF' + body : body;
}

/** A rewrite that cannot be sent in the charset of the body it replaces: non-ASCII into an ASCII-only one. */
function outgrowsCharset(ascii, body) {
  return ascii === true && /[^\x00-\x7f]/.test(body);
}

const KEPT_ESCAPES = new Set([0x22, 0x5c, 0x3c, 0x3e, 0x26, 0x27]);

/**
 * A JSON body with its string escapes read the way a JSON parser reads them, for screening.
 *
 * `\uXXXX` for printable ASCII and `\/` become the characters they stand for, so a value is screened as
 * the client will see it. What an escape protects stays escaped: the quote, the backslash and control
 * characters, which keep the document well-formed; `<`, `>`, `&`, `'` and a `\/` after `<`, which keep it
 * safe to place in markup. The result parses to the same value. A body that is not JSON is returned as it
 * is.
 */
function readJsonEscapes(text) {
  if (!text.includes('\\u') && !text.includes('\\/')) return text;
  try {
    JSON.parse(text);
  } catch {
    return text;
  }

  return text.replace(/\\(?:u([0-9a-fA-F]{4})|([\s\S]))/g, (whole, hex, ch, offset) => {
    if (hex === undefined) return ch === '/' && text[offset - 1] !== '<' ? '/' : whole;
    const code = parseInt(hex, 16);
    if (code < 0x20 || code > 0x7e || KEPT_ESCAPES.has(code)) return whole;

    return String.fromCharCode(code);
  });
}

// Returns { text } when the body was fully buffered for screening, or { skip: <reason> } when it was
// NOT screened — the reason is surfaced to `onSkip`/coverage so a fail-open bypass is observable
// instead of silent (an unscreened response is a real hole in enforcement).
async function readTextResponse(response, cap = DEFAULT_SCREEN_CAP) {
  if (!response || typeof response.clone !== 'function') return { skip: 'not-a-response' };
  const ct = response.headers?.get?.('content-type') || '';
  const kind = screenableContentType(ct);
  if (kind === 'skip') return { skip: baseContentType(ct) === 'text/event-stream' ? 'live-stream' : 'non-text-content-type' };
  const codings = declaredCodings(response.headers?.get?.('content-encoding'));
  const encodedSkip = () => ({ skip: 'encoded-body', encoding: codings.join(', ') });
  const sniff = kind === 'sniff';
  const len = Number(response.headers?.get?.('content-length') || 0);
  if (len && len > cap) return { skip: 'body-cap' };
  let clone;
  try {
    clone = response.clone();
  } catch {
    return { skip: 'clone-failed' };
  }

  // Read only through the cap. Cancelling the clone at that point keeps the unread original branch from
  // making the stream tee retain the remainder before the response is handed back.
  const body = clone.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let size = 0;
    let sniffed = !sniff;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (!sniffed) {
          sniffed = true;
          if (looksBinary(value)) {
            void reader.cancel().catch(() => {});
            return { skip: 'binary-body' };
          }
        }
        size += value.byteLength;
        if (size >= cap) {
          void reader.cancel().catch(() => {});
          return { skip: 'body-cap' };
        }
        chunks.push(value);
      }
    } catch {
      void reader.cancel().catch(() => {});
      return { skip: 'read-failed' };
    } finally {
      reader.releaseLock();
    }
    const bytes = concatBytes(chunks, size);
    if (codings.length > 0 && stillEncoded(bytes)) return encodedSkip();
    try {
      return decodeForScreening(ct, bytes);
    } catch {
      return { skip: 'decode-failed' };
    }
  }

  try {
    if (codings.length > 0 || typeof clone.arrayBuffer === 'function') {
      const bytes = new Uint8Array(await clone.arrayBuffer());
      if (bytes.byteLength > cap) return { skip: 'body-cap' };
      if (codings.length > 0 && stillEncoded(bytes)) return encodedSkip();
      if (codings.length === 0 && sniff && looksBinary(bytes)) return { skip: 'binary-body' };

      return decodeForScreening(ct, bytes);
    }
    const text = await clone.text();
    if (text.length > cap) return { skip: 'body-cap' };
    if (sniff && looksBinary(new TextEncoder().encode(text.slice(0, 512)))) return { skip: 'binary-body' };
    return { text };
  } catch {
    return { skip: 'read-failed' };
  }
}

function concatBytes(chunks, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function headerObject(headers) {
  const out = {};
  headers?.forEach?.((v, k) => { setOwn(out, k.toLowerCase(), v); });
  // Set-Cookie is multi-valued; forEach collapses it. Recover the individual cookies so each can
  // be screened (and re-emitted) separately.
  const setCookies = headers?.getSetCookie?.();
  if (setCookies && setCookies.length) setOwn(out, 'set-cookie', setCookies);
  return out;
}

// True if any of the rule's conditions carries a body-transforming mutation on a SPAN match
// (regex/contains/stripos) — those decode the body before matching, so a span redactor derived from
// the literal/regex can't be located in the raw body. (array_key_value structural redaction decodes
// the JSON itself, so json_decode there is fine and doesn't count.)
function hasSpanMutations(rule) {
  let found = false;
  const walk = (conds) => {
    for (const c of Array.isArray(conds) ? conds : []) {
      if (found) return;
      if (!c || typeof c !== 'object') continue;
      if (Array.isArray(c.rules)) walk(c.rules);
      const isSpan = c.match && (c.match.type === 'regex' || c.match.type === 'contains' || c.match.type === 'stripos');
      if (isSpan && Array.isArray(c.mutations) && c.mutations.length) found = true;
    }
  };
  walk(rule.rule_v2);
  return found;
}

/**
 * Where a span redactor masks, from the parameter its condition read: `{ body, allHeaders, headers }`,
 * `headers` being a set of lower-cased names — or null when the parameter names nowhere to mask.
 *
 * - `response.header.<name>` masks that header; `response.headers` masks every header. Neither is the
 *   body, and a rule that read no body does not rewrite it.
 * - `response.body` masks the body and the same text in every header, so a secret found in the body is not
 *   left behind where it was echoed into a header.
 * - `response.status` and the request sources (`BROAD_SCOPE_SOURCES`) name no place in the response. A
 *   response rule reading them has always masked its match in the body and every header, and still does.
 * - A list masks the union of its members' scopes.
 * - Anything else is null: a shape the contract refuses (an empty or nested list, an unknown source or
 *   key, a value that is not a parameter), a valid parameter with no response location (`egress.*`), or no
 *   parameter at all. Such a condition masks nothing, and the rule that carries it is reported when the
 *   rules load.
 *
 * A group (`parameter: "rules"`) is not a scope of its own: the engine evaluates each of its conditions
 * with that condition's parameter, and each yields its own redactor with its own scope.
 */
function redactorScope(parameter) {
  if (parameter === undefined || parameter === null || parameterProblem(parameter) !== null) return null;
  const scope = { body: false, allHeaders: false, headers: new Set() };
  for (const name of Array.isArray(parameter) ? parameter : [parameter]) {
    // Checked here rather than left to the contract, which answers a different question: a member that is
    // not a parameter name has no place to mask, whatever the validator makes of it.
    if (typeof name !== 'string' || name === '') return null;
    if (name.startsWith('response.header.')) scope.headers.add(name.slice('response.header.'.length).toLowerCase());
    else if (name === 'response.headers') scope.allHeaders = true;
    else if (name === 'response.body' || name === 'response.status' || BROAD_SCOPE_SOURCES.has(name.split('.')[0])) {
      scope.body = true;
      scope.allHeaders = true;
    } else return null;
  }

  return scope;
}

// Request sources, whose conditions in a response rule mask their match in the body and every header.
const BROAD_SCOPE_SOURCES = new Set(['get', 'post', 'request', 'cookie', 'files', 'server', 'raw', 'all']);

/** Does a span redactor apply to this header? `name` is lower-cased, as every screened header name is. */
function masksHeader(redactor, name) {
  return redactor.scope.allHeaders || redactor.scope.headers.has(name);
}

// Derive redaction targets from a rule's own conditions: regex → mask every match;
// contains/stripos → mask the literal. (Other match types can't identify a span → the
// rule falls back to block.)
function extractRedactors(rule, onUnscoped) {
  const out = [];
  // A span redactor needs a place to mask. One whose parameter names none is left out and reported.
  const scoped = (c) => {
    const scope = redactorScope(c.parameter);
    if (scope === null) onUnscoped?.(c.parameter);

    return scope;
  };
  const walk = (conds) => {
    for (const c of Array.isArray(conds) ? conds : []) {
      if (!c || typeof c !== 'object') continue;
      if (Array.isArray(c.rules)) walk(c.rules);
      const m = c.match;
      if (!m) continue;
      if (m.type === 'regex' && typeof m.value === 'string') {
        // Route through the SAME ReDoS guard detection uses — a catastrophic redactor pattern must
        // not hang the response path (safeRegExp returns null for dangerous/invalid patterns → skip).
        const safe = safeRegExp(m.value);
        if (safe) {
          const flags = safe.flags.includes('g') ? safe.flags : safe.flags + 'g';
          const scope = scoped(c);
          try {
            if (scope) out.push({ re: new RegExp(safe.source, flags), scope });
          } catch {
            /* skip invalid */
          }
        }
      } else if ((m.type === 'contains' || m.type === 'stripos') && m.value != null) {
        const scope = scoped(c);
        if (scope) out.push({ literal: String(m.value), scope });
      } else if (m.type === 'jwt_claim_equals' && typeof m.claim === 'string') {
        // A span-producing target, not a predicate. A boolean-only matcher would leave `redact` with
        // no span to mask, so the rule would fall back to withholding the WHOLE response — turning a
        // one-token leak into an outage. The spans come from the same `jwtClaimSpans` the matcher
        // used, so what is reported and what is masked cannot diverge.
        const scope = scoped(c);
        if (scope) out.push({ jwtClaim: { claim: m.claim, value: String(m.value ?? '') }, scope });
      } else if (m.type === 'array_key_value' && m.match && Array.isArray(c.parameter) && !readsBody(c.parameter) && redactorScope(c.parameter) === null) {
        onUnscoped?.(c.parameter);
      } else if (m.type === 'array_key_value' && m.match && readsBody(c.parameter)) {
        // Structural redaction: mask the value at a JSON path (fanning out over arrays) rather than
        // a text span — e.g. key "orders.customers.email" masks that field in every array element.
        const keys = Array.isArray(m.key) ? m.key : [m.key];
        for (const key of keys) {
          out.push({ jsonPath: String(key).split('.'), condition: m.match });
        }
      }
    }
  };
  walk(rule.rule_v2);
  return out;
}

// HTML-entity escape, for the `encode` action (neutralize markup rather than mask it). NOTE: this is
// sound only for HTML text / attribute-VALUE contexts. It does NOT neutralize a `javascript:` / `data:`
// URI or an event-handler name (those carry no HTML metacharacters) — use `block` for a rule that
// targets a URL/scheme context. See the rule-authoring guidance in the triage-vpatch-npm skill.
function htmlEscape(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function isJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

// JSON token kinds. Punctuation is its own character code, so equal kinds mean equal punctuation.
const JSON_STRING = 1;
const JSON_NUMBER = 2;
const JSON_LITERAL = 3;
const JSON_NUMBER_TOKEN = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function isHexCode(c) {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}

// A string segment with no escape or control character, which needs no character-by-character check.
const PLAIN_STRING_SEGMENT = /^[^"\\\u0000-\u001f]*$/;

/**
 * Split text into JSON tokens in one pass, or `null` when any token is not lexically valid JSON: only
 * JSON's own whitespace between tokens, and every string's escapes and characters checked as a parser
 * checks them. Grammar is not checked here: two token sequences of the same kinds, one of them a valid
 * document, are both valid. Token `k` is `kinds[k]` over `text.slice(spans[2k], spans[2k + 1])`.
 */
function lexJson(text) {
  let kinds = new Int32Array(1024);
  let spans = new Int32Array(2048);
  let count = 0;
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
      i++;
      continue;
    }
    const start = i;
    let kind;
    if (c === 0x22) {
      i++;
      const close = text.indexOf('"', i);
      if (close === -1) return null;
      if (PLAIN_STRING_SEGMENT.test(text.slice(i, close))) {
        i = close;
      } else {
        for (;;) {
          if (i >= n) return null;
          const d = text.charCodeAt(i);
          if (d === 0x22) break;
          if (d < 0x20) return null;
          if (d !== 0x5c) {
            i++;
            continue;
          }
          const e = text.charCodeAt(i + 1);
          if (e === 0x75) {
            for (let k = 2; k < 6; k++) if (!isHexCode(text.charCodeAt(i + k))) return null;
            i += 6;
          } else if (e === 0x22 || e === 0x5c || e === 0x2f || e === 0x62 || e === 0x66 || e === 0x6e || e === 0x72 || e === 0x74) {
            i += 2;
          } else {
            return null;
          }
        }
      }
      i++;
      kind = JSON_STRING;
    } else if (c === 0x7b || c === 0x7d || c === 0x5b || c === 0x5d || c === 0x3a || c === 0x2c) {
      i++;
      kind = c;
    } else if (text.startsWith('true', i) || text.startsWith('null', i)) {
      i += 4;
      kind = JSON_LITERAL;
    } else if (text.startsWith('false', i)) {
      i += 5;
      kind = JSON_LITERAL;
    } else {
      JSON_NUMBER_TOKEN.lastIndex = i;
      if (!JSON_NUMBER_TOKEN.test(text)) return null;
      i = JSON_NUMBER_TOKEN.lastIndex;
      kind = JSON_NUMBER;
    }
    if (count === kinds.length) {
      const grownKinds = new Int32Array(count * 2);
      grownKinds.set(kinds);
      kinds = grownKinds;
      const grownSpans = new Int32Array(count * 4);
      grownSpans.set(spans);
      spans = grownSpans;
    }
    kinds[count] = kind;
    spans[2 * count] = start;
    spans[2 * count + 1] = i;
    count++;
  }
  return { kinds, spans, count };
}

/**
 * Does `after` keep the structure of the valid JSON document `before`? String values are the only
 * interchangeable tokens: punctuation, key names and every other value stay exact, including number
 * spellings and repeated keys. The token kinds match one for one and every token lexes, so `after`
 * is also a valid document.
 */
function sameJsonStructure(beforeText, before, afterText, after) {
  if (!before || !after || before.count !== after.count) return false;
  const { kinds, spans, count } = before;
  for (let k = 0; k < count; k++) {
    const kind = kinds[k];
    if (after.kinds[k] !== kind) return false;
    if (kind > JSON_LITERAL) continue; // punctuation: the kind is the character
    if (kind === JSON_STRING && kinds[k + 1] !== 0x3a) continue; // a string value may change
    const was = beforeText.slice(spans[2 * k], spans[2 * k + 1]);
    const now = afterText.slice(after.spans[2 * k], after.spans[2 * k + 1]);
    if (was === now) continue;
    // A key may be spelled with different escapes and still name the same member.
    if (kind !== JSON_STRING || JSON.parse(was) !== JSON.parse(now)) return false;
  }
  return true;
}

// `transform` (optional): map a matched span to its replacement (the `encode` action passes
// htmlEscape). Without it, matches are replaced by the `mask` string (the `redact` action).
function applyRedactors(body, redactors, mask, transform) {
  let out = body;
  for (const r of redactors) {
    if (r.re) out = out.replace(r.re, transform ? (m) => transform(m) : mask);
    else if (r.jwtClaim) {
      // Spans are computed against the body as it stands, then every copy of every matching token is
      // replaced literally — so a response carrying two matching tokens loses both, and a token that
      // appears twice loses both copies, even where a copy runs on into longer text.
      const tokens = jwtClaimSpans(out, r.jwtClaim.claim, r.jwtClaim.value);
      if (tokens.length) out = replaceEveryCopy(out, tokens, (token) => (transform ? transform(token) : mask));
    } else if (r.literal) {
      // Detection (matchValue for contains/stripos) is case-insensitive, so mask case-insensitively
      // too — otherwise a `contains: "SECRET"` redactor detects `secret` but masks nothing, serving
      // the leak while reporting a redaction. Escape the literal so it matches literally, not as regex.
      const re = new RegExp(r.literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      out = out.replace(re, (m) => (transform ? transform(m) : mask));
    }
  }
  return out;
}

/**
 * Replace every occurrence of any of the ASCII `needles` in `text`, in time linear in the text plus the
 * needles. The needles come from the text being screened, so a pass per needle would be quadratic in a
 * body an attacker can fill with distinct needles. One Aho-Corasick scan finds the longest needle ending
 * at each position; occurrences that overlap are replaced together as one span.
 */
function replaceEveryCopy(text, needles, replace) {
  const edges = new Map(); // node * 128 + char code -> child node
  const depth = [0];
  const terminal = [false];
  for (const needle of needles) {
    let node = 0;
    for (let i = 0; i < needle.length; i++) {
      const key = node * 128 + needle.charCodeAt(i);
      let child = edges.get(key);
      if (child === undefined) {
        child = depth.length;
        depth.push(i + 1);
        terminal.push(false);
        edges.set(key, child);
      }
      node = child;
    }
    terminal[node] = true;
  }

  // Breadth-first, so a node's failure link and longest match are known before its children's.
  const fail = new Array(depth.length).fill(0);
  const longest = new Array(depth.length).fill(0);
  const children = new Array(depth.length);
  for (const [key, child] of edges) {
    const parent = key >> 7;
    (children[parent] ??= []).push([key & 127, child]);
  }
  const step = (node, code) => {
    if (code > 127) return 0;
    for (;;) {
      const next = edges.get(node * 128 + code);
      if (next !== undefined) return next;
      if (node === 0) return 0;
      node = fail[node];
    }
  };
  const queue = [0];
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head];
    for (const [code, child] of children[node] ?? []) {
      fail[child] = node === 0 ? 0 : step(fail[node], code);
      longest[child] = terminal[child] ? depth[child] : longest[fail[child]];
      queue.push(child);
    }
  }

  // Spans as [start, end), merged where they overlap. Ends only grow, so a stack merges them.
  const spans = [];
  let node = 0;
  for (let i = 0; i < text.length; i++) {
    node = step(node, text.charCodeAt(i));
    if (!longest[node]) continue;
    let start = i + 1 - longest[node];
    while (spans.length && spans[spans.length - 1][1] > start) start = Math.min(start, spans.pop()[0]);
    spans.push([start, i + 1]);
  }

  let out = '';
  let cursor = 0;
  for (const [start, end] of spans) {
    out += text.slice(cursor, start) + replace(text.slice(start, end));
    cursor = end;
  }
  return out + text.slice(cursor);
}

// A response-body redaction target (array_key_value masks the JSON body). A bare condition with no
// parameter also defaults to the body.
/** Does a condition read the body, alone or as a member of a parameter list the contract accepts? */
function readsBody(parameter) {
  if (!Array.isArray(parameter)) return isBodyParam(parameter);

  const names = parameter.every((member) => typeof member === 'string' && member !== '');

  return names && parameterProblem(parameter) === null && parameter.some((member) => isBodyParam(member));
}

function isBodyParam(parameter) {
  return parameter == null || parameter === 'response.body' || parameter === 'raw' || parameter === 'response.raw';
}

// Build a predicate from the array_key_value nested match, so a path can be masked conditionally
// (only leaves that match) or — with `isset` — unconditionally. Fail-closed (don't mask) on error.
function conditionPredicate(condition) {
  if (!condition || !condition.type) return () => true;
  return (value) => {
    try {
      return matchValue(condition.type, value, condition.value, condition);
    } catch {
      return false;
    }
  };
}

const DEFAULT_SCREEN_CAP = 512 * 1024;

// Effective response-screening size cap for a rule set. Bodies larger than this are passed through
// UNSCREENED (so a redact rule can't mask them — the leak/PII would slip out). A rule can raise the
// ceiling for the whole response phase: `bypass_limit: true` removes the cap entirely (accepts the
// memory cost on a hostile large body), or `max_bytes: <n>` raises it to n. The cap is shared (the
// body is buffered once), so the effective cap is the MAX across all active response rules.
function responseScreenCap(rules) {
  let cap = DEFAULT_SCREEN_CAP;
  for (const r of rules ?? []) {
    if (r && r.bypass_limit === true) return Infinity;
    const n = Number(r && r.max_bytes);
    if (Number.isFinite(n) && n > cap) cap = n;
  }
  return cap;
}

// Apply jsonPath redactors structurally: parse the JSON body, mask each targeted leaf (fanning out
// over arrays at every path segment), re-serialize. Fail-open — a non-JSON / oversized / unparseable
// body is returned unchanged, and any per-leaf error is swallowed.
function applyPathRedactors(text, pathRedactors, mask, cap, transform) {
  if (!pathRedactors.length || typeof text !== 'string' || text.length > cap) return text;
  const head = text.trimStart()[0];
  if (head !== '{' && head !== '[') return text; // not a JSON object/array
  // Preserve every number token across the parse→stringify round-trip: JSON.parse would round a
  // 20-digit id or a long decimal, turn `1e400` into null and respell `1E2` or `-0`. Each number is
  // quoted to a placeholder string before parsing and unquoted after stringifying, so every leaf the
  // masking leaves alone keeps its exact spelling.
  let preserved;
  let obj;
  try {
    // Only valid JSON reaches tokenization; malformed intermediate text is not a token source.
    JSON.parse(text);
    preserved = preserveNumbers(text, mask);
    obj = JSON.parse(preserved.text);
  } catch {
    return text;
  }
  let changed = false;
  for (const r of pathRedactors) {
    const pred = conditionPredicate(r.condition);
    walkLeaves(obj, r.jsonPath, (loc) => {
      try {
        const number = preserved.numbers.get(loc.value);
        // Detection uses JSON.parse's numeric value. Match that same value, while retaining the
        // original token for any untouched leaf and for string transformations.
        if (pred(number === undefined ? loc.value : Number(number))) {
          // `encode`: escape the leaf's own value in place; `redact`: replace it with the mask.
          setOwn(loc.parent, loc.key, transform ? transform(number ?? String(loc.value)) : mask);
          changed = true;
        }
      } catch {
        /* skip this leaf */
      }
    });
  }
  return changed ? restoreNumbers(JSON.stringify(obj), preserved.numbers) : text;
}

// Replace every whole number token, never a digit sequence inside a string, with a placeholder.
// The placeholders are unique to this document and cannot alias a literal string or the mask.
function preserveNumbers(text, mask) {
  const occupied = new Set([mask]);
  const found = [];
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    if (token[0] === '"') occupied.add(JSON.parse(token));
    else found.push({ start: match.index, token });
  }
  const numbers = new Map();
  const chunks = [];
  let offset = 0;
  let index = 0;
  for (const { start, token } of found) {
    let marker;
    do { marker = '__PSNUMBER_' + index++ + '__'; } while (occupied.has(marker));
    numbers.set(marker, token);
    chunks.push(text.slice(offset, start), JSON.stringify(marker));
    offset = start + token.length;
  }
  chunks.push(text.slice(offset));
  return { text: chunks.join(''), numbers };
}

function restoreNumbers(text, numbers) {
  return text.replace(/"(__PSNUMBER_\d+__)"/g, (token, marker) => numbers.get(marker) ?? token);
}

// Response-hardening actions. Mutate the (lowercase-keyed) headers object in place; a `null` value
// signals removal to rebuildResponse / the node path. `set-header` sets/overwrites (or `ensure`s only
// when absent); `remove-header` strips; `harden-cookie` adds missing HttpOnly/Secure/SameSite flags.
function isHeaderMutation(action) {
  return action === 'set-header' || action === 'remove-header' || action === 'harden-cookie';
}

function applyHeaderMutation(headers, rule) {
  if (rule.action === 'remove-header') {
    for (const name of rule.remove_headers ?? []) setOwn(headers, String(name).toLowerCase(), null);
    return;
  }
  if (rule.action === 'set-header') {
    const ensure = rule.ensure === true; // set only when the header is absent (don't clobber)
    for (const [name, value] of Object.entries(rule.set_headers ?? {})) {
      const key = String(name).toLowerCase();
      const present = headers[key] != null && headers[key] !== '';
      if (ensure && present) continue;
      setOwn(headers, key, String(value));
    }
    return;
  }
  if (rule.action === 'harden-cookie') {
    const cookie = headers['set-cookie'];
    const flags = rule.cookie_flags ?? {};
    if (Array.isArray(cookie)) {
      headers['set-cookie'] = cookie.map((c) => (typeof c === 'string' ? hardenCookie(c, flags) : c));
    } else if (typeof cookie === 'string') {
      headers['set-cookie'] = hardenCookie(cookie, flags);
    }
  }
}

// `SameSite` takes exactly three values, and the flag is interpolated into the header — so anything
// else is either ignored by the browser or appends further cookie attributes (`Lax; Domain=…`). The
// contract refuses such a rule, and this drops it if one arrives anyway.
const SAME_SITE = ['Strict', 'Lax', 'None'];

function hardenCookie(cookie, { httpOnly = true, secure = true, sameSite = 'Lax' } = {}) {
  let out = String(cookie);
  if (httpOnly && !/;\s*httponly/i.test(out)) out += '; HttpOnly';
  if (secure && !/;\s*secure/i.test(out)) out += '; Secure';
  const canonical = SAME_SITE.find((v) => typeof sameSite === 'string' && v.toLowerCase() === sameSite.toLowerCase());
  if (canonical && !/;\s*samesite\s*=/i.test(out)) out += `; SameSite=${canonical}`;
  return out;
}

function rebuildResponse(response, redactedHeaders, rewrittenBody) {
  const headers = new Headers(response.headers);
  if (redactedHeaders) {
    for (const [name, value] of Object.entries(redactedHeaders)) {
      if (value === null || value === undefined) {
        try { headers.delete(name); } catch { /* skip */ } // header-mutation removal
      } else if (typeof value === 'string') {
        // Both `get` and `set` are inside the guard, because `Headers` rejects an invalid field name on
        // either. An unusable name supplied by a rule is skipped, which is what keeps response
        // screening fail-open.
        try {
          if (headers.get(name) !== value) headers.set(name, value);
        } catch { /* invalid header name — skip */ }
      } else if (Array.isArray(value)) {
        // Re-emit each (possibly redacted) Set-Cookie separately (Headers collapses them otherwise).
        try {
          headers.delete(name);
          for (const item of value) headers.append(name, String(item));
        } catch { /* skip */ }
      }
    }
  }
  if (rewrittenBody !== undefined) {
    // A rewritten body is plain UTF-8. Its framing takes precedence over the original header map.
    headers.delete('content-length');
    headers.delete('content-encoding');
  }
  // Null-body statuses (204/205/304/101) must not carry a body, or the Response constructor throws.
  const nullBody = response.status === 101 || response.status === 204 || response.status === 205 || response.status === 304;
  const body = nullBody ? null : (rewrittenBody ?? response.body);
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

function leakResponse() {
  return new Response(JSON.stringify({ error: 'Response withheld by Patchstack (sensitive data detected)' }), {
    status: 500,
    headers: { 'content-type': 'application/json' }
  });
}

// (rule source / tiered store moved to ./rules/source.js + ./rules/store.js)

// --- responses ----------------------------------------------------------

// Client-facing block text — deliberately generic: no WAF narrative, no rule title. The reason
// detail stays in the server-side log via onDetect.
const BLOCK_MESSAGE = 'This request has been blocked by Patchstack.';

const PROBES_ANNOUNCED = Symbol.for('@patchstack/connect.probesAnnounced');

/**
 * Whether this process is a framework's production build, which renders pages before the build's
 * `probes instrument` step has run: a Next.js build, or `astro build` (its prerendering runs the
 * middleware).
 */
function inFrameworkBuild() {
  const proc = globalThis.process;
  if (proc?.env?.NEXT_PHASE === 'phase-production-build') return true;
  const argv = Array.isArray(proc?.argv) ? proc.argv : [];
  return /[\\/]astro(?:\.m?js)?$/.test(String(argv[1] ?? '')) && argv.slice(2).includes('build');
}

/**
 * One line in the app's log, once per process, the first time probe rules are active on instrumented code
 * that has loaded, or where instrumented code has loaded with probe rules switched off: either is
 * otherwise visible nowhere in the app. Nothing where no instrumented code has loaded, and nothing during a
 * Next.js or Astro build.
 */
function announceProbes() {
  const g = globalThis;
  if (g[PROBES_ANNOUNCED]) return;
  if (inFrameworkBuild()) return;
  let status;
  try {
    status = probeRuntime({ load: false })?.status() ?? null;
  } catch {
    return;
  }
  const modules = status?.modules ?? 0;
  if (modules > 0 && status?.disabled === true) {
    try {
      Object.defineProperty(g, PROBES_ANNOUNCED, { value: true, configurable: true });
    } catch {
      // Said again by the next guard: still rare.
    }
    console.info(`[patchstack] probe rules switched off (PATCHSTACK_PROBES); ${modules} instrumented module${modules === 1 ? '' : 's'} run unchecked`);
    return;
  }
  if (modules === 0 || !(status?.rules?.length > 0)) return;
  try {
    Object.defineProperty(g, PROBES_ANNOUNCED, { value: true, configurable: true });
  } catch {
    // A global scope that takes no new property says it each time a guard is created: still rare.
  }
  console.info(`[patchstack] probe rules active (${modules} instrumented module${modules === 1 ? '' : 's'})`);
}

const SELF_TEST_NOTES = {
  working: 'dormant probes in dependency code can fire',
  partial: 'dormant probes can fire, but packages loaded before the guard, or targeted by probe rules, have none (see the `probes:` line)',
  not_instrumented: "no dormant probes in this app's dependency code: run the install or build step `protect` added, or `npx @patchstack/connect probes instrument`",
  hooks_missing: 'dependency code carries probes, but they cannot reach the probe runtime in this process',
};

/**
 * The probe self-test, once per Node process, with one line in the app's log, then the check for
 * dependency code installed since `probes instrument` ran, with a line where it found any. Not during a
 * Next.js or Astro build, and not off Node.
 */
function runProbeSelfTest() {
  // Through `globalThis`: Next.js reports a bare `process.versions` in code its Edge bundle includes.
  const proc = globalThis.process;
  if (typeof proc?.versions?.node !== 'string') return;
  if (inFrameworkBuild() || recordedSelfTest() !== null) return;
  let result = probeSelfTest();
  // The guard's load-time hooks count the packages that loaded before them, with no probes.
  const countPreloaded = globalThis[Symbol.for('@patchstack/connect.countProbesPreloaded')];
  if (result === 'working' && typeof countPreloaded === 'function' && countPreloaded() > 0) result = 'partial';
  // And those the probe rules target that loaded without probes.
  if (result === 'working' && globalThis[Symbol.for('@patchstack/connect.unprobedRulePackages')] > 0) result = 'partial';
  // And the code that serves requests, where it runs from a bundle the canary is not in.
  const bundle = result === 'working' ? uninstrumentedEntryBundle() : null;
  if (bundle !== null) result = 'partial';
  if (!recordSelfTest(result)) return;
  console.info(`[patchstack] probe self-test: ${result} (${bundle === null ? SELF_TEST_NOTES[result] : `the start entry ${bundle.file} ${bundle.unseen ? 'and the files it loads carry no probes and import none of the app\'s dependencies, which a bundler may have put in them' : 'bundles dependency code with no probes'}: build it with the Connect build plugin, or run \`probes instrument\` before the bundler`})`);
  // The guard's load-time hooks instrument dependencies as they load: nothing on disk is stale for them.
  if (globalThis[Symbol.for('@patchstack/connect.probeHooksInstalled')] === true) return;
  startStalenessCheck(typeof proc.cwd === 'function' ? proc.cwd() : undefined).then((found) => {
    const count = found === null ? 0 : found.stale + found.missing;
    if (count === 0) return;
    console.warn(
      `[patchstack] probes stale: ${count} package${count === 1 ? '' : 's'} changed or added since \`probes instrument\` ran (${found.names.join(', ')}${count > found.names.length ? ', …' : ''}); ` +
        'probe rules do not reach them until the install or build step runs again, or `npx @patchstack/connect probes instrument`',
    );
  }, () => {});
}

/** The answer to a request a probe rule blocked, with no detail. */
function probeBlockedResponse() {
  return new Response(JSON.stringify({ error: BLOCK_MESSAGE, message: BLOCK_MESSAGE }), {
    status: 403,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

/** A probe block that came back out of a Node or Express handler: the usual 403, unless already answered. */
/**
 * Whether the Express app handling `req` awaits its route handlers: Express 5's router passes a rejected
 * handler promise to `next(err)`; Express 4's ignores it. Express 4 keeps an `app.router` getter that
 * throws, Express 5 returns the router there.
 */
function routerAwaitsHandlers(req) {
  try {
    const router = req?.app?.router;
    return Boolean(router) && typeof router.handle === 'function';
  } catch {
    return false;
  }
}

function answerProbeBlock(res) {
  try {
    if (res.headersSent || res.writableEnded) return;
    res.statusCode = 403;
    res.setHeader?.('content-type', 'application/json');
    res.end(JSON.stringify({ error: BLOCK_MESSAGE, message: BLOCK_MESSAGE }));
  } catch {
    // A response that cannot be written to is left as it is.
  }
}

function blockBody(result) {
  // Human text is masked (no WAF narrative, no rule title). The opaque rule id stays for machine
  // consumers (server-fn receipts, support reference); full rule detail lives in the server log.
  return { error: BLOCK_MESSAGE, message: BLOCK_MESSAGE, rule: result?.rule?.id };
}

// A top-level document navigation (vs an XHR/fetch)? Browsers set Sec-Fetch-Dest on navigations;
// fall back to the Accept header. Governs whether a block returns the HTML page or JSON.
function isDocumentNavigation(getHeader) {
  const dest = getHeader('sec-fetch-dest');
  if (dest) return dest === 'document';
  return (getHeader('accept') || '').includes('text/html');
}

// Request-phase block. Serves the branded HTML "Access Denied" page to a browser navigation, and
// masked JSON to XHR/fetch/programmatic clients.
function blockResponse(result, request) {
  if (request && isDocumentNavigation((n) => request.headers.get(n))) {
    return new Response(renderBlockPage({ url: request.url, code: result?.rule?.id }), {
      status: 403,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }
  return new Response(JSON.stringify(blockBody(result)), {
    status: 403,
    headers: { 'content-type': 'application/json' },
  });
}

// A rule's message is written without knowing the mode it will run under, and the engine's default says
// "Blocked by". A match that did not block must not say it did.
function messageForMode(message, mode) {
  return mode === 'block' ? message : message.replace(/^Blocked by /, 'Matched by ');
}

// Rules the site adds itself carry no category; they are named as what they are rather than as unknown.
function defaultOnDetect({ phase, mode, category, rule, message }) {
  const tag = mode === 'block' ? 'BLOCK' : 'DETECT (dry-run)';
  console.warn(`[patchstack] ${tag} phase=${phase ?? 'request'} category=${category || 'custom'} rule=${rule?.id ?? '?'} ${message ?? ''}`.trim());
}

/**
 * Request metadata for a detection or a block record, using the address already resolved for it.
 *
 * `shaped` is the object the engine evaluated, which carries the one resolution for this request. The
 * original request is only consulted for the path, the method and the user agent — never for an address,
 * because a second derivation could disagree with the first and attribute one request to two clients.
 *
 * @param {{ ip?: string, _clientIp?: { ip: string | null, source: string } } | undefined} shaped
 * @param {Request | undefined} request
 */
/**
 * The identity of the event a detection belongs to.
 *
 * A detection says a rule matched. It does not say WHAT it matched, so two detections cannot be told
 * apart as one call two rules saw from two separate calls — and two rules matching one call is the
 * ordinary case, not an edge one: a rule that enforces and a rule that only observes are meant to match
 * the same thing, and the response phase and the egress phase both evaluate every rule rather than
 * stopping at the first match. Without an identity, anything adding those counts up reports one call
 * more than once.
 *
 * Drawn from randomness, and nothing about the request goes into it — not the address, not the path, not
 * a header — because it is only ever compared with other identities, and anything derived from the
 * request would carry something about whoever made it into a place nothing needs it.
 *
 * That is a property of where the value comes from, not of how it looks. Its shape says only that this
 * guard minted it; a hash of an address would look the same, so nothing downstream can establish from
 * the value alone that it means nothing. This is the only place that can.
 *
 * Held against the request object rather than written onto it: two phases of one request are one event,
 * and a weak key means an identity lives exactly as long as the request it names and is never a leak.
 *
 * @type {WeakMap<object, string>}
 */
const eventIdentities = new WeakMap();

/**
 * 32 hexadecimal characters naming one call.
 *
 * Web crypto where the runtime has it. Where it does not — this package runs on edge runtimes too, and
 * what they expose varies — the clock and `Math.random` stand in, as this package already does for its
 * reporter's own
 * instance id and is enough here for the same reason: this identity is never a secret and never a
 * boundary. Nothing is authorised by holding it and nothing is denied by guessing it. What it has to do
 * is not collide between two calls, and a millisecond plus eighty-odd bits does that.
 *
 * A runtime with neither would be one with no clock, so there is no null case to handle. Wrapped anyway,
 * because a throw here would be a request that never gets screened over a field used for counting.
 */
function mintEvent() {
  try {
    const bytes = globalThis.crypto?.getRandomValues?.(new Uint8Array(16));
    if (bytes) return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    // Falls through to the clock below.
  }

  try {
    let hex = Date.now().toString(16);
    while (hex.length < 32) hex += Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');

    return hex.slice(0, 32);
  } catch {
    // Fail-open, like everything else here: no identity is a detection that cannot be grouped, which is
    // a worse count than one nobody can group. It is not a reason to fail a request.
    return null;
  }
}

/**
 * The identity for a request, minted the first time anything asks.
 *
 * Lazily, so a request that matches nothing costs nothing. Every phase of one request asks with the same
 * request object and so gets the same answer, whichever of them fires first.
 */
function eventFor(request) {
  if (request === null || typeof request !== 'object') return mintEvent();

  const existing = eventIdentities.get(request);
  if (existing !== undefined) return existing;

  const minted = mintEvent();
  if (minted !== null) eventIdentities.set(request, minted);

  return minted;
}

/**
 * Request metadata from a response-phase context.
 *
 * The context is the originating request, already carrying its own resolution — so a response detection
 * names the same client as the request detection for that request.
 */
function requestMetaFromContext(reqCtx) {
  if (!reqCtx) return {};
  const client = reqCtx._clientIp ?? { ip: null, source: 'unavailable' };

  return {
    method: reqCtx.method ?? null,
    // The originating request's identity, so a response detection and the request detection for the same
    // request are one event rather than two. Asked for here, which is inside a detection being raised.
    event: eventFor(reqCtx._eventOf),
    // Path AND query. The reporter is what drops the query's VALUES, keeping its parameter names, so
    // trimming it here would leave a Fetch or response detection unable to say what was requested.
    path: typeof reqCtx.originalUrl === 'string' ? reqCtx.originalUrl : null,
    ip: client.ip,
    clientIpSource: client.source,
    userAgent: reqCtx.headers?.['user-agent'] ?? null,
  };
}

function requestMeta(shaped, request) {
  const client = shaped?._clientIp ?? { ip: null, source: 'unavailable' };
  let path = null;
  let method = null;
  let userAgent = null;

  if (request) {
    try {
      const u = new URL(request.url);
      path = u.pathname + u.search;
    } catch {
      path = typeof request.url === 'string' ? request.url : null;
    }
    method = request.method ?? null;
    userAgent = request.headers?.get?.('user-agent') ?? null;
  }

  return { method, path, ip: client.ip, clientIpSource: client.source, userAgent, event: eventFor(request) };
}

/**
 * Request metadata on the Node and Express paths, using the address already resolved for the request.
 *
 * @param {import('http').IncomingMessage & { originalUrl?: string }} req
 * @param {{ ip: string | null, source: string } | undefined} client
 */
function nodeRequestMeta(req, client) {
  if (!req) return {};
  const headers = req.headers ?? {};
  const ua = headers['user-agent'] ?? headers['User-Agent'];
  const resolved = client ?? { ip: null, source: 'unavailable' };

  return {
    method: req.method ?? null,
    path: req.originalUrl || req.url || null,
    // Never `req.ip`: under Express's `trust proxy` that is header-derived by a policy this guard has not
    // verified, and a second derivation could disagree with the one the engine evaluated.
    ip: resolved.ip,
    clientIpSource: resolved.source,
    userAgent: typeof ua === 'string' ? ua : Array.isArray(ua) ? ua[0] : null,
    event: eventFor(req),
  };
}
