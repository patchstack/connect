// `patchstack-connect protect` — scaffold the always-on runtime guard into an app.
//
// Stack-specific wiring lives in one adapter per builder/framework shape (see ./adapters/). This
// orchestrator picks the first adapter that matches the app and delegates. If none matches it
// ESCALATES (never silently skips) — the guard engine itself is stack-agnostic, so an unmatched
// app is a gap in auto-wiring coverage to be closed by a new adapter or an agent-assisted install,
// not a reason to leave the app unprotected quietly.

import { supabaseFunctionChecks } from './supabase.js';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { classifyArchitecture } from '../../architecture.js';
import { findSiteUuidUp, log, unbakedGuards } from './util.js';
import { workspacePackageDirs } from './workspaces.js';
import { tanstackSupabaseAdapter } from './adapters/tanstack-supabase.js';
import { tanstackStartMiddlewareAdapter } from './adapters/tanstack-start-middleware.js';
import { vinextAdapter } from './adapters/vinext.js';
import { tanstackAdapter } from './adapters/tanstack.js';
import { nextAdapter } from './adapters/next.js';
import { sveltekitAdapter } from './adapters/sveltekit.js';
import { astroAdapter } from './adapters/astro.js';
import { reactRouterAdapter } from './adapters/react-router.js';
import { nuxtAdapter } from './adapters/nuxt.js';
import { nestjsAdapter } from './adapters/nestjs.js';
import { fastifyAdapter } from './adapters/fastify.js';
import { expressAdapter } from './adapters/express.js';
import { workerAdapter } from './adapters/worker.js';
import { scaffoldGeneric, wiringPlan, genericVerify, genericScaffoldFiles } from './generic.js';
import { bundledRulesReader, reportingChecks } from './reporting.js';
import { browserOnlyWorkspaceMember, enclosingWorkspaceRoot, hasInstrumentStep, probeParts, removeInstrumentStep, wireBrowserMember, wireProbes } from './probes.js';
import { guardedMember } from './find-app.js';
import { guardFilesIn, readGuardRecord, recordGuard, type GuardRecord } from './rules-record.js';
import { hasResolvableCredential, read } from './util.js';
import { inHostedBuilder } from '../../go-live.js';
import type { Adapter, VerifyCheck, VerifyResult, WireOptions, ProtectResult, VerifyReport } from './types.js';

// Registry — order = match priority (most specific first): framework meta-frameworks before the
// bare server libraries (a SvelteKit/Astro app may also carry express/fastify as a transitive dep).
const ADAPTERS: Adapter[] = [
  tanstackSupabaseAdapter,
  tanstackStartMiddlewareAdapter,
  tanstackAdapter,
  // Before Next.js: a vinext app may list `next`, which neither builds nor serves it.
  vinextAdapter,
  nextAdapter,
  sveltekitAdapter,
  astroAdapter,
  reactRouterAdapter,
  nuxtAdapter,
  nestjsAdapter,
  fastifyAdapter,
  expressAdapter,
  workerAdapter,
];
/** The servers a Worker's package may list without running them; any other adapter's app is that adapter's. */
const BESIDE_WORKER = new Set<Adapter>([nestjsAdapter, fastifyAdapter, expressAdapter, workerAdapter]);

/**
 * Wire the first adapter that recognises the app at `cwd`. Returns the wired result, a
 * scaffolded-but-not-fully-wired result when an adapter matched but could not finish, or null when no
 * adapter recognised the app at all.
 *
 * Every adapter that recognises the app is tried, most specific first. One that cannot wire this app and
 * changed nothing makes way for the next: a TanStack Start app whose Supabase layout is not the one the
 * specific adapter is written for is still a TanStack Start app with a server entry.
 */
