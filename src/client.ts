import {
  PatchstackError,
  type BuildMarker,
  type Config,
  type ManifestClaimOutcome,
  type StoreManifestResponse,
  type Environment,
} from './types.js';
import type { WirePayload } from './normalize.js';
import { detectHostingPlatform } from './hosting.js';
import { connectHeaders, markRunLogged, reportTrigger } from './report-context.js';
export { connectHeaders, setRunCommand } from './report-context.js';
import { computeManifestChecksum } from './checksum.js';
import { pulseFetch } from './pulse-token.js';
import { canonicalBuildId } from './build-id.js';
import type { EnvLike } from './stack.js';
import { readBoundedJson, readBoundedText } from './bounded-response.js';
import {
  assertConnectableEndpoint,
  isCanonicalUuid,
  isCredential,
  isHeaderValue,
  safeDisplayString,
  safeRemoteUrl,
} from './endpoint-policy.js';

export const DEFAULT_ENDPOINT = 'https://api.patchstack.com/monitor/pulse/manifest';
export const DEFAULT_TIMEOUT_MS = 30_000;

/** The request header a claim token travels in. A header rather than a body field: the body is what `--dry-run` prints. */
export const CLAIM_TOKEN_HEADER = 'X-Patchstack-Claim-Token';

/** The claim-token header for a manifest push, or `{}` when none is configured. */
export function claimTokenHeader(config: Config): Record<string, string> {
  return config.endpointTrusted !== false && isHeaderValue(config.claimToken)
    ? { [CLAIM_TOKEN_HEADER]: config.claimToken }
    : {};
}

/** Whether this run holds the site's credential. An existing site refuses every write without it. */
export function hasSiteCredential(config: Config): boolean {
  return typeof config.pulseAuth === 'string' && config.pulseAuth.length > 0;
}

export interface ClaimOutcome {
  connected: boolean;
  /** One line saying what happened. */
  summary: string;
  /** Where the connected project lives in the dashboard, when Patchstack said. */
  dashboardUrl: string | null;
  /** What to do when the token did not connect the project. */
  hint: string[];
}

/**
 * What to tell the person about the claim token they passed, once Patchstack has answered.
 *
 * Null when no token was configured: nothing was asked, so there is nothing to report. Every other
 * case says something — including a server that did not answer the question at all — so a token that
 * did not connect the project is never mistaken for one that did.
 */
export function claimOutcome(claim: ManifestClaimOutcome | undefined, config: Config): ClaimOutcome | null {
  if (typeof config.claimToken !== 'string' || config.claimToken === '') return null;

  if (claim?.state === 'claimed' || claim?.state === 'owned-by-you') {
    return {
      connected: true,
      summary:
        claim.state === 'claimed'
          ? 'Connected to your Patchstack account'
          : 'This project is already connected to your Patchstack account',
      dashboardUrl: safeRemoteUrl(claim.dashboard_url),
      hint: [],
    };
  }

  const why = claimFailureReason(claim);
  return {
    connected: false,
    summary: `Not connected to your account: ${why}`,
    dashboardUrl: null,
    hint: ['Open the dashboard link below to connect it, or copy a fresh prompt from the dashboard.'],
  };
}

/** Why a claim token did not connect the project, in the person's terms. */
export function claimFailureReason(claim: ManifestClaimOutcome | undefined): string {
  if (claim === undefined) return 'Patchstack did not act on the claim token';
  if (claim.state === 'owned-by-other') return 'this project belongs to a different Patchstack account';
  return claim.reason === 'expired' ? 'the claim token has expired' : 'Patchstack did not recognise the claim token';
}

export function buildEndpointUrl(base: string, siteUuid?: string | null): string {
  const trimmed = base.replace(/\/$/, '');
  return siteUuid !== undefined && siteUuid !== null && siteUuid.length > 0
    ? `${trimmed}/${encodeURIComponent(siteUuid)}`
    : trimmed;
}

/**
 * Whether a missing or refused key is restored with `login` rather than set as PATCHSTACK_API_KEY.
 *
 * True in a hosted builder's project. The person there has never been shown the key, so they have
 * nothing to paste into the builder's secrets, and the builder's workspace may not keep the git-ignored
 * file the key lives in. A deploy platform that identified itself is the exception, even for a project a
 * builder generated: its own environment is where the key belongs. A builder that is itself the platform,
 * as Replit is, still counts as the builder (see inHostedBuilder in go-live.ts).
 */
export function restoresKeyWithLogin(config: Config): boolean {
  if (config.inHostedBuilder === true) return true;
  return typeof config.hostedBuilder === 'string' && config.environmentSource !== 'platform';
}

/**
 * What restores a builder workspace's key. `login` replaces the key, which also retires the read-only
 * credential the published app carries; `scan` writes the new one into the guard's rules file, and only a
 * publish takes it to the live app.
 */
const BUILDER_LOGIN_STEPS =
  "In the builder's workspace, run npx @patchstack/connect login: the person approves one link, and a new key " +
  'is saved there. Do not ask the person for a key; they have never been shown one. Then run scan, and publish ' +
  'again so the live site keeps getting new protection rules.';

/**
 * What a refusal means, in terms someone can act on.
 *
 * Every Patchstack for JavaScript route that addresses an existing site requires a credential, so a rejection is now the
 * most likely failure a misconfigured project hits — and the three causes have three different fixes.
 * Reporting them as `Patchstack returned 401` names none of them, and this output is frequently read by
 * an AI agent that has no other way to find out what to do next.
 *
 * The distinction 401 cannot make on its own is whether we HELD a credential. Having none is a setup
 * step that was never run; having one rejected is a credential that has expired, been revoked, or whose
 * site no longer exists. A 403 is different again: the credential is valid and simply is not for this
 * site, which usually means a `.patchstackrc.json` carrying someone else's UUID.
 *
 * @returns the message, or null when the status is not an authentication failure
 */
