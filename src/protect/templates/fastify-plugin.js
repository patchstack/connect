// Patchstack runtime guard for ESM Fastify apps. Managed by `patchstack-connect protect`.
// Register once: app.register(patchstackFastify)
import { readFileSync } from "node:fs";
import { createProtection, sentinelAnswer, startGuardProbeRules, VERIFY_HEADER } from "@patchstack/connect/protect";

// The fallback bundle is optional at RUNTIME. This file is imported on the app's own module path, so a
// throw here is the app failing to boot rather than protection failing open — and a rules file can be
// absent for ordinary reasons: a bundler that copied no JSON, a partial deploy, a half-written edit.
// Without it the guard holds no local bundle, and says so. Its other two rule sources are untouched:
// live rules for a configured site, and the engine's own compiled response/egress policy.
let fallbackRules;
try {
  fallbackRules = JSON.parse(readFileSync(new URL("./rules.json", import.meta.url), "utf8"));
} catch (err) {
  // A bundler that turned this file into CommonJS (esbuild in a serverless function build) leaves
  // `import.meta.url` empty and no file beside the bundle, and inlines the file through `require`.
  try {
    if (typeof require !== "function") throw err;
    fallbackRules = require("./rules.json");
  } catch {
    console.warn("[patchstack] ./rules.json was not read (" + err.message + "); the guard holds no local rules");
  }
}
const PS_SITE_UUID = "__PATCHSTACK_SITE_UUID__";
let protection;

async function getProtection() {
  if (!protection) {
    // Memoized on the in-flight promise, not the resolved value: a cold start takes several
    // concurrent requests, and caching only the finished value lets each of them build its own
    // policy — several rule fetches and several refresh loops where the app should have one.
    protection = buildProtection().catch((err) => {
      protection = undefined; // don't cache a failed boot
      throw err;
    });
  }

  return protection;
}

function psMode() {
  return (typeof process === "undefined" ? undefined : process.env.PATCHSTACK_MODE) === "dry-run" ? "dry-run" : "block";
}

// The URL a request is screened under: Fastify's target alone, against a fixed origin. The visitor's
// Host header stays a header on the screened request, where host-reading rules find it. Put in front of
// the target it could end the authority early, so the guard would screen a different path and query
// than the route Fastify runs, or make the URL unbuildable.
function psScreeningUrl(target) {
  try {
    return new URL(target ?? "/", "http://localhost");
  } catch {
    return new URL("http://localhost/");
  }
}

// The options the protection is built with; the probe rules applied as this file loads are read with
// them too, so both come from the same rules source.
function psOptions() {
  const mode = psMode();
  const token = (typeof process === "undefined" ? undefined : process.env.PATCHSTACK_WAF_TOKEN);
  const siteUuid = PS_SITE_UUID.startsWith("__") ? (typeof process === "undefined" ? undefined : process.env.PATCHSTACK_SITE_UUID) : PS_SITE_UUID;
  const refreshMs = (typeof process === "undefined" ? undefined : process.env.PATCHSTACK_ENVIRONMENT) === "sandbox" ? 15000 : 300000;
  // The dependency manifest is reported at install and build time; re-posting it from every worker on every
  // rule refresh would repeat the same report, so a refresh fetches rules only.
  const common = { mode, egress: true, refreshMs, reportManifest: false };
  return (
    siteUuid
      ? { ...common, siteUuid, rules: fallbackRules, cacheDir: ".patchstack" }
      : token
        ? { ...common, token, cacheDir: ".patchstack" }
        : { ...common, rules: fallbackRules }
  );
}

async function buildProtection() {
  return createProtection(psOptions());
}

// The configuration and patch probe rules the guard holds apply as this file loads (configuration rules
// only report), so a setting the app makes, or an object it builds, at startup is seen or patched; the
// protection built below takes them over. They are read as that protection reads its rules before it
// reaches the rules source: the last ones fetched for this same site, with any switch or probe rules
// accepted since, else the bundled ones, and the site's hostnames and values with them.
startGuardProbeRules(psOptions());

