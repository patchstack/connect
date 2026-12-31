// Public types for `@patchstack/connect/protect` (the vendored runtime is plain JS, so the
// declarations are hand-authored and shipped alongside dist/protect.js).

export interface RuleBundle {
  firewall: unknown[];
  whitelists: unknown[];
  whitelist_keys: Record<string, unknown>;
  /** From the Patchstack for JavaScript rules API when present (`block` = enforce, `dry-run` = detect only). */
  enforcement?: "block" | "dry-run";
  /** Probe rules for instrumented dependencies (rule contract 2.15 and later). */
  probes?: ProbeRule[];
}

export type Phase = "request" | "response" | "egress";

export interface SynchronizationStatus {
  siteUuid: string | null;
  buildId: string | null;
  matched: boolean;
  mapRules: "ready" | "pending" | "unknown";
  etag: string | null;
  lastCheckedAt: number | null;
  /** When the rules service last delivered or confirmed the rules in force (epoch ms): the time of the last
   *  clean fetch, the cached entry's stamp, or the `_patchstack.fetched_at` stamp setup writes into the
   *  guard's rules file. Null when unknown. A guard with a live source warns once, through `onError` or the
   *  console, when this is more than 24 hours old. */
  rulesFetchedAt: number | null;
  source: {ok: boolean; origin: "api" | "cache" | "bundled" | "empty"; reason?: string};
  mode: "block" | "dry-run";
  devSync: boolean;
  rules: {request: number; response: number; egress: number; delivered: number; local: number; scoped: number; scopedBlocking: number};
}