export function authFailureMessage(status: number, config: Config): string | null {
  const hasCredential = typeof config.pulseAuth === 'string' && config.pulseAuth.length > 0;
  const builder = restoresKeyWithLogin(config);

  if (status === 401 && !hasCredential) {
    return builder
      ? `Patchstack needs this project's API key, and none is set here. ${BUILDER_LOGIN_STEPS}`
      : "Patchstack needs this project's API key, and none is set here. Run npx @patchstack/connect login, or set PATCHSTACK_API_KEY.";
  }
  if (status === 401) {
    return builder
      ? "Patchstack did not accept this project's API key. If PATCHSTACK_API_KEY is set in the builder's workspace, " +
          `remove it first: it overrides the key login saves. ${BUILDER_LOGIN_STEPS}`
      : "Patchstack did not accept this project's API key: it may have expired or been revoked, or the project may no longer exist. Run npx @patchstack/connect login to get a new one.";
  }
  if (status === 403) {
    return 'This API key belongs to a different project. Check that siteUuid in .patchstackrc.json is the project the key was made for.';
  }

  return null;
}

/**
 * What a copy of the app is told when its website was re-connected from another copy. The old site ID is
 * named because a runtime guard keeps the one it was written with: `protect` does not overwrite it.
 */
export function reconnectedElsewhereLines(siteUuid: string): string[] {
  return [
    'This website was re-connected from another copy of the app, so this copy no longer reports.',
    'If you still deploy this copy, connect it as its own website: remove "siteUuid" from .patchstackrc.json, ' +
      'delete .patchstackrc.local.json, then run npx @patchstack/connect setup. If the connect page offers to ' +
      're-connect, choose "Connect it as a new website".',
    `Then replace ${siteUuid} with the new siteUuid wherever it is still written (such as patchstack/guard.js), ` +
      'update PATCHSTACK_SITE_UUID and PATCHSTACK_API_KEY wherever you set them, and publish again.',
    'If this is the same app, use the .patchstackrc.json of the re-connected copy instead, then run npx @patchstack/connect login.',
  ];
}

export function reconnectedElsewhereMessage(config: Config): string {
  return reconnectedElsewhereLines(config.siteUuid ?? '').join(' ');
}

/**
 * Whether a 401 is down to the website having been re-connected from another copy. A refused key cannot
 * say so, so the public site lookup is asked.
 */
async function reconnectedElsewhere(status: number, config: Config): Promise<boolean> {
  return status === 401 && (await fetchSiteStatus(config)) === 'reconnected';
}

/** Where a site's own credential reads when its app last fetched rules, beside the rules endpoint. */
export function buildSyncStatusUrl(manifestEndpoint: string, siteUuid: string): string {
  const url = new URL(buildRulesUrl(manifestEndpoint, siteUuid));
  url.pathname = url.pathname.replace(/\/rules\/([^/]+)$/, '/sync-status/$1');
  return url.toString();
}

/** Where a site's own key reads the packages Patchstack found vulnerable, beside the rules endpoint. */
export function buildFindingsUrl(manifestEndpoint: string, siteUuid: string): string {
  const url = new URL(buildRulesUrl(manifestEndpoint, siteUuid));
  url.pathname = url.pathname.replace(/\/rules\/([^/]+)$/, '/findings/$1');
  return url.toString();
}