export function wireAdapters(cwd: string, opts: WireOptions): ProtectResult | null {
  const matching = matchingAdapters(cwd);
  let first: ProtectResult | null = null;
  for (const candidate of matching) {
    const result = candidate.wire(cwd, opts);
    const verification = candidate.verify(cwd);
    if (result.ok && verification.wired) {
      const probes = opts.probes ? wireProbes(cwd, candidate.name) : null;
      return withManual({ status: 'wired', adapter: candidate.name, changed: [...result.changed, ...(probes?.changed ?? [])] }, probes?.manual);
    }
    const plan = verification.checks.filter(check => !check.ok && !check.optional).map(check => check.hint ?? check.label).join('\n');
    first ??= { status: 'scaffolded', adapter: candidate.name, changed: result.changed, plan };
    if (result.changed.length > 0) break;
  }

  // A guard left for the plan to finish still gets its probes: the dependencies are the app's either way,
  // and the plan's last step is only where the guard is loaded.
  if (first !== null && first.status === 'scaffolded' && opts.probes) {
    const probes = wireProbes(cwd, first.adapter);
    first = withManual({ ...first, changed: [...first.changed, ...probes.changed] }, probes.manual);
  }
  return first;
}

/** The adapters that recognise the app at `cwd`, most specific first. */
export function matchingAdapters(cwd: string): Adapter[] {
  const matching = ADAPTERS.filter((a) => a !== workerAdapter && a.detect(cwd));
  return matching.every((a) => BESIDE_WORKER.has(a)) && workerAdapter.detect(cwd) ? [...matching, workerAdapter] : matching;
}

/** The checks that fail because the guard is not connected, rather than for something beside it. */
export const brokenChecks = (result: VerifyResult): VerifyCheck[] =>
  result.checks.filter((check) => !check.ok && !check.optional && !check.unverifiable && check.group === undefined && check.repair === undefined);

/** The record of the guard connected at `cwd`. */
export function guardRecord(cwd: string, adapter: string, probes: boolean): GuardRecord {
  const member = guardedMember(cwd);
  return { adapter, probes: probes ? probeParts(cwd) : [], ...(member === undefined ? {} : { member }) };
}

/** `wireAdapters`, with what it came to recorded, so an install or build knows what it may put back. */
function tryAdapters(cwd: string, opts: WireOptions): ProtectResult | null {
  const hadGuard = guardFilesIn(cwd).length > 0;
  const result = wireAdapters(cwd, opts);
  if (result === null) return null;
  const adapter = result.status === 'wired' ? result.adapter : matchingAdapters(cwd).find((a) => brokenChecks(a.verify(cwd)).length === 0)?.name;
  if (adapter !== undefined) recordGuard(cwd, guardRecord(cwd, adapter, opts.probes === true));
  // An earlier connection stays on record: the app may be one edit away from being wired again.
  else if (guardFilesIn(cwd).length > 0 && (!hadGuard || readGuardRecord(cwd) === 'removed')) recordGuard(cwd, 'not-connected');
  return result;
}

/**
 * The workspace `cwd` is the root of, or failing that a member of, with its packages (absolute paths);
 * null where it is in none. The folders above are walked only where `cwd` declares no workspace itself.
 */
function workspaceOf(cwd: string): { root: string; dirs: string[] } | null {
  const own = workspacePackageDirs(cwd);
  if (own.length > 0) return { root: resolve(cwd), dirs: own.map((dir) => resolve(dir)) };
  const root = enclosingWorkspaceRoot(cwd);
  return root === null ? null : { root, dirs: workspacePackageDirs(root).map((dir) => resolve(dir)) };
}

/**
 * A result at a workspace root or in one of its packages (a server package, say), with the workspace's
 * browser-only packages wired beside the packages with a server. Changed paths are relative to `cwd`.
 */
function withBrowserMembers(cwd: string, result: ProtectResult | null, opts: WireOptions): ProtectResult | null {
  if (result === null || !opts.probes || (result.status !== 'wired' && result.status !== 'scaffolded')) return result;
  const workspace = workspaceOf(cwd);
  if (workspace === null) return result;
  const members = wireBrowserMembers(workspace.root, workspace.dirs, resolve(cwd));
  if (members.changed.length === 0 && members.manual.length === 0) return result;
  return withManual({ ...result, changed: [...new Set([...result.changed, ...members.changed])] }, members.manual);
}