export interface Protection {
  /** Snapshot of the loaded guard and its last rule resolution, not proof of whole-app coverage. */
  readonly synchronization: SynchronizationStatus;
  mode: "block" | "dry-run";
  /** Active rules split by phase. */
  rules: { request: unknown[]; response: unknown[]; egress: unknown[] };
  /** (request, ...hostArgs) => Response (403 when blocked) | null (allow / dry-run). Request phase only.
   *  Any further arguments are the host's handler arguments, passed on to `peerAddress`. */
  fetchGuard(): (request: Request, ...hostArgs: unknown[]) => Promise<Response | null>;
  /**
   * EXPERIMENTAL. Run the rest of a request — a framework's `next()` or `resolve(event)`, after
   * `fetchGuard()` — as a probe request, so a blocking probe rule may block inside it on any runtime. For a
   * fetch `Request`, a block becomes a 403 response, even where the framework catches the error itself.
   * With a Node `response` (a Fastify hook's `reply.raw`), a block answers that response with 403 at once
   * and `fn`'s own result is returned. Without probes, `fn` runs as it is.
   */
  probeRequest<T>(request: Request, fn: () => T | Promise<T>): Promise<T | Response>;
  probeRequest<T>(request: { method?: string; url?: string }, fn: () => T, response: object): T | undefined;
  /** Screens the request, then the response (secret-leak redaction / withhold). */
  fetch<This, Args extends unknown[]>(handler: (this: This, request: Request, ...rest: Args) => Response | Promise<Response>): (this: This, request: Request, ...rest: Args) => Promise<Response>;
  /**
   * Screen a fetch Response through the response-phase rules (redact/withhold/encode).
   *
   * Pass the originating `request` wherever it is available. A response rule can be scoped to a route or a
   * method (`when`), and that scope can only be applied if the engine is given the request the response
   * belongs to — without it, a scoped response rule is delivered, counted as protection, and never matches.
   *
   * The client address is the one resolved when this guard screened that request, if it did; otherwise it
   * is resolved here, and any further arguments are passed to `peerAddress` as the host's handler arguments.
   *
   * A rule that reads only response headers (`response.header.*`, `response.headers`) redacts or blocks on
   * the headers alone, so it is enforced even when the body cannot be screened. A redaction masks only the
   * header value it matched; protecting the body takes a rule on `response.body`, which masks the body and
   * the same text wherever it appears in a header. A withheld response carries only its own `content-type`
   * and `content-length`.
   */
  screenResponse(response: Response, request?: Request, ...hostArgs: unknown[]): Promise<Response>;
  /** Attach screening before a native Node ServerResponse sends its headers.
   * Set headersOnly when the host must pass the response body through without buffering. */
  screenNodeResponse(response: unknown, request?: Request, options?: {
    headersOnly?: boolean;
    /** Screen headers and pass the stream through when the response starts with write(). */
    streamOnWrite?: boolean;
  }): void;
  express(options?: { screenResponses?: boolean }): (req: unknown, res: unknown, next: () => void) => void;
  /**
   * Node / Connect middleware that reads the request body itself and exposes it as `req.body`.
   *
   * A body longer than `maxBodyBytes` (default 1 MiB) has its first `maxBodyBytes` screened, is counted as
   * a `body-cap` skip in `coverage()` / `onSkip`, and is not exposed as `req.body`. A body sent under
   * `Content-Encoding` is decoded before rules match, `maxBodyBytes` counting decoded bytes; one that does
   * not decode in full is screened as far as it decoded, counted as a `body-cap`, `decode-ratio`,
   * `encoded-body` or `decode-failed` skip, and is not exposed as `req.body`. The body is screened in the
   * charset its Content-Type declares, and as UTF-8; one in a charset the guard does not read is counted as
   * a `body-charset` skip and, in block mode, answered with 415. A multipart body with a part header block the
   * multipart parsers could read differently is counted as a `multipart-headers` skip and, in block mode,
   * answered with 400.
   */
  node(options?: {
    maxBodyBytes?: number;
    /** Leave the request stream to downstream middleware. A rule is then put to the request by the
     *  conditions on its query, path, headers and cookies, its body conditions left out; an exemption
     *  that needs the body makes the rule it exempts ineligible at this hook. Defaults to true. A later `node()` or `express()`
     *  of the same protection on the same request evaluates every rule again on the request as it is
     *  then; it does not repeat a dry-run detection this pass reported for an unchanged request. */
    inspectBody?: boolean;
    screenResponses?: boolean;
  }): (req: unknown, res: unknown, next: () => void) => void;
  /**
   * Screen the `upgrade` requests (WebSocket handshakes) of a Node HTTP server before any of its
   * `upgrade` listeners runs, including listeners added later. Rules see the request target, query,
   * headers (`server.HTTP_ORIGIN`, `server.HTTP_HOST`, `server.HTTP_UPGRADE`,
   * `server.HTTP_SEC_WEBSOCKET_PROTOCOL`, ...), cookies and peer address; a rule that needs a body is
   * ineligible and counted as `request:body-inspection-disabled`. A refused request gets a 403 on the
   * socket, which is then closed, and no listener sees it. An error while screening lets the request
   * through and is reported to `onError`. Returns a function that removes the screen.
   */
  screenUpgrades(server: { emit(event: string | symbol, ...args: any[]): boolean }): () => void;
  /** Present when `egress: true` — removes this protection's outbound screen. Outbound calls are
   *  screened by every protection that has one registered, and any one of them can refuse a call:
   *  a host in one protection's `allowHosts` is still refused when another protection refuses it.
   *  When the last one leaves, the original `fetch` and `node:http`/`node:https` functions are
   *  restored. `stop()` calls this too; `stopRefresh()` does not. */
  uninstallEgress?: () => void;
  /** Present with a live source — re-fetch + hot-swap the rules once (used by the loop + push).
   *  Resolves with the outcome of the attempt: `ok: false` means the rules in force came from the
   *  cache or the bundled fallback, not from the source. It does not reject on a source failure. */
  /** Refresh the rules now. `ok` is whether the resolution was clean; `origin` is which source supplied
   *  the rules now in force — `api` and `cache` are Patchstack-delivered, `bundled` is the caller's own
   *  `rules` option, `empty` is none. A fallback is `ok: false` with the origin it fell back to. */
  refresh?: () => Promise<{
    ok: boolean;
    origin?: "api" | "cache" | "bundled" | "empty";
    reason?: string;
  }>;
  /** Present with a live source — a fetch handler that runs `refresh()` when the request carries
   *  the configured refresh secret (a push/zero-day trigger). No secret set → the handler 404s. */
  refreshHandler?: () => (request: Request) => Promise<Response>;
  /** Stops everything with a timer or a buffer behind it: the refresh loop, the block log, the
   *  detection reporter (flushing what it holds), and this protection's outbound screen. Always
   *  present, and safe to call twice. */
  /**
   * Stop everything holding a timer or a buffer.
   *
   * Resolves once the reporters this reaches — the detection reporter and the block log — have finished
   * or been given up on, so a shutdown handler can await it instead of racing process exit. Each has its
   * own budget, and when one elapses that reporter is ENDED: its requests are aborted, it starts nothing
   * further, and it discards what it was holding. Ignoring the promise behaves as it always has.
   *
   * Two limits are worth knowing, because neither can be promised away:
   *
   * - A request is aborted, not guaranteed to stop. A transport that ignores its abort signal is
   *   DETACHED — this stops waiting on it and stops acting on its result — so "resolved" means the
   *   reporter is finished with it, not that the underlying request has ended.
   * - A runtime that terminates the process regardless still wins, whatever this resolves.
   *
   * Both reporters account for what they held. Every detection event ends up delivered, refused or
   * dropped, and `detectionHealth()` reports each; every block-log record ends up delivered, failed or
   * dropped, and `blockLogHealth()` reports those.
   */
  stop: () => Promise<void>;
  /**
   * How often the guard passed something through without inspecting it, in the cases it can observe,
   * keyed `<phase>:<reason>` (for example `request:body-cap`, `response:live-stream`). Zero skips means
   * nothing the guard could see was bypassed, not that nothing was.
   */
  coverage(): { skipped: Record<string, number> };
  /** Dormant-probe counts, active probe rules and hit statistics, or null without the `probes` option. */
  probeStatus(): ProbeStatus | null;
  /** Stops the rule refresh only — the poll loop and its recovery retries. The reporters and this
   *  protection's outbound screening keep running; use `stop()` to end those too. */
  stopRefresh: () => Promise<void>;
  /**
   * Where the rules in force came from, and whether the most recent resolution was clean — the same
   * shape `refresh()` resolves with, kept current by boot, every refresh, and recovery.
   *
   * With a live source, `ok: false` means the guard is not running the rules the source would give it
   * now: `origin` says what it is running instead. When no `refreshMs` loop is configured and the first
   * resolution was not clean, the guard retries on a lengthening schedule until one is.
   */
  readonly ruleSource: {
    ok: boolean;
    origin: "api" | "cache" | "bundled" | "empty";
    reason?: string;
  };
  /** Whether this guard reports security events, and if not, why not.
   *
   *  Reporting is on for a site enrolled in Patchstack-managed mitigation that is running managed rules
   *  with a credential, and off everywhere else. Each state is distinct so "no events arrived" can be
   *  told apart from "reporting is off" — and it follows refreshes, so a guard that starts on cached or
   *  bundled rules and later receives managed rules begins reporting without a restart.
   *
   *  - `on` — events are being sent
   *  - `disabled-by-config` — `PATCHSTACK_REPORT_DETECTIONS` is false, or `reportDetections: false`
   *  - `disabled-by-telemetry-opt-out` — `PATCHSTACK_TELEMETRY` is false
   *  - `not-enrolled` — no site identity
   *  - `no-managed-rules` — the rules in force did not come from Patchstack
   *  - `unavailable-no-credential` — enrolled, but no credential resolved */
  detectionReporting:
    | "on"
    | "disabled-by-config"
    | "disabled-by-telemetry-opt-out"
    | "not-enrolled"
    | "no-managed-rules"
    | "unavailable-no-credential";
  /** Present when detection reporting is on — delivery counts (in events) and the last acknowledgement.
   *  Carries no request data. */
  detectionHealth?: () => {
    /** Events attempted, acknowledged, refused or unreachable, and dropped for queue pressure. */
    sent: number;
    delivered: number;
    failed: number;
    dropped: number;
    /** Backoff attempts beyond the first. A path that only ever succeeds on a retry is working, and is
     *  worth telling apart from one that never has to retry. */
    retried: number;
    /** Redeliveries made after the endpoint refused a token, which are not backoff retries: a rotated or
     *  revoked credential is worth seeing as itself rather than as a delivery failure. */
    reauthorized: number;
    lastDeliveredAt: string | null;
    /** Capability announcements, counted separately: these carry no events, so they never move the
     *  counters above. Zero here alongside delivered events is normal, and so is the reverse. */
    capability: {
      announced: number;
      acknowledged: number;
      failed: number;
      /** Retries of a declaration, counted apart from event retries for the same reason as the rest. */
      retried: number;
      lastAcknowledgedAt: string | null;
    };
  };
  /** Present when block-log reporting is on — where the block records went, in records. Carries no
   *  request data. */
  blockLogHealth?: () => {
    /** Records the queue accepted. Each ends up delivered, failed, or dropped by a shutdown. */
    recorded: number;
    /** Records in a batch the endpoint acknowledged. */
    delivered: number;
    /** Records in a batch that was refused, or that could not be sent (including a failed token exchange). */
    failed: number;
    /** Records a shutdown discarded, plus records turned away because the queue was full. */
    dropped: number;
    /** Records waiting to be sent now. */
    queued: number;
  };
}

/**
 * The header a runtime wiring check sends, and the value a scaffolded guard answers it with.
 *
 * `protect --check --runtime` starts the app with a fresh challenge carried for that verification run,
 * then asks for a response derived from it. The whole app process can read the challenge; the response
 * rules out an accidental match, but does not prove which module answered.
 *
 * The seam reads the header itself and passes the value here; this decides whether it is the challenge
 * and, if so, what to answer with. In a process not launched for runtime verification there is no
 * challenge to match, so the answer is null and the request is screened exactly as it would have been.
 */
export declare const VERIFY_HEADER: "x-patchstack-verify";
export declare function sentinelAnswer(offered: unknown): Promise<string | null>;