/** Build the live Patchstack for JavaScript rules URL corresponding to a manifest endpoint override. */
export function buildRulesUrl(manifestEndpoint: string, siteUuid: string): string {
  const url = new URL(manifestEndpoint);
  const path = url.pathname.replace(/\/$/, '');
  url.pathname = path.endsWith('/manifest')
    ? `${path.slice(0, -'/manifest'.length)}/rules/${encodeURIComponent(siteUuid)}`
    : `/monitor/pulse/rules/${encodeURIComponent(siteUuid)}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

/**
 * Build the claim URL for a site. The claim page lives on the same origin as
 * the API endpoint, at `/monitor/claim?site=<uuid>`. Using the API endpoint's
 * origin (rather than a hard-coded https://api.patchstack.com) means staging,
 * ngrok tunnels and local dev environments all produce a claim URL on the same
 * host Connect is already talking to.
 */
export function buildClaimUrl(endpoint: string, siteUuid: string): string {
  const origin = new URL(endpoint).origin;
  return `${origin}/monitor/claim?site=${encodeURIComponent(siteUuid)}`;
}

/**
 * Build the public widget-settings URL for a site. Like the claim URL, it
 * lives on the API endpoint's origin, at `/monitor/widget/settings/<uuid>`.
 */
export function buildSettingsUrl(endpoint: string, siteUuid: string): string {
  const origin = new URL(endpoint).origin;
  return `${origin}/monitor/widget/settings/${encodeURIComponent(siteUuid)}`;
}

/** Build the package-removed signal URL corresponding to a manifest endpoint override. */
export function buildPackageRemovedUrl(manifestEndpoint: string, siteUuid: string): string {
  const url = new URL(manifestEndpoint);
  const path = url.pathname.replace(/\/$/, '');
  url.pathname = path.endsWith('/manifest')
    ? `${path.slice(0, -'/manifest'.length)}/package-removed/${encodeURIComponent(siteUuid)}`
    : `/monitor/pulse/package-removed/${encodeURIComponent(siteUuid)}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

/** Build the input-map ingest URL corresponding to a manifest endpoint override. */
export function buildInputMapUrl(manifestEndpoint: string, siteUuid: string): string {
  const url = new URL(manifestEndpoint);
  const path = url.pathname.replace(/\/$/, '');
  url.pathname = path.endsWith('/manifest')
    ? `${path.slice(0, -'/manifest'.length)}/input-map/${encodeURIComponent(siteUuid)}`
    : `/monitor/pulse/input-map/${encodeURIComponent(siteUuid)}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

/** The rules-reader URL beside a manifest endpoint override. */
export function buildRulesReaderUrl(manifestEndpoint: string, siteUuid: string): string {
  const url = new URL(manifestEndpoint);
  const path = url.pathname.replace(/\/$/, '');
  url.pathname = path.endsWith('/manifest')
    ? `${path.slice(0, -'/manifest'.length)}/rules-reader/${encodeURIComponent(siteUuid)}`
    : `/monitor/pulse/rules-reader/${encodeURIComponent(siteUuid)}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

/** A rules-reader credential exactly as Patchstack issues it: `rr_` and 48 hex digits, a dash, the client id. */
export const RULES_READER = /^rr_[0-9a-f]{48}-\d+$/;

/**
 * The site's read-only rules credential, asked for with the site's own credential.
 *
 * It can fetch this site's rules and nothing else, and it is the same on every call. A hosted builder's
 * workspace ships it with the app, so a published app without the site credential can still fetch its
 * rules. Null when there is no credential to ask with, or Patchstack did not issue one.
 */
export async function fetchRulesReader(config: Config): Promise<string | null> {
  if (config.siteUuid === null || !hasSiteCredential(config)) return null;
  try {
    const response = await pulseFetch(config, buildRulesReaderUrl(config.endpoint, config.siteUuid), {
      method: 'POST',
      headers: { Accept: 'application/json', ...connectHeaders() },
      signal: AbortSignal.timeout(Math.min(config.timeoutMs, 10_000)),
    });
    if (!response.ok) return null;
    const credential = ((await readBoundedJson(response)) as { credential?: unknown } | null)?.credential;
    return typeof credential === 'string' && RULES_READER.test(credential) ? credential : null;
  } catch {
    return null;
  }
}

/**
 * Outcome of uploading an attack-surface map. `unchanged` is a first-class result, not a failure: most
 * builds do not change the surface, and the server keeps one revision per distinct surface rather than
 * one per deploy. `skipped` covers the cases where there is nothing to send or nowhere to send it.
 */
export type InputMapUploadOutcome =
  | { result: 'stored'; revision: number }
  | { result: 'unchanged'; revision: number }
  | { result: 'skipped'; message: string }
  | { result: 'failed'; message: string };

/**
 * Upload an attack-surface map for this site.
 *
 * Fail-open by construction: every failure path returns a result rather than throwing, because this runs
 * during someone's build and a Patchstack outage must never break it. The caller decides what to print.
 */
/**
 * Which build a map was produced for, sent beside it rather than in it.
 *
 * `manifestChecksum` is the checksum `scan` reports for the same project's package list — the value the
 * manifest push carries and the guard's rules file records — so a reader can tell a map of this build
 * from one of an earlier build. `generatedAt` is when the analysis ran, as an ISO 8601 UTC timestamp, so a
 * reader can tell how old the map is when it arrives later than it was made.
 *
 * Both travel as request headers because the map document's content is its identity: the same source has
 * to produce the same document, and a timestamp inside it would make every build a new map.
 */
export interface InputMapBinding {
  manifestChecksum: string | null;
  generatedAt: string;
}

const MANIFEST_CHECKSUM = /^[0-9a-f]{12}$/;
const GENERATED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function bindingHeaders(binding: InputMapBinding | undefined): Record<string, string> {
  if (binding === undefined) return {};
  return {
    ...(binding.manifestChecksum !== null && MANIFEST_CHECKSUM.test(binding.manifestChecksum)
      ? { 'X-Patchstack-Manifest-Checksum': binding.manifestChecksum }
      : {}),
    ...(GENERATED_AT.test(binding.generatedAt) ? { 'X-Patchstack-Map-Generated-At': binding.generatedAt } : {}),
  };
}

export async function postInputMap(
  config: Config,
  map: { version: number; endpoints: unknown[] },
  buildId?: string | null,
  binding?: InputMapBinding,
): Promise<InputMapUploadOutcome> {
  if (config.siteUuid === null) {
    return { result: 'skipped', message: 'No site UUID configured — run `patchstack-connect scan` first.' };
  }
  // The route refuses a map without the site's credential, so none is sent. A project copy that holds
  // the key (setup, or the development sync) uploads the same map under the same identity.
  if (!hasSiteCredential(config)) {
    const message = restoresKeyWithLogin(config)
      ? 'this build has no API key, which is optional, so it did not send it. The workspace sends it with its key; if this is the workspace, run npx @patchstack/connect login to restore the key.'
      : 'this build has no API key, which is optional, so it did not send it. The copy of the project that has the key sends it, or set PATCHSTACK_API_KEY here.';
    return { result: 'skipped', message };
  }

  const url = buildInputMapUrl(config.endpoint, config.siteUuid);
  let answered: number | undefined;
  try {
    const canonical = canonicalBuildId(buildId);
    const response = await pulseFetch(config, url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...connectHeaders(),
        // Which build this map describes, labelled as `scan` labels its manifest. A header rather than a map
        // field, so the map's content and build identity stay exactly as they were. The server only weighs a
        // map against the production manifest when production reported it.
        ...(config.environment !== undefined ? { 'X-Patchstack-Environment': config.environment } : {}),
        ...bindingHeaders(binding),
      },
      // `build_id` is additive to the v3 document: a reader that ignores it behaves exactly as before.
      // It is the digest of the policy map carrying these coordinates, so the server can serve a rule pinned
      // to one of them as enforceable only to a guard carrying that same map. Omitted entirely when this
      // run could not bind the map into a pre-bundle guard — an absent field is a question the server
      // answers by withholding enforceability, which is the safe direction.
      body: JSON.stringify(canonical === null ? map : { ...map, build_id: canonical }),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    answered = response.status;
    markRunLogged();
    if (response.status === 404) {
      return { result: 'failed', message: 'Site not found — the configured site UUID is unknown to Patchstack.' };
    }
    if (response.status === 422) {
      // The server implements a different map schema than this client emits. Say so plainly: it means
      // one side is out of date, and guessing at compatibility is how a consumer misreads a document.
      return { result: 'failed', message: `Patchstack does not accept this map schema (version ${map.version}). Update @patchstack/connect.` };
    }
    if (await reconnectedElsewhere(response.status, config)) {
      return { result: 'failed', message: reconnectedElsewhereMessage(config) };
    }
    const refused = authFailureMessage(response.status, config);
    if (refused !== null) {
      return { result: 'failed', message: refused };
    }
    if (!response.ok) {
      return { result: 'failed', message: `Patchstack returned ${response.status}.` };
    }
    const body = (await readBoundedJson(response)) as { result?: string; revision?: number };
    // The revision is part of the contract, not decoration: "stored, revision 0" is not a state the server
    // can be in, so accepting it would report a successful upload that cannot be pointed at afterwards.
    const revision = Number(body.revision);
    if ((body.result === 'stored' || body.result === 'unchanged') && Number.isInteger(revision) && revision > 0) {
      return { result: body.result, revision };
    }
    return { result: 'failed', message: noAnswerMessage(response.status) };
  } catch (err) {
    if (err instanceof PatchstackError) return { result: 'failed', message: err.message };
    return { result: 'failed', message: answered === undefined ? `Could not reach Patchstack at ${url}.` : noAnswerMessage(answered) };
  }
}

/**
 * Why a request to Patchstack gave nothing usable. `status` is the HTTP status of the answer, and is
 * absent when nothing answered: only then is the network worth checking.
 */
export function noAnswerMessage(status?: number): string {
  if (status === undefined) return 'Could not reach Patchstack. Check your connection and try again.';
  if (status === 429 || status >= 500) return 'Patchstack could not handle the request right now. Try again in a few minutes.';
  return 'Patchstack answered, but not in a way this version of Connect understands. Try again later or update Connect.';
}

/**
 * Outcome of the package-removed signal. 'deleted' — the site was unclaimed
 * and its record was removed; 'flagged' — the site is claimed, so it was only
 * marked for its owner to confirm removal in the dashboard; 'gone' — the
 * record no longer existed; 'failed' — Patchstack could not be reached or
 * returned an unexpected response.
 */
export interface PackageRemovedOutcome {
  result: 'deleted' | 'flagged' | 'gone' | 'failed';
  message: string | null;
}

/**
 * Tell Patchstack the @patchstack/connect package is being uninstalled from
 * this project. The site UUID is the only credential, so the server deletes
 * only unclaimed (anonymous) sites; claimed sites are merely flagged for
 * their owner. Never throws — an unreachable server must not block the local
 * uninstall.
 */
export async function postPackageRemoved(config: Config): Promise<PackageRemovedOutcome> {
  if (config.siteUuid === null) {
    return { result: 'failed', message: 'No site UUID configured.' };
  }

  const url = buildPackageRemovedUrl(config.endpoint, config.siteUuid);
  let answered: number | undefined;
  try {
    const response = await pulseFetch(config, url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        ...connectHeaders(),
      },
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    answered = response.status;
    if (response.status === 404) {
      return { result: 'gone', message: null };
    }
    // A site that has been deleted answers 401 here, not 404: this route resolves the site FROM the
    // credential, so once the site record is gone the credential resolves to nothing. Reporting that as
    // an auth failure would tell someone to re-run `login` over a site that no longer exists, so the
    // question is put to the endpoint that can still answer it — widget settings, which needs no
    // credential and 404s for a removed site.
    if (response.status === 401 && ['removed', 'reconnected'].includes(await fetchSiteStatus(config))) {
      return { result: 'gone', message: null };
    }
    const refused = authFailureMessage(response.status, config);
    if (refused !== null) {
      return { result: 'failed', message: refused };
    }
    if (!response.ok) {
      return { result: 'failed', message: `Patchstack returned ${response.status}.` };
    }
    const body = (await readBoundedJson(response)) as { status?: string; message?: unknown };
    if (body.status === 'deleted' || body.status === 'flagged') {
      return { result: body.status, message: safeDisplayString(body.message) };
    }
    return { result: 'failed', message: noAnswerMessage(response.status) };
  } catch (err) {
    if (err instanceof PatchstackError) return { result: 'failed', message: err.message };
    return { result: 'failed', message: answered === undefined ? `Could not reach Patchstack at ${url}.` : noAnswerMessage(answered) };
  }
}

/**
 * Whether the site record still exists on Patchstack's side. Removing a site
 * (dashboard delete or the widget's uninstall flow) only deletes the remote
 * record — the local integration files stay in the project — so this is the
 * signal that distinguishes "removed from Patchstack" from "still active".
 */
export type SiteStatus = 'active' | 'removed' | 'reconnected' | 'unknown';

/**
 * Check the remote site status via the public widget-settings endpoint:
 * 200 means the site record exists, 404 means it was removed, and a 404 whose
 * body says `reason: "reconnected"` means the website lives on under another
 * copy of the app. Any other
 * response or a network failure is 'unknown' — never throws. The endpoint's
 * 200 responses are cacheable for an hour, so a cache-busting query param
 * keeps intermediaries from reporting a just-removed site as active.
 */
export async function fetchSiteStatus(config: Config): Promise<SiteStatus> {
  if (config.siteUuid === null) return 'unknown';

  const url = new URL(buildSettingsUrl(config.endpoint, config.siteUuid));
  url.searchParams.set('t', Date.now().toString());

  try {
    assertConnectableEndpoint(config, url.toString());
    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-cache',
        ...connectHeaders(),
      },
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    if (response.status === 404) {
      const body = (await readBoundedJson(response).catch(() => null)) as { reason?: unknown } | null;
      return body?.reason === 'reconnected' ? 'reconnected' : 'removed';
    }
    if (response.ok) return 'active';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Whether the site has an owner on Patchstack, or `unknown` when that could not be learned. */
export type ClaimState = 'claimed' | 'unclaimed' | 'unknown';

/**
 * Ask the public claim page whether this site has an owner yet.
 *
 * The same lookup the claim link's page makes before it renders: `claimable` means nobody owns the
 * site, and either owned state means somebody does. It sends no credential and nothing about the
 * project — the site UUID in the query is the whole request. Any other answer, a non-2xx response or
 * a network failure is `unknown`; never throws.
 */
export async function fetchClaimState(config: Config): Promise<ClaimState> {
  return (await fetchClaimPreview(config)).state;
}

/**
 * What Patchstack found in this site's packages, as aggregate counts. The claim page publishes only
 * counts, never package names, because anyone holding the public site UUID can ask for it.
 */
export interface PackageSummary {
  /** Packages with at least one known vulnerability. */
  vulnerable: number;
  outdated: number;
  total: number;
  /** Patchstack's priority of each vulnerable package: high is highly exploitable, medium exploitable, low no impact. */
  severity: { high: number; medium: number; low: number; unknown: number };
  /**
   * Vulnerabilities by the same priority, counted as the dashboard counts them: one package can have
   * several. Absent when the API does not send them; the per-package counts stand in then.
   */
  priority?: PriorityTotals;
  /**
   * False when Patchstack could not finish checking the packages for vulnerabilities, so the counts
   * above are not a result: zero then means "not checked", never "nothing found". An API that does
   * not say is read as having checked.
   */
  checkComplete: boolean;
}

export interface PriorityTotals {
  highlyExploitable: number;
  exploitable: number;
  noImpact: number;
  /** In packages only build and development tools use; not part of the three counts above. */
  buildToolsOnly: number;
}

export interface ClaimPreview {
  state: ClaimState;
  /** Present only for a site nobody owns yet; the claim page says nothing about an owned site. */
  summary: PackageSummary | null;
  /** On `unknown`, the HTTP status of the answer that could not be used; absent when nothing answered. */
  status?: number;
}

/** The claim state plus the package summary the same public lookup returns for an unclaimed site. */
export async function fetchClaimPreview(config: Config): Promise<ClaimPreview> {
  const unknown: ClaimPreview = { state: 'unknown', summary: null };
  if (config.siteUuid === null) return unknown;

  const url = new URL('/monitor/claim/preview', new URL(config.endpoint).origin);
  url.searchParams.set('site', config.siteUuid);

  let status: number | undefined;
  try {
    assertConnectableEndpoint(config, url.toString());
    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-cache',
        ...connectHeaders(),
        // Whether this run holds the site's key, never the key itself. A run without one sends nothing
        // else, so this check is the only request its activity log can show.
        'X-Patchstack-Key': hasSiteCredential(config) ? 'present' : 'none',
      },
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    status = response.status;
    // The activity log records this check only for a run without the key that is not a build.
    if (!hasSiteCredential(config) && reportTrigger() !== 'build') markRunLogged();
    if (!response.ok) return { ...unknown, status };
    const body = (await readBoundedJson(response)) as { state?: unknown; package_summary?: unknown } | null;
    if (body?.state === 'claimable') return { state: 'unclaimed', summary: readPackageSummary(body.package_summary) };
    if (body?.state === 'owned-by-other' || body?.state === 'owned-by-you') return { state: 'claimed', summary: null };
    return { ...unknown, status };
  } catch {
    return { ...unknown, status };
  }
}

const count = (raw: unknown): number | null =>
  typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : null;

/** The dashboard's counts, only when all four are there. */
function readPriorityTotals(value: unknown): PriorityTotals | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const highlyExploitable = count(raw.highly_exploitable);
  const exploitable = count(raw.exploitable);
  const noImpact = count(raw.no_impact);
  const buildToolsOnly = count(raw.build_tools_only);
  if (highlyExploitable === null || exploitable === null || noImpact === null || buildToolsOnly === null) return null;
  return { highlyExploitable, exploitable, noImpact, buildToolsOnly };
}

/** A summary only when every count is a non-negative integer; anything else is no summary at all. */
function readPackageSummary(value: unknown): PackageSummary | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const severity = (typeof raw.severity === 'object' && raw.severity !== null ? raw.severity : {}) as Record<string, unknown>;
  const fields = {
    vulnerable: count(raw.vulnerable),
    outdated: count(raw.outdated),
    total: count(raw.total),
    high: count(severity.high),
    medium: count(severity.medium),
    low: count(severity.low),
    unknown: count(severity.unknown),
  };
  if (Object.values(fields).some((field) => field === null)) return null;
  const priority = readPriorityTotals(raw.priority_totals);
  return {
    vulnerable: fields.vulnerable!,
    outdated: fields.outdated!,
    total: fields.total!,
    severity: { high: fields.high!, medium: fields.medium!, low: fields.low!, unknown: fields.unknown! },
    ...(priority !== null ? { priority } : {}),
    checkComplete: raw.vulnerability_check_complete !== false,
  };
}