/** The result with the probe wiring left to the hand, where there is any. */
function withManual<T extends ProtectResult>(result: T, manual: string[] | undefined): T {
  return manual && manual.length > 0 ? { ...result, manual: [...('manual' in result && result.manual ? result.manual : []), ...manual] } : result;
}

/**
 * Wire the guard into each workspace package that holds a framework app.
 *
 * A builder's monorepo runs setup at the root — where the prompt and the lockfile are — but the app it
 * serves lives in a package (`apps/web`). The root is not an app, so no adapter matches it, and a generic
 * scaffold left there would never be loaded by the real server. The changed paths are reported relative to
 * the root the command ran in, so the user reads `apps/web/app/root.tsx`, the path they recognise.
 */
function wireWorkspaces(cwd: string, opts: WireOptions): ProtectResult | null {
  const apps = workspacePackageDirs(cwd).filter((dir) => ADAPTERS.some((a) => a.detect(dir)));
  const wired: Array<{ rel: string; result: ProtectResult }> = [];
  for (const dir of apps) {
    const result = tryAdapters(dir, opts);
    if (result !== null) wired.push({ rel: relative(cwd, dir).replace(/\\/g, '/'), result });
  }
  if (wired.length === 0) return null;

  const changed = wired.flatMap(({ rel, result }) =>
    ('changed' in result ? result.changed ?? [] : []).map((file) => `${rel}/${file}`));
  const adapter = wired.map(({ rel, result }) => `${'adapter' in result ? result.adapter : 'generic'} (${rel})`).join(', ');
  const manual = wired.flatMap(({ rel, result }) => ('manual' in result && result.manual ? result.manual.map((step) => `${rel}: ${step}`) : []));

  if (wired.every(({ result }) => result.status === 'wired')) {
    log(`wired the guard in the workspace app${wired.length > 1 ? 's' : ''}: ${wired.map((w) => w.rel).join(', ')}`);
    return withManual({ status: 'wired', adapter, changed }, manual);
  }
  const plan = wired.map(({ result }) => (result.status === 'scaffolded' ? result.plan : '')).filter(Boolean).join('\n');

  return withManual({ status: 'scaffolded', adapter, changed, plan }, manual);
}

/**
 * Whether a package of the workspace at `root`, or the root itself, other than `browser` has a server: one
 * an adapter recognises, or one whose scripts already run \`probes instrument\`.
 */
function serverBeside(root: string, dirs: string[], browser: string[]): boolean {
  return [resolve(root), ...dirs].some(
    (dir) => !browser.includes(dir) && (ADAPTERS.some((a) => a.detect(dir)) || hasInstrumentStep(dir)),
  );
}

/**
 * The browser-only packages of the workspace at `root`, beside a package with a server: each build reads
 * the originals (another package's \`probes instrument\` may have changed the node_modules they share). No adapter recognises such a package,
 * and its own classification is a static site, so nothing else reaches it. `dirs` are the workspace's
 * packages; changed paths are relative to `from`.
 */
function wireBrowserMembers(root: string, dirs: string[], from: string): { changed: string[]; manual: string[] } {
  const browser = dirs.filter((dir) => !ADAPTERS.some((a) => a.detect(dir)) && browserOnlyWorkspaceMember(dir, root));
  if (browser.length === 0 || !serverBeside(root, dirs, browser)) return { changed: [], manual: [] };
  const changed: string[] = [];
  const manual: string[] = [];
  for (const dir of browser) {
    const rel = relative(from, dir).replace(/\\/g, '/');
    const wired = wireBrowserMember(dir);
    changed.push(...wired.changed.map((file) => `${rel}/${file}`));
    manual.push(...(wired.manual ?? []).map((step) => `${rel}: ${step}`));
  }
  return { changed, manual };
}

/**
 * The package at `cwd`, a static site by its own classification, where it is a browser-only member of a
 * workspace with a server beside it: its build is wired to read the originals. Null where it is not one.
 */