export interface CreateProtectionOptions {
  /**
   * Fallback when the Patchstack for JavaScript rules API does not send `enforcement`.
   * Overridden by `PATCHSTACK_MODE` when set, otherwise by API `enforcement`.
   * Default "dry-run". Scaffolded guards pass "block" when env is unset.
   */
  mode?: "block" | "dry-run";
  /**
   * EXPERIMENTAL. Apply the probe rules delivered with each rule bundle to dependencies instrumented by
   * `@patchstack/connect/probes`. Unset, probe rules apply when instrumented code has already loaded and
   * no other protection in the process applies them; `false` keeps them off. In dry-run no probe rule
   * blocks. A blocking rule blocks a call made while a request is being handled: inside this protection's
   * seams (`express()`, `node()`, `fetch(handler)`, `probeRequest()`) and, on Node, inside any request or
   * upgrade a Node HTTP server receives, which this protection runs as a probe request (`serverSeam`, on
   * by default); elsewhere it reports. `onProbe` receives every violation (default: one console warning per
   * rule and function). `manifest` is a build's probe map, for a runtime that cannot read it from beside
   * the build (an edge build with names left out of the bundle). `log` writes each probe event to the
   * application's log, at most 60 lines a minute; `PATCHSTACK_PROBES_LOG=1` does the same for a guard
   * whose options cannot be changed. A `configuration` rule's match is logged once per rule either way.
   */
  probes?: boolean | { onProbe?: (event: ProbeEvent) => void; manifest?: object; serverSeam?: boolean; log?: boolean };
  /** Explicit rule bundle (used as the token-less fallback). */
  rules?: unknown;
  /** Patchstack WAF token — pull live per-site rules from the API. */
  token?: string;
  baseUrl?: string;
  /** Patchstack for JavaScript site UUID — pull live per-site rules from the Patchstack for JavaScript rules API (cached). */
  siteUuid?: string | undefined;
  /**
   * WP-format site API key (`{secret}-{oauth.id}`) for authenticated block logs
   * via connector `POST /api/logs/log`. Falls back to `PATCHSTACK_API_KEY`, then
   * `apiKey` in `.patchstackrc.local.json` (where setup writes it) and then in
   * `.patchstackrc.json` (where installs that predate the split still hold it).
   * Never put this in the public widget.
   */
  apiKey?: string | undefined;
  /**
   * Credential for the authenticated rules lookup. Falls back to
   * `PATCHSTACK_PULSE_AUTH`, then `pulseAuth` in `.patchstackrc.local.json` and
   * then in `.patchstackrc.json`, then to `apiKey`. Exchanged for a short-lived
   * token; never sent directly. Never put this in the public widget.
   */
  pulseAuth?: string | undefined;
  /** Override the Patchstack for JavaScript rules API base URL. */
  pulseRulesUrl?: string;
  /**
   * When false, skip posting block events to connector `/api/logs/log`.
   * Also disabled when `PATCHSTACK_TELEMETRY=off` or when no apiKey is available.
   */
  reportFirewallLog?: boolean;
  /**
   * Opt OUT of reporting every rule that fired — including one in `dry-run` that did not block — to the
   * Patchstack for JavaScript detections endpoint.
   *
   * Reporting is ON by default for a site enrolled with Patchstack that is running Patchstack-delivered
   * rules and has a resolvable credential; it is off for a local install and for a guard running its own
   * `rules`. This option can only switch it OFF: passing `true` cannot enable reporting for a site that is
   * not enrolled, because whether a site is managed is Patchstack's answer and not a caller's to assert.
   * `PATCHSTACK_REPORT_DETECTIONS=0` does the same thing from the environment.
   *
   * Why it exists: a rule that blocks nothing reports nothing, so a rule that is quietly wrong and a rule
   * that is protecting look identical from the outside.
   *
   * What it sends on EVERY detection: the rule id and its revision, the request path, the query string's
   * parameter NAMES, the method, the parameters the rule reads, the phase, whether it was enforced, the
   * rule-bundle ETag, a timestamp, the rule's category and the action it declares, and which call it
   * belongs to — plus the values of the parameters the matched rule names, under a plan derived from
   * that rule.
   *
   * The category and the declared action say what KIND of rule matched. Both are read from the rule
   * itself and are `null` when it declares neither. Neither is the same as `enforced`:
   * a rule declaring `block` while only observing reports that action with `enforced` false.
   *
   * Which call it belongs to is a token this guard mints and repeats on every rule that matched the same
   * request or outbound call, so one call seen by two rules can be told from two calls. Nothing about
   * the request goes into it — it is drawn from the runtime's randomness, or from the clock and
   * `Math.random` where there is none. A request and its response share one; an outbound call gets its
   * own. It is never a secret and never a boundary: what it has to do is not collide between two calls.
   *
   * Two fields depend on the phase. A request or response detection also carries the user agent and the
   * client address with its provenance. An egress detection carries neither: the call was the
   * application's own, so there is no visitor to attribute it to, and both read `null`/`unavailable`.
   *
   * A rule earns each captured value by naming what it reads. A rule reading the whole request (`raw`,
   * `all`) permits nothing; response values are never captured; raw request bytes need an explicit,
   * reviewed opt-in on the rule itself. Values are bounded in number and length, and what a bound left
   * out is counted. The User-Agent is the one exception to the rule-scoped policy: it is part of the
   * baseline and travels whether or not a rule names it, because a detection nobody can attribute is of
   * little use. It does NOT send the value of any other parameter the matched rule does not name, any
   * response value, or the query string's values as baseline metadata — `route` and `query_keys`
   * describe a URL without disclosing what was in it, while a rule naming `egress.url` captures that URL
   * as the rule read it. An egress detection has no user agent and no client address: the call was the
   * application's own, so there is no visitor to attribute it to.
   *
   * `AGENT-INSTALL.md` carries the full statement, and is the version to read before enabling this.
   *
   * `detectionReporting` names the state, including the reason when reporting is off.
   */
  reportDetections?: boolean;
  /** How long to buffer detections before posting a batch. Default 5000ms. */
  detectionFlushMs?: number;
  /**
   * How long a detect-only detection may sit queued on the request seam before a request delivers it
   * instead of the background flush — the catch-up that makes the firewall log populate on a host that
   * freezes between requests (its flush timer never fires). Comfortably above the flush interval by
   * default, so a live server's timer always delivers first. Default 10000ms.
   */
  detectionStaleMs?: number;
  /** Optional Source-Host header for connector hostname checks. */
  sourceHost?: string;
  /** Optional fetch override for the block-log and detection reporters (tests). The rules client and
   *  the manifest re-post use the global `fetch` by default. */
  fetchImpl?: typeof fetch;
  /** Optional transport for site UUID rule delivery and its credential exchange. */
  ruleFetchImpl?: typeof fetch;
  /**
   * Re-fetch and hot-swap the live rules every N ms, so a rule published after boot applies without a
   * restart. Only meaningful with a live source (`siteUuid`/`token`), where it defaults to 300000 (5 minutes);
   * set 0 to turn refreshing off. The default interval asks only with a credential, adds no 30-second background
   * check on requests, and does not re-post the dependency manifest (see `reportManifest`).
   */
  refreshMs?: number;
  /** Refresh stale rules on incoming requests, including after a host resumes a frozen instance.
   * Past this the request waits for the fetch; every 30s before it a serving guard re-checks in the background
   * without holding the request. Defaults to refreshMs; 0 disables. Positive values have a 1s minimum. No manifest/source scan
   * runs on this path. Concurrent requests share work; failures back off to at most 8x the interval. */
  requestRefreshMs?: number;
  /** Maximum wait for a request-triggered refresh. Default 2500ms; clamped to 50–3000ms.
   * Last-known-good rules remain in use on timeout. */
  requestRefreshTimeoutMs?: number;
  /** Answer a signed read-only OPTIONS activation challenge using the resolved Patchstack for JavaScript credential.
   * No credential is sent by the caller; ordinary requests and invalid challenges keep app routing.
   * Set false to disable. Does not trigger a rules fetch or expose configuration/credentials. */
  activationCheck?: boolean;
  /**
   * Shared secret gating the push refresh endpoint (`refreshHandler()`): the platform/SaaS hits the
   * endpoint with this secret to trigger an immediate refresh. Falls back to `PATCHSTACK_REFRESH_SECRET`.
   * Unset → the endpoint 404s (never an open refresh trigger).
   */
  refreshSecret?: string;
  /**
   * During a refresh, also re-post the dependency manifest (the runtime counterpart to `scan`) so a
   * dependency added after boot — e.g. via `npm install <pkg>`, which fires no npm lifecycle hook —
   * is reported and enforced without a restart. Defaults on when a `siteUuid` is set; set false to
   * refresh rules only. Only meaningful with a Patchstack for JavaScript `siteUuid` and a refresh path the
   * caller configured: an explicit `refreshMs > 0` or a refresh secret. A manual `refresh()` re-posts too
   * when either is configured. The scaffolded guards set it false.
   */
  reportManifest?: boolean;
  /** Directory the manifest re-scan reads the lockfile from during a refresh. Default process.cwd(). */
  cwd?: string;
  /**
   * Directory for the last-known-good rule cache (disk — the default cache backend).
   *
   * A cache belongs to the source it was fetched for: the site UUID or token, and the rules endpoint.
   * One written for any other source — or by a version that did not record its source — reads as
   * empty, so it is never enforced, revalidated or used to attribute detections for this guard.
   */
  cacheDir?: string;
  /**
   * Pluggable last-known-good cache, for runtimes without a filesystem (Workers/Deno). Overrides
   * the disk cache. Stores/returns an opaque envelope; read may return null when nothing is cached.
   */
  ruleCache?: {
    read(): unknown | Promise<unknown>;
    write(envelope: unknown): unknown | Promise<unknown>;
  };
  /**
   * The transport peer of a Fetch request, for runtimes where the host knows it and the `Request` does
   * not — e.g. `(req, info) => info.remoteAddr.hostname` on Deno, `(req, server) => server.requestIP(req)?.address`
   * on Bun. Called with the request the host served and the arguments its handler received (passed through
   * `fetch(handler)`, `fetchGuard()(request, ...args)` and `screenResponse(response, request, ...args)`).
   * The result counts as the peer for client address resolution, including `trustedProxy`. A throw, or a result that is not an address, supplies no peer.
   */
  peerAddress?: (request: Request, ...hostArgs: unknown[]) => string | null | undefined;
  /**
   * Declare which peers are this deployment's own reverse proxies, so a forwarded header can be believed.
   *
   * With no policy, the client address is whatever the transport observed — the socket peer on Node, the
   * `peerAddress` result on a Fetch runtime, and nothing at all where neither is available, in which case
   * the provenance reads `unavailable` (and, with a policy set, the guard warns once). A
   * forwarded header is never trusted implicitly: it is ordinary request input that any caller can send.
   *
   * A policy must say WHO is trusted, not just which header to read. Declare at least one of:
   *
   * - `peers` — CIDRs or bare addresses of your front end. An empty list means no peer is trusted, and
   *   one unparseable entry rejects the whole policy.
   * - `hops` — the number of trusted proxies counting from the peer inward, as in the numeric form of
   *   Express's `trust proxy`.
   * - `isTrusted` — a predicate over an address.
   *
   * `header` defaults to `x-forwarded-for`. The chain is read from the application side inward, stopping
   * at the first address that is not trusted, because a proxy appends rather than replaces — so a value
   * the caller prepended is ignored.
   *
   * Any unrecognised key, or any malformed value, rejects the policy rather than being ignored. There are
   * no provider presets: a provider's name does not establish that the provider overwrote the header.
   *
   * Note that `req.ip` is never consulted on the Express path. Under `trust proxy` it is itself
   * header-derived by a policy this guard has not verified, so an application behind a proxy sees the
   * proxy's address until it declares a policy here.
   */
  /**
   * The site's own hostnames, for probe rules that compare a request's host with them (`$site.hosts`):
   * hostnames or `*.` patterns. Merged with `PATCHSTACK_SITE_HOSTS`, `site.hosts` in `.patchstackrc.json`,
   * the platform's own (Vercel, Netlify, Render, Railway, Fly, Cloudflare Pages, Next.js Server Action
   * allowed origins) and those delivered with the rules. Never taken from a request.
   */
  siteHosts?: string[] | string;
  /** Named values probe rules compare with (`$site.<name>`), over `site.values` in `.patchstackrc.json`. */
  siteValues?: Record<string, string | number | boolean | Array<string | number | boolean>>;
  trustedProxy?: {
    peers?: string[];
    hops?: number;
    header?: string;
    isTrusted?: (ip: string) => boolean;
  };
  /** How long boot may wait for its rules before the guard starts on its cache or bundled fallback: the
   *  credential exchange, the rules request and any retry share this one budget. Default 5000ms, and
   *  2000ms in a Vercel or AWS Lambda function, where the first request waits for it. Refreshes use
   *  `refreshTimeoutMs`. */
  bootTimeoutMs?: number;
  /** How long a refresh's rules fetch may take. Default 30000ms. */
  refreshTimeoutMs?: number;
  /** Largest request body the Fetch path buffers for inspection, counted in decoded bytes for a body sent
   *  under `Content-Encoding`. A larger body has its beginning screened and is counted as a
   *  `request:body-cap` skip. Default 1 MiB. The Node guard takes its own `node({ maxBodyBytes })`. */
  maxBodyBytes?: number;
  /**
   * Apply the valid part of a live rules update when some of its rules fail validation. By default the
   * whole update is refused, the previous rules stay in force and the response is not cached; either
   * way every rejected rule is reported through `onRuleRejected`. A rule refused only for using
   * vocabulary newer than this package never refuses the update: it alone is left out.
   */
  acceptPartialBundle?: boolean;
  /** Permit whitelist entries with no `rule_id`, which apply to every rule. Refused by default. */
  allowGlobalWhitelists?: boolean;
  /** Called for each delivered rule that failed validation and is not enforced. Without it, rejections
   *  are written to the console. `accepted: false` means the whole live update was refused for it.
   *  `unsupported: true` means the rule uses vocabulary newer than this package (a match type, source,
   *  phase, action, mutation or scope key it does not know): that rule alone is left out (a rule with the same
   *  id the guard already ran keeps its previous version), and the rest of the update applies. */
  onRuleRejected?: (rejection: { id: string | number; reason: string; accepted?: boolean; unsupported?: boolean }) => void;
  /** Called each time the guard passes something through without inspecting it (an oversized or
   *  encoded body, a live stream, a binary body, an outbound call it could not resolve). `detail` carries
   *  operational context such as sizes and hostnames — keep it server-side. `protection.coverage()`
   *  holds the running counts. */
  onSkip?: (skip: {
    phase: Phase;
    reason: string;
    detail?: Record<string, unknown>;
    count: number;
  }) => void;
  /**
   * Override the default response-phase (secret-leak) rule set. A rule that reads only response headers is
   * enforced from the headers, and masks only the header it matched — see `screenResponse`.
   */
  responseRules?: unknown[];
  /** Override the default egress-phase (SSRF) rule set. */
  egressRules?: unknown[];
  /**
   * The mapped coordinate identity this guard carries, as a complete 64-hex SHA-256 value. It is
   * trimmed and compared in lowercase.
   *
   * Only needed when wiring `createProtection` by hand. A scaffolded guard carries this in the rules
   * file its build stamped, and passing it here overrides that.
   *
   * What it authorises is narrow: a rule carrying `build_scope` may block only when the platform
   * confirms the coordinates it served belong to THIS mapped document. Presenting an id is not that
   * confirmation — the server answers it through response metadata, including on a `304` — so a wrong
   * or invented value withholds enforcement rather than granting it. Any other format is ignored, with
   * the same effect as passing nothing.
   */
  buildId?: string;
  /** Package manifest checksum for the running deployment report. */
  manifestChecksum?: string;
  /** Recheck build rule readiness more frequently during the first minute after startup. */
  startupRulesRetry?: boolean;
  /**
   * Take responsibility for `rules` you supply yourself, including any `build_scope` they carry.
   *
   * Off by default, and the default is the safe one. A rule scoped to a build addresses a route and a
   * field name read from one particular source; supplying it locally establishes that you intend it,
   * not that it still describes the code now running. Left alone, such a rule detects without blocking
   * unless it names the map identity this guard reports.
   *
   * Set this only where the caller genuinely knows the rules match the running source — a test that
   * vendors a rule against a fixed fixture, or a build that generates both together.
   */
  trustLocalRuleScope?: boolean;
  /**
   * Screen the app's outbound calls (SSRF): wraps the global fetch and, on Node, node:http/https and the
   * connections they open. `true` installs it now with the configured egress rules. Left unset, it is
   * installed while the rules the live rules service delivered carry egress rules and its explicit opt-in
   * (`egress_enabled`), with those rules alone, and released when they stop; bundled rules
   * never install it. Installed that way, the built-in internal-address rules do not apply: they refuse
   * loopback, private, link-local and metadata addresses a site may call on purpose (cloud credential
   * lookups at 169.254.169.254 and 169.254.170.2, internal services). Set `true`, with `allowHosts` for
   * the internal hosts the app calls, to screen with them. `false` keeps it off, and
   * `PATCHSTACK_EGRESS=0` keeps it off whatever this says.
   */
  egress?: boolean;
  /**
   * Screen every TCP and TLS connection the process opens with the egress rules (database and cache
   * clients included), not only those of the outbound calls the egress guard wraps. Such a connection is
   * screened on the addresses it resolves to, as `tcp://host:port` with method `CONNECT`. Default false.
   */
  egressSockets?: boolean;
  /** Additional credentials to strip from cross-origin redirects followed by the egress Fetch guard, beside
   * `authorization`, `cookie`, `proxy-authorization` and `x-api-key`, which are always stripped.
   * Header names are case-insensitive. Active guards combine their configured names. */
  redirectSensitiveHeaders?: readonly string[];
  /** Exact destination origins allowed to receive a configured header on guarded Fetch or Node HTTP requests.
   * Header names are case-insensitive. An empty origin list suppresses that header on every guarded call.
   * On Node HTTP, `proxy-authorization` is checked against the origin of the proxy connected to.
   * Custom Fetch dispatchers and Node HTTP/HTTPS agents are trusted to honor the checked origin.
   * Node Unix sockets and per-request socket factories receive no scoped headers. */
  egressCredentialOrigins?: Readonly<Record<string, readonly string[]>>;
  /** Hosts exempt from egress screening. */
  allowHosts?: string[];
  /**
   * Screen hostname resolutions the guard performs for Node http/https requests. Disallowed
   * internal/metadata addresses are blocked, and permitted results are used for those resolutions.
   * Reused sockets or transports that bypass the guard's resolver are not covered. Default true;
   * only active when `egress` is on and node:dns is available (a no-op on edge runtimes).
   */
  screenDns?: boolean;
  /**
   * Redaction mask (string or per-category function). Default "[REDACTED]".
   *
   * In a JSON response, a text-span redaction or encoding may change string values only. When a
   * rewrite in `block` mode would change the document's structure instead — a match inside a key
   * name or across fields, a bare number or literal, or a mask that leaves the document invalid — the
   * whole response is withheld rather than masked. Structural `array_key_value` masking replaces the
   * leaf it targets, and keeps every other value, including each number, exactly as it was spelled.
   */
  maskWith?: string | ((category?: string) => string);
  /**
   * Operational problems the guard handled without failing a request. Without it, rules that are not
   * current — a failed fetch, a rejected update, held build-scoped rules — are written to the console
   * once per cause instead.
   */
  onError?: (err: unknown) => void;
  onEgressBlock?: (info: { url: string; host: string | null; method: string }) => void;
  onDetect?: (detection: {
    phase?: Phase;
    mode: string;
    category?: string;
    rule?: { id?: string | number; category?: string };
    message?: string;
    method?: string | null;
    path?: string | null;
    /** The client address resolved for this request, or null when none could be established. */
    ip?: string | null;
    /** Where `ip` came from: the transport peer, a forwarded header a declared trusted proxy set, or
     *  nothing this guard can stand behind. `ip` is null when this is `unavailable`. */
    clientIpSource?: "runtime" | "trusted-proxy" | "unavailable";
    userAgent?: string | null;
  }) => void;
}