/** One vulnerable package at one installed version, and what fixes it. */
export interface VulnerablePackage {
  name: string;
  /** Null when only the live build still installs an affected version. */
  version: string | null;
  priority: 'highly_exploitable' | 'exploitable' | 'no_impact';
  vulnerabilities: number;
  /** The version that fixes every vulnerability that has a fix; null when none has. */
  fixedIn: string | null;
  /** How many of the vulnerabilities have no fix yet. */
  withoutFix: number;
  /** How many of the vulnerabilities Patchstack blocks attacks on. */
  mitigated: number;
  buildToolsOnly: boolean;
}

export interface SiteFindings {
  /** Vulnerable package versions Patchstack knows of, which can be more than it lists. */
  packagesTotal: number;
  packages: VulnerablePackage[];
  /** Packages Patchstack counts as vulnerable, which can be known before the packages can be listed. */
  vulnerable: number;
  total: number;
  outdated: number;
  priority: PriorityTotals | null;
  checkComplete: boolean;
}

/** What `fetchSiteFindings` learned. `status` is the HTTP status of an unusable answer, absent when nothing answered. */
export type SiteFindingsResult =
  | { state: 'found'; findings: SiteFindings }
  | { state: 'refused' }
  | { state: 'failed'; status?: number };

/**
 * The vulnerable packages of a connected site, by name, with the version that fixes each. Sent with the
 * site's own key: a copy of the project without one has no way to read them. Never throws.
 */
