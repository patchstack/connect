// Patchstack runtime guard for Next.js — edge middleware. Managed by `patchstack-connect protect`.
// Runs the request-phase WAF (+ egress SSRF) on every request before it reaches your route.
// Note: response-body redaction isn't available in Next middleware (it runs before the response);
// wire the connect runtime in your route handlers if you also need response screening there.
import { createProtection } from "@patchstack/connect/protect";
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
// Route handlers wired by `protect` skip screening a request this middleware marks as screened, so one
// request is reported once. Any marker a client sent is removed; the request is marked only when it was
// screened here. Uses the request-header override that `NextResponse.next({ request: { headers } })` sends.
const PS_SCREENED = "x-patchstack-screened";
function psContinue(request: Request, screened: boolean) {
  const headers = new Headers({ "x-middleware-next": "1" });
  const names: string[] = [];
  request.headers.forEach((value, name) => {
    if (name === PS_SCREENED) return;
    names.push(name);
    headers.set(`x-middleware-request-${name}`, value);
  });
  if (screened) {
    names.push(PS_SCREENED);
    headers.set(`x-middleware-request-${PS_SCREENED}`, "1");
  }
  headers.set("x-middleware-override-headers", names.join(","));
  return new Response(null, { headers });
}

// #region patchstack-next (managed by patchstack-connect protect — do not edit)
export async function middleware(request: Request) {
  const protection = await getProtection().catch(psStepAside);
  if (!protection) return psContinue(request, false); // Next continues to the route, which screens it
  const blocked = await protection.fetchGuard()(request);
  if (blocked) return blocked; // 403 — blocked before it reaches your route
  return psContinue(request, true); // Next continues to the route
}

export const config = { matcher: "/:path*" };
// #endregion patchstack-next