export function createProtection(options?: CreateProtectionOptions): Promise<Protection>;

// Dormant probes (EXPERIMENTAL, opt-in). The runtime that switches probes in instrumented dependencies on
// and off; the instrumentation itself is `@patchstack/connect/probes`.
export type ProbeCheck =
  | { all: ProbeCheck[] }
  | { any: ProbeCheck[] }
  | { not: ProbeCheck }
  | { on: string; type: string; value?: unknown }
  | { on: string; match: { type: string; value?: unknown; [key: string]: unknown } };

/** One operation of a patch rule; see the docs for each. `at`, `from` and `keys_from` are check targets. */
export type ProbePatchOp =
  | { op: 'delete'; at: string; keys?: string[]; keys_from?: string; in_place?: boolean }
  | { op: 'set'; at: string; value?: unknown; from?: string; generator?: 'undefined' | 'random_hex'; length?: number; if_absent?: boolean; type?: 'string' | 'number' | 'boolean' | 'null' | 'undefined' | 'object' | 'array' | 'bytes'; in_place?: boolean }
  | { op: 'rename'; at: string; from: string; to: string; in_place?: boolean }
  | { op: 'rewrite'; at: string; steps: Array<{ fn: 'lower' | 'upper' | 'trim' | 'percent_decode' | 'percent_encode' | 'strip' | 'collapse' | 'cut_at' | 'truncate' | 'replace'; pattern?: string; with?: string; char?: string; length?: number }>; in_place?: boolean }
  | { op: 'clamp'; at: string; min?: number; max?: number; mask?: number; max_length?: number; in_place?: boolean }
  | { op: 'coerce'; at: string; to: 'string' | 'number' | 'boolean' | 'bytes'; in_place?: boolean }
  | { op: 'return'; value?: unknown; from?: string; generator?: 'undefined' | 'random_hex'; length?: number }
  | { op: 'callback_error'; callback: string; message: string; code?: string };