export async function fetchSiteFindings(config: Config): Promise<SiteFindingsResult> {
  if (config.siteUuid === null) return { state: 'failed' };
  let status: number | undefined;
  try {
    const response = await pulseFetch(config, buildFindingsUrl(config.endpoint, config.siteUuid), {
      method: 'GET',
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache', ...connectHeaders() },
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    status = response.status;
    if (status === 401 || status === 403) return { state: 'refused' };
    if (!response.ok) return { state: 'failed', status };
    const findings = readSiteFindings(await readBoundedJson(response));
    return findings !== null ? { state: 'found', findings } : { state: 'failed', status };
  } catch {
    return { state: 'failed', ...(status !== undefined ? { status } : {}) };
  }
}

// Printed to a terminal and read by assistants, so a name or version is only ever the characters npm allows.
const PACKAGE_NAME = /^(?:@[\w.~-]+\/)?[\w.~-]{1,214}$/;
const PACKAGE_VERSION = /^[\w.+-]{1,128}$/;

function readSiteFindings(value: unknown): SiteFindings | null {
  if (typeof value !== 'object' || value === null) return null;
  const body = value as Record<string, unknown>;
  const summary = (typeof body.package_summary === 'object' && body.package_summary !== null ? body.package_summary : {}) as Record<string, unknown>;
  const total = count(summary.total);
  const outdated = count(summary.outdated);
  const packagesTotal = count(body.packages_total);
  if (total === null || outdated === null || packagesTotal === null || !Array.isArray(body.packages)) return null;

  return {
    packagesTotal,
    packages: body.packages.map(readVulnerablePackage).filter((entry): entry is VulnerablePackage => entry !== null),
    vulnerable: count(summary.vulnerable) ?? packagesTotal,
    total,
    outdated,
    priority: readPriorityTotals(summary.priority_totals),
    checkComplete: summary.vulnerability_check_complete !== false,
  };
}

function readVulnerablePackage(value: unknown): VulnerablePackage | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const version = (field: unknown): string | null => (typeof field === 'string' && PACKAGE_VERSION.test(field) ? field : null);
  const vulnerabilities = count(raw.vulnerabilities);
  const { name, priority } = raw;
  if (typeof name !== 'string' || !PACKAGE_NAME.test(name) || vulnerabilities === null) return null;
  if (priority !== 'highly_exploitable' && priority !== 'exploitable' && priority !== 'no_impact') return null;
  return {
    name,
    version: version(raw.version),
    priority,
    vulnerabilities,
    fixedIn: version(raw.fixed_in),
    withoutFix: count(raw.without_fix) ?? 0,
    mitigated: count(raw.mitigated) ?? 0,
    buildToolsOnly: raw.build_tools_only === true,
  };
}

/**
 * The whole body of a manifest push.
 *
 * Built here rather than inline at the `fetch` so that `--dry-run` prints the object that would be sent
 * instead of a subset of it: a preview that omits fields is a preview of a different request.
 *
 * `url` and `name` ride along on every push, not only the one that provisions the site. A site created
 * by a scan from a developer machine carries a placeholder address until some later push reports a real
 * one, and that push is a re-scan. Patchstack applies either field only to a site that still lacks it,
 * so a repeated push does not re-point an address or replace a name. Both are omitted when they are not
 * strings, which is what a caller that built its own `Config` without them sends.
 */
export function buildManifestBody(
  config: Config,
  payload: WirePayload,
  env: EnvLike = process.env,
  marker: BuildMarker | null = null,
): Record<string, unknown> {
  // Where this build is running, when it is a deployment. A local machine has no hosting to
  // report, and even if its shell carried a platform's variable that would describe the shell,
  // not the site. Servers that predate the field ignore it.
  const hosting = config.environment === 'local' ? null : detectHostingPlatform(env);

  return {
    ...payload,
    environment: config.environment,
    // What the label rests on, sent with the label itself: a `production` claim decided by an
    // assumption about the project is worth less than one the platform declared, and only the
    // report can say which this was.
    ...(config.environmentSource != null ? { environment_source: config.environmentSource } : {}),
    // Present only on the report from a finished build, which is also what tells the two reports
    // of one build apart.
    ...(marker !== null ? { marker } : {}),
    ...(typeof config.siteUrl === 'string' && config.siteUrl !== '' ? { url: config.siteUrl } : {}),
    ...(typeof config.siteName === 'string' && config.siteName !== ''
      ? { name: config.siteName }
      : {}),
    ...(hosting !== null && hosting.platform !== null ? { hosting } : {}),
    // Whether an install or a build prompted this report, so the server can attribute a change in
    // the package list to the step that made it. Servers that predate the field ignore it.
    trigger: reportTrigger(env),
  };
}

/**
 * The request fields a validation response names as refused.
 *
 * A validation refusal carries an `errors` object keyed by field name, alongside the human sentence. The
 * keys are the contract; the sentence is for people. Anything not shaped like that names no field.
 */
function validationFields(body: unknown): string[] {
  if (typeof body !== 'object' || body === null) return [];
  const errors = (body as { errors?: unknown }).errors;
  if (typeof errors !== 'object' || errors === null || Array.isArray(errors)) return [];
  return Object.keys(errors);
}

function manifestResponse(body: unknown, provisioning: boolean): StoreManifestResponse | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const value = body as Record<string, unknown>;
  if (typeof value.stored !== 'boolean') return null;

  const uuid = value.uuid === undefined ? undefined : isCanonicalUuid(value.uuid) ? value.uuid : null;
  if (uuid === null || (provisioning && uuid === undefined)) return null;
  if (value.api_key !== undefined && !isCredential(value.api_key)) return null;
  if (
    value.manifest_id !== undefined &&
    (!Number.isInteger(value.manifest_id) || Number(value.manifest_id) <= 0)
  ) return null;

  const claimValue = value.claim;
  let claim: ManifestClaimOutcome | undefined;
  if (claimValue !== undefined) {
    if (typeof claimValue !== 'object' || claimValue === null || Array.isArray(claimValue)) return null;
    const raw = claimValue as Record<string, unknown>;
    if (!['claimed', 'owned-by-you', 'owned-by-other', 'rejected'].includes(String(raw.state))) return null;
    const dashboardUrl = raw.dashboard_url === undefined || raw.dashboard_url === null
      ? null
      : safeRemoteUrl(raw.dashboard_url);
    if (raw.dashboard_url !== undefined && raw.dashboard_url !== null && dashboardUrl === null) return null;
    claim = {
      state: raw.state as ManifestClaimOutcome['state'],
      ...(Number.isInteger(raw.site_id) ? { site_id: Number(raw.site_id) } : {}),
      ...(dashboardUrl !== null ? { dashboard_url: dashboardUrl } : {}),
      ...(raw.reason === 'expired' || raw.reason === 'invalid' ? { reason: raw.reason } : {}),
    };
  }

  const result: StoreManifestResponse = {
    stored: value.stored,
    ...(uuid !== undefined ? { uuid } : {}),
    ...(typeof value.api_key === 'string' ? { api_key: value.api_key } : {}),
    ...(Number.isInteger(value.manifest_id) ? { manifest_id: Number(value.manifest_id) } : {}),
    ...(safeDisplayString(value.checksum, 256) !== null
      ? { checksum: safeDisplayString(value.checksum, 256)! }
      : {}),
    ...(safeDisplayString(value.reason) !== null ? { reason: safeDisplayString(value.reason)! } : {}),
    ...(safeDisplayString(value.message) !== null ? { message: safeDisplayString(value.message)! } : {}),
    ...(safeDisplayString(value.error) !== null ? { error: safeDisplayString(value.error)! } : {}),
    ...(claim !== undefined ? { claim } : {}),
  };
  return result;
}