// A protection that could not be built must not become an app that cannot answer. Each seam below asks
// for one, steps aside when it cannot have one, and leaves the app to carry on unscreened.
// `getProtection` clears its slot on a failed build, so the next request builds again — one bad start
// does not switch protection off for the life of the process.
//
// Only the FIRST failure is reported: enough to know the guard is not screening, without a line per
// request. A later failure is not reported, including one with a different cause.
let psUnavailable = false;
function psStepAside(err) {
  if (!psUnavailable) {
    psUnavailable = true;
    console.warn(
      "[patchstack] protection is unavailable; traffic may pass through unscreened until a later attempt succeeds. Reported once per process. Cause: " +
        (err instanceof Error ? err.message : String(err)),
    );
  }

  return null;
}
export async function patchstackFastify(fastify, options = {}) {
  const activeProtection = async () => options.protection ?? getProtection().catch(psStepAside);
  // Built here, at registration, and NOT only on the first request: building the protection is also
  // what installs egress screening, and an app's startup work makes outbound calls before any request
  // arrives. A failure is swallowed rather than propagated, because registering a plugin must not be
  // able to fail — and the hook asks again, so a build that failed at startup is retried rather than
  // leaving every route unscreened for the life of the process.
  let probing = await activeProtection();

  // The rest of each request — content-type parsing, validation, hooks and the route — runs as a probe
  // request on the raw response, so a probe rule that blocks anywhere in it answers 403.
  fastify.addHook("onRequest", (request, reply, done) => {
    if (!probing || typeof probing.probeRequest !== "function") return done();
    probing.probeRequest(request.raw, () => done(), reply.raw);
  });

  fastify.addHook("preHandler", async (request, reply) => {
    // `protect --check --runtime` asks whether a request actually reaches this seam. Answered before
    // the route and before this request's screening — not before the protection was ever asked for,
    // which registration above already did, deliberately, so startup egress is screened. The answer is
    // derived from a challenge the verifying process mints per run, which rules out an app matching it
    // by accident; without a challenge in the environment this is a header read.
    const answered = await sentinelAnswer(request.headers?.[VERIFY_HEADER]);
    if (answered) {
      reply.code(200);
      reply.header("content-type", "text/plain");
      reply.send(answered);

      return reply;
    }
    const protection = await activeProtection();
    if (protection) probing = protection;
    if (!protection) return; // the route answers this request, unscreened
    const guard = protection.fetchGuard();
    const method = (request.method ?? "GET").toUpperCase();
    const url = psScreeningUrl(request.url);
    const hasBody = method !== "GET" && method !== "HEAD" && request.body != null;
    let screened;
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : String(value));
      }
      const parsed = hasBody && typeof request.body === "object" && !Buffer.isBuffer(request.body);
      const body = hasBody ? (parsed ? JSON.stringify(request.body) : request.body) : undefined;
      // Fastify already parsed form fields. Screen that object as JSON, not JSON mislabeled as a form.
      // Only the screening copy changes; the route keeps its original body, headers and raw stream.
      if (parsed) headers.set("content-type", "application/json");
      headers.delete("content-length");
      screened = new Request(url, { method, headers, body });
      // The URL parser resolves `.` and `..` segments, which Fastify's router still matches on, so the
      // target Fastify received travels with the Request and path scopes are checked against it too.
      Object.defineProperty(screened, Symbol.for("@patchstack/connect.requestTarget"), { value: request.url ?? "/" });
    } catch (err) {
      // Nothing above depends on the protection, only on this request, so a failure here (a method the
      // Request constructor refuses, say) is the request's doing and must not be its way past the guard.
      // Reported for every such request, not once per process.
      const dryRun = psMode() === "dry-run";
      console.warn(
        "[patchstack] a " + method + " request could not be screened (" + (err instanceof Error ? err.message : String(err)) + "); " +
          (dryRun ? "passed on in dry-run mode" : "refused"),
      );
      if (dryRun) return;
      reply.code(400);
      reply.send("Bad Request");
      return reply;
    }
    let blocked;
    try {
      blocked = await guard(screened);
    } catch (err) {
      psStepAside(err);
      return;
    }
    if (blocked) {
      reply.code(blocked.status);
      blocked.headers.forEach((value, name) => reply.header(name, value));
      reply.send(await blocked.text());
      return reply;
    }
  });

  fastify.addHook("onSend", async (request, reply, payload) => {
    const protection = await activeProtection();
    if (!protection) return payload;
    try {
      // A request the Request constructor refuses still has its response screened, by every rule that does
      // not need the request to decide.
      let context;
      try {
        context = new Request(psScreeningUrl(request.url), { method: request.method, headers: request.headers });
        Object.defineProperty(context, Symbol.for("@patchstack/connect.requestTarget"), { value: request.url ?? "/" });
      } catch {
        context = undefined;
      }
      if ((typeof payload !== "string" && !Buffer.isBuffer(payload))
        || request.method === "HEAD" || reply.statusCode < 200 || [204, 205, 304].includes(reply.statusCode)) {
        // The Node guard can harden headers and account for skipped bodies without reading the stream here.
        protection.screenNodeResponse(reply.raw, context, { headersOnly: true });
        return payload;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(reply.getHeaders())) {
        for (const item of Array.isArray(value) ? value : [value]) {
          if (item !== undefined) headers.append(name, String(item));
        }
      }
      const original = new Response(typeof payload === "string" ? payload : new Uint8Array(payload).buffer, { status: reply.statusCode, headers });
      const screened = await protection.screenResponse(original, context);
      if (screened === original) return payload;
      const body = Buffer.from(await screened.arrayBuffer());
      reply.code(screened.status);
      for (const name of Object.keys(reply.getHeaders())) reply.removeHeader(name);
      screened.headers.forEach((value, name) => { if (name !== "set-cookie") reply.header(name, value); });
      const cookies = screened.headers.getSetCookie();
      if (cookies.length) reply.header("set-cookie", cookies);
      return body;
    } catch (err) {
      psStepAside(err);
      return payload;
    }
  });
}

// Fastify ENCAPSULATES a registered plugin: hooks added inside one apply to that plugin's context and
// its children, and to nothing else. Registered as an ordinary plugin, this guard would screen nothing
// on the root instance and nothing in sibling route plugins — which is most of an application, and it
// would look installed the whole time.
//
// This is the marker `fastify-plugin` sets, and the mechanism Fastify documents for opting out: with it,
// `register` runs the function against the ROOT instance instead of a child context, so the hook applies
// to every route. Set here rather than pulling in `fastify-plugin` so an installed app gains no
// dependency it did not already have.
patchstackFastify[Symbol.for("skip-override")] = true;