/** A probe rule, as rule contract 2.15 describes it under `probes`. */
export interface ProbeRule {
  id: string | number;
  kind?: 'probe';
  title?: string;
  probe: { package: string; versions?: string; file?: string; function?: string; fingerprint?: string };
  check: ProbeCheck;
  /**
   * `block` throws where `scope` allows and reports; `log` only reports; `configuration` reports a match as
   * an unsafe configuration of the application (a trusted proxy range, a key it loads) and never blocks;
   * `patch` changes a matching call with the operations in `patch` instead of stopping it.
   */
  action?: 'block' | 'log' | 'configuration' | 'patch';
  /** With `action: "patch"`: at most four operations, applied in order. */
  patch?: ProbePatchOp[];
  /** `monitor` only reports (for a patch: what it would change); `block` enforces (for a patch: makes the change). */
  mode?: 'monitor' | 'block';
  /**
   * Where a block may throw. `request` (default): only where the request handler receives the error.
   * `caller`: also outside a request, for a target whose callers are known to catch what it throws.
   */
  scope?: 'request' | 'caller';
  /** Where the check cannot finish: `report` (default) or `block`, for a block rule. */
  inconclusive?: 'report' | 'block';
  /** Where no request is running (startup, a timer, a job): `report` (default) or `block`. */
  outsideRequest?: 'report' | 'block';
  /** The generic class the rule belongs to (`prototype-pollution`, `shell-metacharacters`, `path-traversal-write`). */
  class?: string;
  /** The advisory the rule answers (a GitHub advisory id or a CVE id): a letter or digit, then `[A-Za-z0-9._-]`, at most 64 characters. */
  advisory?: string;
}