function wireAsBrowserMember(cwd: string): { changed: string[]; manual?: string[] } | null {
  const root = enclosingWorkspaceRoot(cwd);
  if (root === null || !browserOnlyWorkspaceMember(cwd, root)) return null;
  if (!serverBeside(root, workspacePackageDirs(root).map((dir) => resolve(dir)), [resolve(cwd)])) return null;
  return wireBrowserMember(cwd);
}

/**
 * The package of an Encore app at `cwd` or in one of its workspace packages, or null. Encore serves the
 * app's requests from a runtime of its own: no adapter wires it, and a generic guard would not be in the
 * request path, while probe wiring would only add probe code to the browser bundle.
 */
export function encoreApp(cwd: string): string | null {
  for (const dir of [cwd, ...workspacePackageDirs(cwd)]) {
    let deps: Record<string, unknown> = {};
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
      deps = { ...manifest.dependencies, ...manifest.devDependencies };
    } catch { /* no readable manifest */ }
    if (deps['encore.dev'] !== undefined || existsSync(join(dir, 'encore.app'))) return relative(cwd, dir).replace(/\\/g, '/') || '.';
  }
  return null;
}

function encoreNote(dir: string): string {
  return `${dir === '.' ? 'This project' : dir} is an Encore app. Encore serves its requests from its own runtime, `
    + 'which Patchstack runtime protection does not support yet, so no guard and no probe wiring were added. '
    + 'Dependency scanning and the widget still apply.';
}

/** Scaffold + wire the runtime guard into the app at `cwd`. Best-effort — never throws. */
export function runProtect(cwd: string, opts: WireOptions = {}): ProtectResult {
  try {
    const encore = encoreApp(cwd);
    if (encore !== null) {
      log(encoreNote(encore));
      removeInstrumentStep(cwd);
      return { status: 'unsupported', supported: ADAPTERS.map((a) => a.label), reason: encoreNote(encore) };
    }
    // Asked before any adapter, because an adapter recognises a framework, not a request path. SvelteKit
    // with `adapter-static` is still SvelteKit to its adapter, which would write a server hook that a
    // static build only ever runs at prerender time — a guard on nothing. A `none` verdict is decisive;
    // the adapters only get to wire an app that could receive a request.
    const architecture = classifyArchitecture(cwd);
    if (architecture.requestPath === 'none' || architecture.requestPath === 'elsewhere') {
      log(architecture.note);
      // A browser-only workspace package beside a server: its build reads the originals the server's step
      // changed. Anywhere else, a `probes instrument` step an earlier run added after the build has nothing
      // to reach here, and the next build would bundle the files it changed into the browser bundle.
      const member = opts.probes ? wireAsBrowserMember(cwd) : null;
      if (member === null) removeInstrumentStep(cwd);
      return {
        status: 'not-applicable',
        reason: architecture.note,
        evidence: architecture.evidence,
        leftovers: genericScaffoldFiles(cwd),
        ...(architecture.separate ? { separate: architecture.separate } : {}),
        ...(member !== null && member.changed.length > 0 ? { changed: member.changed } : {}),
        ...(member?.manual && member.manual.length > 0 ? { manual: member.manual } : {}),
      };
    }

    const atCwd = withBrowserMembers(cwd, tryAdapters(cwd, opts), opts);
    if (atCwd?.status === 'wired') return atCwd;

    // No adapter recognised an app at the root the command ran in. Before scaffolding a generic guard
    // there — which the app would never load in a monorepo — look for the app in a workspace package.
    if (atCwd === null) {
      const workspace = withBrowserMembers(cwd, wireWorkspaces(cwd, opts), opts);
      if (workspace !== null) {
        // The app is in the packages now, each with a guard of its own.
        if (typeof readGuardRecord(cwd) === 'object') recordGuard(cwd, 'not-connected');
        return workspace;
      }
    }

    // An adapter matched the root but could not finish wiring it: report that, not a generic scaffold.
    if (atCwd !== null) return atCwd;
  } catch (err) {
    // A wire/detect failure (read-only FS, EACCES, a bad source file) must not crash the CLI —
    // fall through to the generic scaffold + plan so the user still gets something actionable.
    log(`protect failed (${(err as Error)?.message ?? err}); falling back to a generic guard`);
  }

  // No adapter matched (or it failed) — DON'T silently skip. Scaffold the framework-agnostic guard
  // and print a wiring plan the builder's agent (or user) can finish, then verify with `--check`.
  try {
    const { changed, dir } = scaffoldGeneric(cwd, opts);
    const plan = wiringPlan(cwd, dir);
    log(plan);
    const probes = opts.probes ? wireProbes(cwd, 'generic') : null;
    const scaffolded = withManual({ status: 'scaffolded' as const, adapter: 'generic', changed: [...changed, ...(probes?.changed ?? []).filter((file) => !changed.includes(file))], plan }, probes?.manual);
    return withBrowserMembers(cwd, scaffolded, opts) ?? scaffolded;
  } catch (err) {
    log(`could not scaffold the guard (${(err as Error)?.message ?? err})`);
    return { status: 'scaffolded', adapter: 'generic', changed: [], plan: '' };
  }
}

