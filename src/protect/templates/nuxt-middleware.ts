// Patchstack runtime guard for Nuxt / Nitro — server middleware. Managed by `patchstack-connect protect`.
// Screens requests and native Node responses (+ egress SSRF). Nuxt runs each file in
// `server/middleware/` as independent middleware, so this file coexists with your own.
import { defineEventHandler, getRequestHeader, getRequestURL, readRawBody, setResponseStatus, setResponseHeader } from "h3";
import { createProtection, sentinelAnswer, VERIFY_HEADER } from "@patchstack/connect/protect";
import fallbackRules from "./patchstack.rules.json";

const PS_SITE_UUID = "__PATCHSTACK_SITE_UUID__";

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
// #region patchstack-nuxt (managed by patchstack-connect protect — do not edit)
export default defineEventHandler(async (event) => {
  // The answer to `protect --check --runtime`, which proves a request reaches this middleware.
  const answered = await sentinelAnswer(getRequestHeader(event, VERIFY_HEADER) ?? null);
  if (answered) {
    setResponseHeader(event, "content-type", "text/plain");
    return answered;
  }
  const protection = await getProtection().catch(psStepAside);
  if (!protection) return; // Nitro continues to the route
  const method = event.method ?? "GET";
  // readRawBody caches on the event, so your route handlers can still read the body.
  const body = method !== "GET" && method !== "HEAD" ? await readRawBody(event) : undefined;
  const request = new Request(getRequestURL(event), { method, headers: event.headers, body: body ?? undefined });
  const blocked = await protection.fetchGuard()(request);
  if (blocked) {
    setResponseStatus(event, blocked.status);
    const contentType = blocked.headers.get("content-type");
    if (contentType) setResponseHeader(event, "content-type", contentType);
    return blocked.text(); // 403 — blocked before it reaches your route
  }
  // Keep incrementally written responses streaming while screening their headers.
  protection.screenNodeResponse(event.node?.res, request, { streamOnWrite: true });
});
// #endregion patchstack-nuxt