/**
 * Whether a manifest was refused because the server does not accept the environment label it carried.
 *
 * A Patchstack API that predates the `local` label refuses a local scan on the `environment` field. The
 * scan is still worth reporting; it just has to say `sandbox` to that server, which is the label it does
 * have for "not the live site". Decided on the field the refusal names, never on its wording: a refusal
 * of any other field, or one that names no field, is a real refusal.
 */
export function environmentRejected(err: unknown): boolean {
  return (
    err instanceof PatchstackError &&
    err.code === 'VALIDATION_ERROR' &&
    err.fields.includes('environment')
  );
}

/**
 * Whether a manifest post may be sent again after a timeout.
 *
 * Only a report for a site that already exists. The first post — no site UUID yet — is the one that
 * provisions the site and issues its credential, and it has no idempotency key: the server may have
 * committed before the client gave up, and a second post would provision a second site.
 */
export function canRetryManifestPost(config: Config): boolean {
  return config.siteUuid !== null;
}

export interface ManifestPostResult {
  response: StoreManifestResponse;
  /** The label the report was accepted under — `sandbox` when the server refused `local`. */
  environmentUsed: Environment;
}

/**
 * Post the manifest, falling back from `local` to `sandbox` for a server that does not know `local`.
 *
 * Keeps Connect publishable ahead of the server change: the honest label is tried first, and the
 * older server's nearest label is used only when it refuses, never silently on a server that accepts.
 */