/**
 * Stacks whose guard runs where there is no filesystem to read config from.
 *
 * Setup bakes the site UUID into the scaffolded guard, which is enough to identify the site — but the
 * credential that authenticates live rule delivery is in a file these runtimes cannot open, so it has to be
 * an environment variable in the deployment. Without it the guard runs on the rules it shipped with: it
 * screens every request, reports healthy, and never receives another rule.
 */
const RUNTIMES_WITHOUT_CONFIG_FILE = new Set(['tanstack-start', 'tanstack-start-middleware', 'vinext', 'nextjs', 'sveltekit', 'astro', 'nuxt', 'react-router', 'cloudflare-worker', 'generic']);

/**
 * A note about the deployment credential, when the stack needs one and this machine cannot confirm it.
 *
 * Not a pass and not a failure. The CLI cannot see a hosting platform's environment variables, so calling
 * it either would be inventing an answer — and the previous report simply omitted the question, which is
 * how an app could be told it was fully wired while nothing would ever update its rules.
 */
function credentialNote(cwd: string, adapterName: string): VerifyCheck[] {
  if (!RUNTIMES_WITHOUT_CONFIG_FILE.has(adapterName)) return [];

  const builder = inHostedBuilder(cwd);
  if (bundledRulesReader(cwd)) {
    return [
      {
        label: 'live rule updates use the read-only rules credential in the guard rules file',
        ok: true,
        unverifiable: true,
        hint: builder
          ? 'the published app needs no key: it fetches live rules and reports detections with this credential'
          : 'a deployment without PATCHSTACK_API_KEY fetches live rules and reports detections with it; setting the key there is optional, and makes those reports verified',
      },
    ];
  }

  // Naming the variable here would send a builder's assistant to its secrets form for a key the person has
  // never seen. `setup` writes the credential the published app uses instead.
  if (builder) {
    return [
      {
        label: 'the guard rules file does not carry the read-only rules credential yet',
        ok: true,
        unverifiable: true,
        hint: 'run `npx @patchstack/connect setup` to write it, then publish again. Do not ask the person for a key or add one as a secret. Until then the guard keeps running on the rules it shipped with.',
      },
    ];
  }

  // A credential in the local environment says the developer has one; it says nothing about production,
  // which is where it matters. Either way the answer is the same note.
  const localHint = hasResolvableCredential(cwd)
    ? 'a credential is configured here; set the same one in your deployment'
    : 'no credential found here either — run `npx @patchstack/connect scan` to provision one';

  return [
    {
      label: 'live rule updates need PATCHSTACK_API_KEY in the deployment environment',
      ok: true,
      unverifiable: true,
      hint: `this runtime cannot read .patchstackrc.local.json — ${localHint}. Without it the guard keeps running on the rules it shipped with.`,
    },
  ];
}

/**
 * Whether the guard carries the site this project records, or null when the project records none.
 *
 * A guard still holding the placeholder runs without a site: it blocks with the rules it shipped with,
 * but fetches no rule changes and reports nothing. Setup fills the site in, so this fails only when that
 * did not happen, and names the fix.
 */