export interface ProbeEvent {
  type: 'probe';
  ruleId: string;
  /** The rule's `class`, when it has one. */
  ruleClass?: string;
  /** The rule's `advisory`, when it has one. */
  advisory?: string;
  probe: string;
  phase: 'entry' | 'return';
  action: 'block' | 'log' | 'configuration' | 'patch';
  mode: 'monitor' | 'block';
  blocked: boolean;
  /** A patch rule changed the call. */
  patched?: boolean;
  /** What a patch rule changed, or would have in monitor mode: values summarised, secrets hidden. */
  changes?: Array<{ op: string; at: string; before: string; after: string }>;
  /** Why a patch rule's change could not be made; the call ran unchanged. */
  patchError?: string;
  /** The check ran out of budget or met text past its size cap: neither a pass nor a violation. Never blocks. */
  inconclusive?: true;
  /**
   * A blocking rule matched where a throw would reach no handler, so it only reported: outside a request, or,
   * with `request` set, in a callback the request's own code started.
   */
  outsideRequest?: true;
  /** A `configuration` rule matched: the application passed an unsafe setting to the target. Never blocks. */
  unsafeConfiguration?: true;
  /** The request the call was part of. */
  request?: { method: string | null; path: string | null };
}

export interface ProbeActivation {
  active: Array<{ id: string; probes: string[] }>;
  /**
   * Active rules that some loaded copies of their package, in range, run without (block-only or older
   * probes, no names), or that matched more functions than a rule may probe (64): each with why.
   */
  partial?: Array<{ id: string; reason: string }>;
  /** No probe yet, and a later load may still give it one (a rule without a file). */
  pending: string[];
  /** No instrumented code of the rule's package has loaded: not instrumented, or not loaded yet. */
  uninstrumented: string[];
  /** The package is loaded at a version outside the rule's range. */
  unaffected: string[];
  /** The file the rule names is loaded and has no such function. */
  missing: string[];
  rejected: Array<{ id: string; reason: string }>;
  /** `rebuild`: the rule needs probes this build did not write (patch sites, return probes); a rebuild adds them. */
  unsupported: Array<{ id: string; reason: string; rebuild?: true }>;
  /** The rules that name an advisory, by advisory, in rule order, whatever state they are in. */
  advisories?: Record<string, string[]>;
}

export interface ProbeStatus {
  runtime: number;
  disabled: boolean;
  /**
   * Whether blocks can be tied to requests here: false without an `AsyncLocalStorage`, and in a hosted
   * function whose requests reached a blocking rule outside every request seam, so it could only report.
   */
  requestContext: boolean;
  modules: number;
  probes: number;
  /** Files whose keys collided; their probes stay off. */
  conflicts: number;
  rules: Array<{ id: string; class?: string; advisory?: string; action: string; mode: string; phase: string; probes: number }>;
  stats: { hits: number; violations: number; blocked: number; inconclusive: number; /** Blocking matches that only reported, as a throw there would reach no handler (see `outsideRequest`). */ notBlockedOutsideRequest: number; /** Blocks whose error nothing handled, kept from ending the process. */ contained: number; /** Matches of `configuration` rules. */ unsafeConfiguration: number; /** Calls a patch rule changed. */ patched: number; /** Patches that could not be applied, so the call ran unchanged. */ patchFailed: number; /** Calls a paused rule (one whose checks used too much CPU) did not check. */ paused: number };
}

export interface ProbeActivateOptions {
  /** Whose rules these are; each owner's rules are replaced separately and all apply together. Default `default`. */
  owner?: string;
  /** Hold these rules to reporting. */
  forceMonitor?: boolean;
}

export interface ProbeRegistry {
  r(key: string, count: number, prefix: string, flags: number, names?: string[], fingerprints?: string): void;
  activate(rules: unknown, options?: ProbeActivateOptions): ProbeActivation;
  deactivate(options?: ProbeActivateOptions): ProbeActivation;
  status(): ProbeStatus;
  runInRequest<T>(request: object | null, fn: (...args: any[]) => T, ...args: unknown[]): T;
  /** The probe request running now, opaque, for `resumeRequest`; null outside one. */
  requestFrame?(): object | null;
  /** Run `fn` inside a request that began earlier; the caller catches what a block throws in it. */
  resumeRequest?<T>(frame: object | null, fn: (...args: any[]) => T, ...args: unknown[]): T;
}

export declare const PROBE_BLOCKED_CODE: 'PATCHSTACK_PROBE_BLOCKED';
export declare class ProbeBlockedError extends Error {
  code: 'PATCHSTACK_PROBE_BLOCKED';
  status: 403;
  statusCode: 403;
  expose: true;
  /** Non-enumerable: not serialised with the error. */
  readonly ruleId: string;
  /** Non-enumerable: not serialised with the error. */
  readonly probe: string;
}
export declare function installProbeRuntime(): ProbeRegistry | null;
export declare function activateProbeRules(rules: unknown, options?: ProbeActivateOptions): ProbeActivation;
export declare function deactivateProbeRules(options?: ProbeActivateOptions): ProbeActivation;
/**
 * Apply the `configuration` and `patch` probe rules of the newest bundle given (the last that is a rules
 * bundle) as a guard's module loads, so rules about settings or objects an application makes at startup see
 * them. Configuration rules only report. The first bundle of a list is the one shipped with the build: its
 * patch rules only report too, until the protection fetches; a lone bundle applies as given. The first
 * protection that applies probe rules takes them over and reports what they found. False where nothing was
 * applied. Never throws.
 */
export declare function startProbeRules(bundles: unknown[] | unknown): boolean;
/**
 * What a generated guard calls as its module loads, with the options it builds its protection with: apply
 * the `configuration` and `patch` probe rules the protection would hold with the rules source out of reach.
 * That is the cached rules (`cacheDir`) fetched for this same source (`siteUuid` or `token`, and its
 * endpoint), with the newest probe state the guard accepted, `probes_off` included, over them; else the
 * bundled `rules`, whose patch rules only report. A cache fetched for another source, or for none, is not
 * read. The site's hostnames and values (delivered with the rules, the platform's, and `siteHosts`,
 * `siteValues`, `PATCHSTACK_SITE_HOSTS` and `.patchstackrc.json`) are set before any rule applies. Reads
 * synchronously, on Node only; elsewhere the bundled rules alone apply. False where nothing was applied.
 * Never throws.
 */