export async function postManifestWithEnvironmentFallback(
  config: Config,
  payload: WirePayload,
  marker: BuildMarker | null = null,
): Promise<ManifestPostResult> {
  try {
    return {
      response: await postManifest(config, payload, marker),
      environmentUsed: config.environment,
    };
  } catch (err) {
    // A run with no key is refused before anything is sent; a production build then names itself instead.
    if (err instanceof PatchstackError && err.code === 'UNAUTHORIZED' && reportsBuildWithoutCredential(config)) {
      return {
        response: await postBuildReport(config, computeManifestChecksum(payload.packages), marker),
        environmentUsed: 'production',
      };
    }
    if (config.environment !== 'local' || !environmentRejected(err)) throw err;
    const fallback: Config = { ...config, environment: 'sandbox' };
    return { response: await postManifest(fallback, payload, marker), environmentUsed: 'sandbox' };
  }
}

/**
 * Whether this build can only name itself: a production build of a registered site, with no credential.
 *
 * That is a hosted builder's publish. It builds from the committed project, and the API key lives in a
 * git-ignored file, so the manifest post would be refused. The build report needs no credential
 * because it cannot say what the app is built from — only that this build was built for production.
 */
export function reportsBuildWithoutCredential(config: Config): boolean {
  return !hasSiteCredential(config) && config.environment === 'production' && config.siteUuid !== null && config.siteUuid !== '';
}

/**
 * Tell Patchstack a command ran, for a run that sent nothing else its activity log records — `summary`,
 * `vulns`, `guide`, or any command in a copy without the key. Sent without a credential: it names the
 * command, what started it, whether the key is present and the exit code, and nothing about the project.
 * Never throws and never delays a command for long: it is a notice, not a report.
 */
export async function postRunNotice(config: Config, exitCode: number): Promise<void> {
  if (config.siteUuid === null || config.siteUuid === '') return;
  try {
    const url = buildRunNoticeUrl(config.endpoint, config.siteUuid);
    assertConnectableEndpoint(config, url);
    await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...connectHeaders(),
        'X-Patchstack-Key': hasSiteCredential(config) ? 'present' : 'none',
      },
      body: JSON.stringify({ exit_code: exitCode }),
      signal: AbortSignal.timeout(Math.min(config.timeoutMs, 5_000)),
    });
  } catch {
    // A notice that cannot be delivered changes nothing about the command it describes.
  }
}