function guardSiteCheck(cwd: string): VerifyCheck | null {
  if (findSiteUuidUp(cwd).found !== 'uuid') return null;
  const unbaked = unbakedGuards(cwd);

  return {
    label: 'the guard carries this project\'s Patchstack site',
    ok: unbaked.length === 0,
    hint: `${unbaked.join(', ')} has no site, so it fetches no rule updates and reports nothing — run \`npx @patchstack/connect protect\` from the project root`,
  };
}

/**
 * Verify the guard at `cwd`, or null when no adapter recognises an app there.
 *
 * The adapter that wired this app, when one did; otherwise the most specific one that recognises it, so a
 * half-finished wiring still reports against the right framework.
 */
function verifyAt(cwd: string): VerifyReport | null {
  const matching = matchingAdapters(cwd);
  const adapter = matching.find((a) => a.verify(cwd).wired) ?? matching[0];
  if (!adapter) return null;

  const result = adapter.verify(cwd);
  const siteCheck = guardSiteCheck(cwd);

  return {
    stack: adapter.label,
    applicable: true,
    ...result,
    wired: result.wired && (siteCheck === null || siteCheck.ok),
    checks: [...result.checks, ...(siteCheck === null ? [] : [siteCheck]), ...credentialNote(cwd, adapter.name), ...reportingChecks(cwd)],
  };
}

/**
 * Verify the guard is correctly wired (backs `protect --check`). Fail-open — never throws.
 *
 * Wiring decides the exit status; the reporting checks are informational and never do. A deployment that
 * has deliberately switched reporting off is correctly configured, and a check that failed the command
 * over it would teach people to ignore the command.
 */
export function runVerify(cwd: string): VerifyReport {
  const report = verifyProject(cwd);
  const supabase = supabaseFunctionChecks(cwd);
  return supabase.length > 0 ? { ...report, checks: [...report.checks, ...supabase] } : report;
}

function verifyProject(cwd: string): VerifyReport {
  try {
    // Same order as `runProtect`: the static verdict is decisive, and reporting is still checked — a
    // static site posts manifests like any other.
    const encore = encoreApp(cwd);
    if (encore !== null) {
      return {
        stack: 'encore',
        applicable: false,
        wired: false,
        verdict: 'no guard — this stack is not supported',
        checks: [
          { label: 'runtime protection supports this stack', ok: false, optional: true, hint: encoreNote(encore) },
          ...reportingChecks(cwd, process.env, { hasGuard: false }),
        ],
      };
    }
    const architecture = classifyArchitecture(cwd);
    if (architecture.requestPath === 'none' || architecture.requestPath === 'elsewhere') {
      return {
        stack: 'static build',
        applicable: false,
        wired: false,
        checks: [
          {
            label: 'runtime protection does not apply to this project',
            ok: true,
            hint: architecture.note,
          },
          ...reportingChecks(cwd, process.env, { hasGuard: false }),
        ],
      };
    }

    const atCwd = verifyAt(cwd);
    if (atCwd !== null) return atCwd;

    // No adapter recognised an app at the root: in a workspace repo the app is in a package. Report the
    // one that is wired; failing that, the first that has an app, so `--check` describes the real app
    // rather than a generic verdict about the root the command happened to run in.
    let fallback: VerifyReport | null = null;
    // Where the root had an app of its own connected, a package's guard says nothing about it.
    for (const dir of typeof readGuardRecord(cwd) === 'object' ? [] : workspacePackageDirs(cwd)) {
      const report = verifyAt(dir);
      if (report === null) continue;
      if (report.wired) return report;
      fallback ??= report;
    }
    if (fallback !== null) return fallback;

    const generic = genericVerify(cwd);
    return {
      stack: 'generic',
      applicable: true,
      ...generic,
      checks: [...generic.checks, ...credentialNote(cwd, 'generic'), ...reportingChecks(cwd)],
    };
  } catch (err) {
    return { stack: 'unknown', applicable: true, wired: false, checks: [{ label: 'verification failed', ok: false, hint: String((err as Error)?.message ?? err) }] };
  }
}

export type { Adapter, WireOptions, WireResult, VerifyResult, VerifyReport, ProtectResult } from './types.js';
