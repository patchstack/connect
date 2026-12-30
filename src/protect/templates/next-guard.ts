// Server-only helpers for Next.js middleware and App Router handlers.
import { createProtection } from "@patchstack/connect/protect";
import fallbackRules from "./patchstack.rules.json";

const PS_SITE_UUID = "__PATCHSTACK_SITE_UUID__";
type Protection = Awaited<ReturnType<typeof createProtection>>;
let _protection: Promise<Protection> | undefined;
let warned = false;

async function getProtection() {
  if (!_protection) {
    _protection = buildProtection().catch((error) => {
      _protection = undefined;
      throw error;
    });
  }
  return _protection;
}

async function buildProtection() {
  const mode = (typeof process === "undefined" ? undefined : process.env["PATCHSTACK_MODE"]) === "dry-run" ? "dry-run" : "block";
  const siteUuid = PS_SITE_UUID.startsWith("__") ? (typeof process === "undefined" ? undefined : process.env["PATCHSTACK_SITE_UUID"]) : PS_SITE_UUID;
  const token = (typeof process === "undefined" ? undefined : process.env["PATCHSTACK_WAF_TOKEN"]);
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

export async function getPatchstackProtection() {
  return getProtection().catch((error: unknown) => {
    if (!warned) {
      warned = true;
      console.warn(
        "[patchstack] protection is unavailable; traffic may pass through unscreened until a later attempt succeeds. Reported once per process. Cause: " +
          (error instanceof Error ? error.message : String(error)),
      );
    }
    return null;
  });
}

// Middleware and route handlers both run for one request. Middleware screens it and marks the request it
// passes on, so a route handler skips screening it again and one request is reported once. Middleware
// replaces any marker a client sent; the marker reaches a route only through middleware that screened.
const SCREENED = "x-patchstack-screened";
let warnedUnmarked = false;

// Screen a request in a route handler, unless the middleware already did.
export async function screenPatchstackRequest(request: Request, protection: Protection): Promise<Response | null> {
  return request.headers.get(SCREENED) === "1" ? null : protection.fetchGuard()(request);
}

// What middleware returns, with the request it passes on marked as screened when `protection` screened it,
// and with any client-sent marker removed either way. Uses the request-header override that Next's
// `NextResponse.next({ request: { headers } })` sends. A response that does not continue to a route
// (a redirect, a block, any other answer) is returned unchanged.
export function forwardPatchstackScreened<T>(result: T, request: Request, protection: Protection | null): T | Response {
  if (result !== undefined && result !== null) {
    if (!(result instanceof Response)) return result;
    if (!result.headers.has("x-middleware-next") && !result.headers.has("x-middleware-rewrite")) return result;
  }
  const response = result instanceof Response ? result : new Response(null, { headers: { "x-middleware-next": "1" } });
  try {
    const listed = response.headers.get("x-middleware-override-headers");
    const names: string[] = [];
    if (listed === null) {
      request.headers.forEach((value, name) => {
        if (name === SCREENED) return;
        names.push(name);
        response.headers.set(`x-middleware-request-${name}`, value);
      });
    } else names.push(...listed.split(",").map((name) => name.trim()).filter((name) => name && name !== SCREENED));
    if (protection) {
      names.push(SCREENED);
      response.headers.set(`x-middleware-request-${SCREENED}`, "1");
    } else response.headers.delete(`x-middleware-request-${SCREENED}`);
    response.headers.set("x-middleware-override-headers", names.join(","));
  } catch (error) {
    // The response goes on as the application built it, without a marker of ours: the route handler
    // screens the request again unless a client sent the marker. Reported once per process.
    if (!warnedUnmarked) {
      warnedUnmarked = true;
      console.warn(
        "[patchstack] could not mark a request as screened, so it may be reported twice or, with a client-sent marker, not screened by the route handler. Reported once per process. Cause: " +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }
  return response;
}

// The handler's expression is evaluated once; its rejection remains the application's error.
export async function screenPatchstackResponse(
  response: Response | Promise<Response>,
  request: Request,
  protection: Protection | null,
): Promise<Response> {
  return protection ? protection.screenResponse(await response, request) : response;
}