/** The run-notice URL beside a manifest endpoint override. */
export function buildRunNoticeUrl(manifestEndpoint: string, siteUuid: string): string {
  const url = new URL(manifestEndpoint);
  const path = url.pathname.replace(/\/$/, '');
  const id = encodeURIComponent(siteUuid);
  url.pathname = path.endsWith('/manifest') ? `${path.slice(0, -'/manifest'.length)}/run/${id}` : `/monitor/pulse/run/${id}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

/** The build-report URL beside a manifest endpoint override. */
export function buildReportUrl(manifestEndpoint: string, siteUuid: string): string {
  const url = new URL(manifestEndpoint);
  const path = url.pathname.replace(/\/$/, '');
  const id = encodeURIComponent(siteUuid);
  url.pathname = path.endsWith('/manifest')
    ? `${path.slice(0, -'/manifest'.length)}/build/${id}`
    : `/monitor/pulse/build/${id}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

/** The keyless build report's body: the checksum, plus the same trigger a manifest carries. */
export function buildReportBody(
  checksum: string,
  marker: BuildMarker | null,
  env: EnvLike = process.env,
): Record<string, unknown> {
  return {
    checksum,
    environment: 'production',
    ...(marker !== null ? { marker } : {}),
    trigger: reportTrigger(env),
  };
}

/**
 * Tell Patchstack a production build ran, naming it by checksum. Sent without a credential.
 *
 * Patchstack records it against the site's newest scanned package list, whatever the checksum: the
 * build machine installs its own tree, so its checksum need not match the workspace's. A site that was
 * never scanned has no list to record it against, and is refused.
 */
export async function postBuildReport(
  config: Config,
  checksum: string,
  marker: BuildMarker | null = null,
): Promise<StoreManifestResponse> {
  const siteUuid = config.siteUuid ?? '';
  const url = buildReportUrl(config.endpoint, siteUuid);
  assertConnectableEndpoint(config, url);

  const needsKey = authFailureMessage(401, config) ?? 'Set PATCHSTACK_API_KEY where this build runs.';

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...connectHeaders(),
      },
      body: JSON.stringify(buildReportBody(checksum, marker)),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    markRunLogged();
  } catch (cause) {
    throw new PatchstackError(
      isTimeoutError(cause)
        ? `Patchstack request to ${url} timed out after ${config.timeoutMs}ms. Override with PATCHSTACK_TIMEOUT_MS.`
        : `Could not reach Patchstack at ${url}. Check your network connection.`,
      isTimeoutError(cause) ? 'NETWORK_TIMEOUT' : 'NETWORK_ERROR',
      cause,
    );
  }

  let parsed: unknown = null;
  try {
    const text = await readBoundedText(response);
    parsed = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (response.status === 422) {
    throw new PatchstackError(
      safeDisplayString((parsed as { error?: unknown } | null)?.error) ??
        `Patchstack has no package list for this site yet. ${needsKey}`,
      'UNAUTHORIZED',
    );
  }

  // A server without the route answers 404 for it, as it does for an unknown site. Either way the key
  // is what would have let this build report, so that is what is said.
  if (response.status < 200 || response.status >= 300) {
    throw new PatchstackError(needsKey, 'UNAUTHORIZED');
  }

  const result = (parsed as { result?: unknown } | null)?.result;
  return {
    uuid: siteUuid,
    stored: false,
    checksum,
    reason: 'build-reported',
    message:
      result === 'already-reported'
        ? 'Patchstack already knew about this production build'
        : marker === 'stamped'
          ? 'Told Patchstack this build was published. There is no API key here, so the package list was not sent again'
          : 'Told Patchstack this is a production build. There is no API key here, so the package list was not sent again',
  };
}

export async function postManifest(
  config: Config,
  payload: WirePayload,
  marker: BuildMarker | null = null,
): Promise<StoreManifestResponse> {
  const url = buildEndpointUrl(config.endpoint, config.siteUuid);
  const timeoutMs = config.timeoutMs;

  assertConnectableEndpoint(config, url);

  // An existing site accepts a report only with its credential. Without one the answer is already
  // known, so nothing is sent and the caller gets the same refusal.
  if (config.siteUuid !== null && !hasSiteCredential(config)) {
    throw new PatchstackError(authFailureMessage(401, config) ?? 'Patchstack needs this project\'s API key.', 'UNAUTHORIZED');
  }

  let response: Response;
  try {
    // Unauthenticated on the bootstrap POST: there is no credential until this
    // request issues one.
    response = await pulseFetch(config, url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...connectHeaders(),
        ...claimTokenHeader(config),
      },
      body: JSON.stringify(buildManifestBody(config, payload, process.env, marker)),
      signal: AbortSignal.timeout(timeoutMs),
    });
    markRunLogged();
  } catch (cause) {
    if (cause instanceof PatchstackError) throw cause;
    if (isTimeoutError(cause)) {
      throw new PatchstackError(
        `Patchstack request to ${url} timed out after ${timeoutMs}ms. Override with PATCHSTACK_TIMEOUT_MS.`,
        'NETWORK_TIMEOUT',
        cause,
      );
    }
    throw new PatchstackError(
      `Could not reach Patchstack at ${url}. Check your network connection.`,
      'NETWORK_ERROR',
      cause,
    );
  }

  let text = '';
  let parsed: unknown = null;
  try {
    text = await readBoundedText(response);
    parsed = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  const body = manifestResponse(parsed, config.siteUuid === null);

  if (response.status === 404) {
    throw new PatchstackError(
      safeDisplayString((parsed as { error?: unknown } | null)?.error) ?? 'Site not found. Check that your site UUID is correct and that the app is registered as a Patchstack for JavaScript app in your Patchstack dashboard.',
      'SITE_NOT_FOUND',
    );
  }

  if (response.status === 422) {
    const refused = new PatchstackError(
      safeDisplayString((parsed as { message?: unknown } | null)?.message) ?? 'Patchstack rejected the manifest payload (validation failed).',
      'VALIDATION_ERROR',
    );
    refused.fields = validationFields(parsed);
    throw refused;
  }

  if (await reconnectedElsewhere(response.status, config)) {
    throw new PatchstackError(reconnectedElsewhereMessage(config), 'SITE_RECONNECTED');
  }

  const refused = authFailureMessage(response.status, config);
  if (refused !== null) {
    throw new PatchstackError(refused, 'UNAUTHORIZED');
  }

  if (response.status < 200 || response.status >= 300) {
    throw new PatchstackError(
      `Patchstack returned ${response.status}: ${safeDisplayString(text, 200) ?? 'no response details'}`,
      'SERVER_ERROR',
    );
  }

  if (body === null) {
    throw new PatchstackError('Patchstack returned an unexpected response.', 'SERVER_ERROR');
  }

  return body;
}

function isTimeoutError(cause: unknown): boolean {
  if (cause instanceof Error) {
    return cause.name === 'TimeoutError' || cause.name === 'AbortError';
  }
  return false;
}