export declare function startGuardProbeRules(options?: CreateProtectionOptions): boolean;
export declare function probeStatus(): ProbeStatus | null;
export declare function configureProbes(options: {
  report?: ((event: ProbeEvent) => void) | null;
  onError?: ((error: Error) => void) | null;
  forceMonitor?: boolean;
  /** Let a blocking rule throw outside a request too (direct use without a protection). Default false. */
  blockOutsideRequests?: boolean;
  /** A build's probe map (`patchstack-probes.json`). */
  manifest?: object;
}): void;
/** What `runInProbeRequest` takes about the request, beside what it reports (`method`, `path`). */
export interface ProbeRequestOptions {
  method?: string | null;
  path?: string | null;
  /** A Node response (or upgrade socket): the request stays open until it finishes or closes. */
  response?: object;
  /**
   * The caller handles what `fn` returns, so a block may reject in `fn`'s promise chain. Default true
   * without a `response`, false with one.
   */
  awaited?: boolean;
  /** Called with the error when a block throws inside this request, before it is thrown. */
  onBlock?: (error: ProbeBlockedError) => void;
  [key: string]: unknown;
}
export declare function runInProbeRequest<T>(request: ProbeRequestOptions | null, fn: (...args: any[]) => T, ...args: unknown[]): T;
export declare function findProbes(text: string, limit?: number): Array<{ probe: string; id: string; fingerprint: string }>;
/** The name of a build's probe map file. */
export declare const PROBE_MAP_FILE: 'patchstack-probes.json';

/**
 * A Vite plugin for the dev server (`vite`) and the preview server (`vite preview`). Each server gets a
 * protection created from `options`, stopped when the server (or its HTTP server) closes. Ordinary requests are screened
 * before Vite's own middleware with `node({ inspectBody: false })`, and WebSocket upgrades with
 * `screenUpgrades`. Does not import Vite.
 */
export function createVitePlugin(options?: CreateProtectionOptions): {
  name: string;
  configureServer(server: unknown): Promise<void>;
  configurePreviewServer(server: unknown): Promise<void>;
};

export const GUARD_PATH: string;

/** Browser-tunnel guard: evaluate then forward to the app's own Supabase project (SSRF-pinned). */
export function createSupabaseGuard(opts: {
  protection: Protection;
  supabaseUrl?: string | undefined;
  fetchImpl?: typeof fetch;
  /** Maximum tunneled request body size. Default 1 MiB. */
  maxBodyBytes?: number;
  /** Maximum upstream request duration. Default 30 seconds. */
  timeoutMs?: number;
}): (request: Request, ...hostArgs: unknown[]) => Promise<Response>;

