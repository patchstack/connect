// Patchstack runtime guard for SvelteKit — server hook. Managed by `patchstack-connect protect`.
// Runs the request-phase WAF (+ egress SSRF) and screens the response body/headers for every request.
// If you already have a `handle`, compose them with `sequence()` from "@sveltejs/kit/hooks".
import { createProtection, sentinelAnswer, VERIFY_HEADER } from "@patchstack/connect/protect";
import fallbackRules from "./patchstack.rules.json";

const PS_SITE_UUID = "__PATCHSTACK_SITE_UUID__";
// Read only behind a `typeof process` check: declared here so the hook compiles in an app without Node's types.
declare const process: { env: Record<string, string | undefined> } | undefined;

/**
 * One protection policy, memoized on the IN-FLIGHT promise rather than the resolved value.
 *
 * A cold start takes several concurrent requests. Caching only the finished value lets each of them see an
 * empty cache and start its own build — several rule fetches, several refresh loops, and several policies
 * where the app is meant to have one. Holding the promise means the first request starts it and the rest
 * await the same one. A failed build is not cached, so the next request retries rather than inheriting one
 * bad boot for the life of the process.
 */
let _protection: Promise<Awaited<ReturnType<typeof createProtection>>> | undefined;
async function getProtection() {
  if (!_protection) {
    _protection = buildProtection().catch((err) => {
      _protection = undefined; // don't cache a failed boot
      throw err;
    });
  }

  return _protection;
}

async function buildProtection() {
  const mode = (typeof process === "undefined" ? undefined : process.env["PATCHSTACK_MODE"]) === "dry-run" ? "dry-run" : "block";
  const token = (typeof process === "undefined" ? undefined : process.env["PATCHSTACK_WAF_TOKEN"]);
  const siteUuid = PS_SITE_UUID.startsWith("__") ? (typeof process === "undefined" ? undefined : process.env["PATCHSTACK_SITE_UUID"]) : PS_SITE_UUID;
  const refreshMs = (typeof process === "undefined" ? undefined : process.env["PATCHSTACK_ENVIRONMENT"]) === "sandbox" ? 15000 : 300000;
  // The dependency manifest is reported at install and build time; re-posting it from every worker on every
  // rule refresh would repeat the same report, so a refresh fetches rules only.
  const common = { mode, egress: true, refreshMs, reportManifest: false } as const;
  return createProtection(
    siteUuid
      ? { ...common, siteUuid, rules: fallbackRules as never, cacheDir: ".patchstack" }
      : token
        ? { ...common, token, cacheDir: ".patchstack" }
        : { ...common, rules: fallbackRules as never },
  );
}


// A protection that could not be built must not become an app that cannot answer. Each seam below asks
// for one, steps aside when it cannot have one, and leaves the app to carry on unscreened.
// `getProtection` clears its slot on a failed build, so the next request builds again — one bad start
// does not switch protection off for the life of the process.
//
// Only the FIRST failure is reported: enough to know the guard is not screening, without a line per
// request. A later failure is not reported, including one with a different cause.
let psUnavailable = false;
function psStepAside(err: unknown) {
  if (!psUnavailable) {
    psUnavailable = true;
    console.warn(
      "[patchstack] protection is unavailable; traffic may pass through unscreened until a later attempt succeeds. Reported once per process. Cause: " +
        (err instanceof Error ? err.message : String(err)),
    );
  }

  return null;
}
// #region patchstack-sveltekit (managed by patchstack-connect protect — do not edit)
// Typed loosely, not as SvelteKit's `Handle` (which SvelteKit 3 no longer exports from "@sveltejs/kit"), so it
// compiles under every version and still composes with `sequence()`.
export const handle = async <Event extends { request: Request }>({ event, resolve }: {
  event: Event;
  resolve: (event: Event) => Response | Promise<Response>;
}): Promise<Response> => {
  // The answer to `protect --check --runtime`, which proves a request reaches this hook.
  const answered = await sentinelAnswer(event.request.headers.get(VERIFY_HEADER));
  if (answered) return new Response(answered, { headers: { "content-type": "text/plain" } });
  const protection = await getProtection().catch(psStepAside);
  if (!protection) return resolve(event);
  const blocked = await protection.fetchGuard()(event.request);
  if (blocked) return blocked; // 403 — blocked before it reaches your route
  // Response rules can be scoped to a route or a method, and the engine can only apply that scope if it is
  // given the request the response belongs to. Passed through here for that reason: without it a scoped
  // response rule is delivered, counted as protection, and never matches anything.
  // The route runs as a probe request: a probe rule that blocks inside it answers 403.
  return protection.screenResponse(await protection.probeRequest(event.request, () => resolve(event)), event.request);
};
// #endregion patchstack-sveltekit