export interface WebSocketUpgradeRequest {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface WebSocketAdmissionOptions<
  UpgradeRequest extends WebSocketUpgradeRequest = WebSocketUpgradeRequest,
  UpgradeSocket = unknown,
  UpgradeHead extends Uint8Array = Uint8Array,
> {
  authorize: (request: UpgradeRequest, context: { signal: AbortSignal }) => boolean | Promise<boolean>;
  accept: (request: UpgradeRequest, socket: UpgradeSocket, head: UpgradeHead) => void;
  /** Reserved and connected sockets, counted together. Defaults to 256. */
  maxConnections?: number;
  /** Authorization callbacks still running. Defaults to 32. */
  maxPendingAuthorizations?: number;
  /** Time allowed before refusing the upgrade. Defaults to 2,000 ms. */
  authorizationTimeoutMs?: number;
  onError?(error: unknown): void;
}

/** Make the sole upgrade listener for a Node HTTP server with an application-supplied authorization policy. */
export function createWebSocketAdmission<
  UpgradeRequest extends WebSocketUpgradeRequest = WebSocketUpgradeRequest,
  UpgradeSocket = unknown,
  UpgradeHead extends Uint8Array = Uint8Array,
>(
  options: WebSocketAdmissionOptions<UpgradeRequest, UpgradeSocket, UpgradeHead>,
): WebSocketAdmissionOptions<UpgradeRequest, UpgradeSocket, UpgradeHead>['accept'];

/**
 * Server-function guard: inspect a TanStack server function's decoded args against the same
 * policy. Returns a block receipt to throw on (aborts the call before it writes), or null to allow.
 */
export function createServerFnGuard(opts: {
  protection: Protection;
}): (data: unknown) => Promise<{ rule?: string; message: string } | null>;

export interface SseFrame {
  /** Event text. CRLF, CR, and LF are normalized to EventSource's newline. */
  data?: string;
  /** Single-line event name without NUL. Omit for a message event. */
  event?: string;
  /** Single-line event ID without NUL. The empty string resets EventSource's last event ID. */
  id?: string;
  /** Reconnection delay as an integer from 0 to 2,147,483,647 ms. */
  retry?: number;
  /** Optional comment text for a heartbeat or stream annotation. */
  comment?: string;
}

/** Serialize one complete Server-Sent Events frame as UTF-8-ready text. */
export function createSseSerializer(options?: {
  /** Maximum UTF-8 bytes per encoded frame, including field prefixes and delimiters. Defaults to 64 KiB. */
  maxFrameBytes?: number;
}): (frame: SseFrame) => string;

/** Wire limits for an explicitly selected JSON decoding boundary. */
export interface JsonBodyLimits {
  /** Maximum UTF-8 bytes read across all chunks. */
  maxBytes: number;
  /** Maximum nesting of objects and arrays. */
  maxDepth: number;
  /** Maximum strings, scalar runs, and JSON punctuation tokens. */
  maxTokens: number;
}

export class JsonBodyError extends Error {
  constructor(reason: 'bytes' | 'depth' | 'tokens' | 'invalid-utf8');
  readonly reason: 'bytes' | 'depth' | 'tokens' | 'invalid-utf8';
  readonly status: 400 | 413;
}

/** The default reader interface shared by Fetch bodies and Node's Readable.toWeb(). */
export interface BodyByteStream {
  getReader(): {
    read(): Promise<{ done: false; value: Uint8Array } | { done: true; value?: unknown }>;
    cancel(): Promise<void>;
    releaseLock(): void;
  };
}

export interface JsonBodyStream extends BodyByteStream {}

export interface BodyReadLimits {
  /** Maximum bytes emitted by the supplied stream across all chunks. */
  maxBytes: number;
  /** Optional deadline for the entire read, from 1 to 2,147,483,647 ms. */
  timeoutMs?: number;
}

export class BodyReadError extends Error {
  constructor(reason: 'bytes' | 'timeout');
  readonly reason: 'bytes' | 'timeout';
  readonly status: 408 | 413;
}

/** Consumes a byte stream and returns exactly its original bytes, backed by their own ArrayBuffer. */
export function readBoundedBody(
  body: BodyByteStream | null,
  limits: BodyReadLimits,
): Promise<ReturnType<Uint8Array['slice']>>;

/** Consumes a byte stream and returns bounded UTF-8 text for the caller's JSON decoder. */
export function readBoundedJsonBody(
  body: JsonBodyStream | null,
  limits: JsonBodyLimits,
): Promise<string>;

export interface GraphQLBudgetOptions {
  /** Total estimated cost across all operations in a request. */
  maxCost: number;
  /** Maximum number of nested fields. A root field counts as depth 1. */
  maxDepth: number;
  /** Maximum number of operations in a request, including requests that permit batching. */
  maxOperations: number;
  /** Maximum document definitions and visited selections, including fragment expansion. Defaults to 10,000. */
  maxAnalysisNodes?: number;
  /** Weights keyed by schema field name. Each weight defaults to 1. */
  fieldWeights?: Readonly<Record<string, { readonly cost?: number; readonly childMultiplier?: number }>>;
}

export interface GraphQLBudgetOperation {
  /** The parsed executable document from the server, including any resolved persisted operation. */
  document: { readonly kind: 'Document'; readonly definitions: readonly { readonly kind: string }[] };
  operationName?: string | null;
}

export type GraphQLBudgetDecision =
  | { allowed: true; cost: number; depth: number; operations: number }
  | { allowed: false; reason: 'operations' | 'cost' | 'depth' | 'analysis-nodes' | 'invalid-document' };

/** Creates a local pre-execution budget for whole GraphQL requests. */
export function createGraphQLBudget(options: GraphQLBudgetOptions):
  (operations: readonly GraphQLBudgetOperation[]) => GraphQLBudgetDecision;

export interface ResolvedRouteAccess<Args extends readonly unknown[]> {
  /** Application-defined identifier bound when the handler is registered. */
  readonly routeId: string;
  /** The selected handler's arguments, in their original order. */
  readonly args: readonly [...Args];
}

export interface ResolvedRouteGuardOptions<
  AuthArgs extends readonly unknown[],
  Denied,
  DeniedArgs extends readonly unknown[] = AuthArgs,
> {
  authorize: (access: ResolvedRouteAccess<AuthArgs>) => boolean | PromiseLike<boolean>;
  onDenied: (access: ResolvedRouteAccess<DeniedArgs>) => Denied;
}

/** Creates an authorization wrapper for promise-aware request handlers. */
export function createResolvedRouteGuard<
  AuthArgs extends readonly unknown[],
  Denied,
  DeniedArgs extends readonly unknown[] = AuthArgs,
>(options: ResolvedRouteGuardOptions<AuthArgs, Denied, DeniedArgs>): <
  Receiver,
  HandlerArgs extends [...AuthArgs, ...unknown[]] & [...DeniedArgs, ...unknown[]],
  Result,
>(
  routeId: string,
  handler: (this: Receiver, ...args: HandlerArgs) => Result,
) => (this: Receiver, ...args: HandlerArgs) => Promise<Awaited<Result> | Awaited<Denied>>;

export interface RedirectPolicyOptions {
  /** Absolute http or https origins the application serves, for example `https://app.example`. The first is the default base. */
  publicOrigins: string | readonly string[];
  /** External origins every check may redirect to. */
  externalOrigins?: readonly string[];
  /** External origins allowed only when a check names the route ID, in addition to `externalOrigins`. */
  routes?: Readonly<Record<string, { readonly externalOrigins?: readonly string[] }>>;
  /** Where a denied redirect goes. Must pass the policy. Defaults to `/`. */
  fallback?: string;
  /** Longest destination accepted, in UTF-16 code units. Defaults to 4,096. */
  maxLength?: number;
}

export type RedirectDenialReason =
  | 'invalid'
  | 'too-long'
  | 'control-character'
  | 'scheme'
  | 'credentials'
  | 'origin'
  | 'ambiguous-path'
  | 'untrusted-base';

export type RedirectDecision =
  | {
      allowed: true;
      /** `same-origin` destinations are returned as a path; others as an absolute URL. */
      kind: 'same-origin' | 'public' | 'external';
      /** The parsed and reserialized destination. Send this, never the input. */
      location: string;
    }
  | { allowed: false; reason: RedirectDenialReason; location: string };

export interface RedirectContext {
  /** A key of `routes`, selecting that route's external origins. */
  routeId?: string;
  /** The request URL, for resolving relative destinations. Its origin must be one of `publicOrigins`. */
  base?: string | URL;
}

export interface RedirectInit extends RedirectContext {
  status?: 301 | 302 | 303 | 307 | 308;
  headers?: ConstructorParameters<typeof Headers>[0];
}

export interface RedirectPolicy {
  /** Decides where a redirect to `target` may go. Denials carry the fallback location. */
  check(target: unknown, context?: RedirectContext): RedirectDecision;
  /** Builds a redirect Response to the checked location, or to the fallback when denied. */
  redirect(target: unknown, init?: RedirectInit): Response;
}

/** Creates a redirect destination policy that parses destinations as browsers do. */
export function createRedirectPolicy(options: RedirectPolicyOptions): RedirectPolicy;

export interface OutputFieldContext<Recipient = unknown> {
  /** The recipient the application verified and passed to the projection. */
  readonly recipient: Recipient | undefined;
  /** The object or array that holds the field, as the application supplied it. */
  readonly source: object;
  readonly key: string | number;
}

export interface OutputFieldRules {
  /** The field is included only when `recipient.roles` contains one of these. */
  readonly roles?: readonly string[];
  /** The field is included only when this returns `true`. Runs synchronously for each occurrence. */
  readonly allow?: (context: OutputFieldContext<any>) => boolean;
}

/** `true`, or an object without `fields` or `items`, declares a JSON scalar (string, finite number, boolean or null). */
export interface OutputValueSpec extends OutputFieldRules {
  readonly fields?: undefined;
  readonly items?: undefined;
}

export interface OutputObjectSpec extends OutputFieldRules {
  readonly fields: Readonly<Record<string, OutputSpec>>;
  readonly items?: undefined;
}

export interface OutputArraySpec extends OutputFieldRules {
  readonly items: OutputSpec;
  readonly fields?: undefined;
}

export type OutputSpec = true | OutputValueSpec | OutputObjectSpec | OutputArraySpec;

/** The projected shape. Every field is optional: absent, inherited, accessor and mismatched values are omitted. */
export type ProjectedOutput<Spec> =
  Spec extends { readonly fields: infer Fields }
    ? { -readonly [Key in keyof Fields]?: ProjectedOutput<Fields[Key]> } | null
    : Spec extends { readonly items: infer Item }
      ? ProjectedOutput<Item>[] | null
      : string | number | boolean | null;

export interface OutputProjectionOptions {
  /** Deepest specification nesting accepted. Defaults to 32. */
  maxDepth?: number;
  /** Most values visited in one projection, including array holes and the recipient's roles. Defaults to 200,000. */
  maxNodes?: number;
  /** Most UTF-16 code units across projected strings and keys. Defaults to 16,777,216. */
  maxChars?: number;
  /** `omit` (default) drops BigInt values; `string` emits their decimal string. */
  bigint?: 'omit' | 'string';
}

export class OutputProjectionError extends Error {
  constructor(reason: 'nodes' | 'chars');
  readonly reason: 'nodes' | 'chars';
}

/**
 * Creates a projection that copies only the declared own data fields of a structured result.
 * Output objects and arrays are plain. When `Object.prototype` or `Array.prototype` carries a `toJSON`
 * as a call starts, each one of that call also gets an own, non-enumerable `toJSON` set to `undefined`,
 * which `JSON.stringify` skips, so the inherited one cannot change their JSON. A `toJSON` added later,
 * before the result is serialized, is not shadowed.
 */
export function createOutputProjection<const Spec extends OutputSpec>(
  spec: Spec,
  options?: OutputProjectionOptions,
): (value: unknown, context?: { readonly recipient?: unknown }) => ProjectedOutput<Spec> | undefined;
