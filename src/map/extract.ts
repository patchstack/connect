import { readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import type { SiteInputMap, Endpoint, SkippedDirGap, TsModule } from './types.js';
import { createGitignoreMatcher } from './gitignore.js';
import { guessScriptKind } from './ast.js';
import { buildModuleBindings } from './bindings.js';
import { collectSources, componentScript, detectDeploymentShapes, detectFramework, hasEntrySignal, isComponentFile, isInside, skippedDirKind, type WalkStats } from './sources.js';
import { classifyServerSurface, surfaceNote } from './surface.js';
import { functionNameFromPath, isPagesApiFile, routeFromFilePath } from './routes.js';
import { collectLocalSinks } from './sinks.js';
import { boundUnprovenFlows } from './flows.js';
import { budgetDocument } from './budget.js';
import { createModuleGraph } from './module-graph.js';
import { isProvenFlow } from './coordinates.js';
import { endpointReceiver, extractFromFile, referencedHandlerEntry, type HandlerDiscovery, type PendingHandlerRef } from './entries.js';
import { collectMountFacts, createMountResolver, joinPath, MAX_MOUNT_PREFIXES, type MountFacts } from './mounts.js';
import { rootOnlyRoutes } from './library-handlers.js';
import { loadInstalledVersions } from './package-versions.js';
import { LIBRARY_ROUTE_TABLES } from './capabilities.js';
import { findImportedHandler } from './handler-refs.js';
import { collectFileImports, countUnresolvableImports, createImportInventory, readPathAliases, scanFileImports } from './imports.js';
import { collectInvocations, createInvocationInventory } from './invocations.js';
import { loadedByName } from './loaded-by-name.js';
import { localPackageBoundary, localPackageSourcesOutside } from './local-packages.js';
import { implicitNextHead, nextAppRoot } from './next-route-methods.js';

const MAX_DEPENDENCY_INPUT_FLOWS_PER_MAP = 500;
// Unproven flows across the whole map; see `boundUnprovenFlows`.
const MAX_UNPROVEN_FLOWS_PER_MAP = 1000;
// Endpoints registered by library calls. Each registration expands into one endpoint per route the library
// serves, so an app with hundreds of models would otherwise crowd out the endpoints written in its source.
const MAX_LIBRARY_ROUTES_PER_MAP = 1000;

// Framework-AGNOSTIC input-flow extractor. It doesn't gate on a specific stack — it walks any JS/TS
// source and applies recognizer tables for (1) entry points, (2) inputs, (3) sinks, so it generalizes
// across builders (TanStack Start, Next, SvelteKit, Express/Fastify/Hono, …) and providers, and
// degrades gracefully (recording what it couldn't see in `coverage.notes`). Add a stack by adding a
// recognizer, not a new adapter.
//
// False-positive control: sink and validator recognizers are gated on the file's module bindings —
// a call whose receiver is a plain local object/class/function is NOT a dependency sink, and
// `.object({…})` is only read as an input schema when its receiver traces to a known validator
// package. Receivers that can't be traced (handler params, cross-file imports) stay heuristic,
// favoring recall over precision.

export interface ExtractOptions {
  /** Follow symlinks that leave the project directory (off by default — keeps analysis in-project). */
  followSymlinks?: boolean;
}

export async function extractInputMap(cwd: string, ts: TsModule, options: ExtractOptions = {}): Promise<SiteInputMap> {
  const notes: string[] = [];
  const endpoints: Endpoint[] = [];
  const failed: string[] = [];
  let boundary = cwd;
  try { boundary = realpathSync(cwd); } catch { /* use cwd as-is */ }

  const framework = detectFramework(cwd);
  const appRoot = framework === 'next' ? nextAppRoot(cwd, ts) : undefined;
  const frameworkRoutes: { endpoint: Omit<Endpoint, 'file'>; file: string; fingerprint: string }[] = [];
  const pathAliases = readPathAliases(cwd);
  const graph = createModuleGraph(ts, { cwd, boundary, followOutside: options.followSymlinks, pathAliases });
  const stats: WalkStats = { discovered: 0, unwalked: 0, skippedWithSource: [], skippedUnknown: 0 };
  const files = collectSources(cwd, boundary, { followOutside: options.followSymlinks }, [], new Set(), stats);
  const imports = createImportInventory(pathAliases);
  const invocations = createInvocationInventory();
  let dependencyInputFlowCount = 0;
  let unprovenFlowCount = 0;
  let parsed = 0;
  let preFiltered = 0;
  let importScanFailures = 0;
  let componentFiles = 0;
  let unresolvableImports = 0;
  let sourceBytes = 0;
  const calls = { total: 0, dependency: 0, local: 0, ambiguous: 0 };
  const startedAt = Date.now();
  // Local modules an entry file imports directly — parsed after the walk for their invocations (below).
  const entryFiles = new Set<string>();
  const hopTargets = new Set<string>();
  // Route registrations whose handler is imported from another module, resolved after the walk.
  const pendingRefs: { ref: PendingHandlerRef; from: string }[] = [];
  let unresolvedHandlerRefs = 0;
  const parsedTargets = new Map<string, ReturnType<typeof parseHandlerModule>>();
  // Per parsed file: its routers, their exports and mounts; and every route registration's receiver.
  const mountFacts = new Map<string, MountFacts>();
  const registered: { ep: Endpoint; file: string; receiver: string; rootOnly?: boolean }[] = [];
  let libraryRouteCount = 0;
  let libraryRoutesOmitted = 0;
  // The route tables apply by the version installed, so the lockfile is read before any file is.
  await loadInstalledVersions(cwd, files, [...new Set(LIBRARY_ROUTE_TABLES.flatMap((t) => Object.keys(t.versions)))], graph);

  for (const file of files) {
    try {
      const text = readFileSync(file, 'utf8');
      const relFile = relative(cwd, file);
      sourceBytes += text.length;
      // A single-file component contributes its imports, not endpoints: only its script is JavaScript.
      if (isComponentFile(file)) {
        componentFiles++;
        preFiltered++;
        const script = componentScript(text, file);
        const scanned = script === null ? null : scanFileImports(script, ts);
        if (scanned === null) importScanFailures++;
        else imports.add(relFile, scanned, false);
        if (script !== null) unresolvableImports += countUnresolvableImports(script, ts);
        continue;
      }
      // Imports are collected from EVERY file, entry point or not: the data layer of an AI-built app
      // usually lives in a file with no handler in it, so a pre-filtered file is exactly where the
      // interesting dependency is imported.
      if (!hasEntrySignal(text) && !isPagesApiFile(relFile)) {
        preFiltered++;
        const scanned = scanFileImports(text, ts);
        if (scanned === null) importScanFailures++; // this file's imports are unknown, not empty
        else imports.add(relFile, scanned, false);
        imports.add(relFile, loadedByName(text), false);
        unresolvableImports += countUnresolvableImports(text, ts);
        continue;
      }
      parsed++;
      entryFiles.add(file);
      // Coordinates are only valid for the exact file content they were derived from.
      const fingerprint = createHash('sha256').update(text).digest('hex').slice(0, 16);
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, guessScriptKind(ts, file));
      const bindings = buildModuleBindings(sf, ts);
      for (const specifier of bindings.imports) {
        if (!specifier.startsWith('.')) continue; // node_modules is not this app's surface
        const target = graph.resolveLocal(file, specifier);
        if (target !== undefined) hopTargets.add(target);
      }
      imports.add(relFile, collectFileImports(sf, ts), true);
      imports.add(relFile, loadedByName(text), false);
      // Counted on this path too. A parsed file is not a covered file: `collectFileImports` requires a
      // string-literal specifier, so a computed require in an entry file is just as unattributable as
      // one in a pre-filtered file — and this is the path where it is easiest to assume otherwise.
      unresolvableImports += countUnresolvableImports(text, ts);
      const ctx = { file, owner: relFile, graph };
      // The ctx reaches helper summaries too, so a same-file helper using an imported client resolves.
      // The file-wide invocation inventory rides the parse already used for sinks. Recognized handlers
      // are then scanned separately for request-input links to those calls.
      const called = collectInvocations(sf, ts, bindings, ctx);
      invocations.add(called.invocations);
      calls.total += called.counts.total;
      calls.dependency += called.counts.dependency;
      calls.local += called.counts.local;
      calls.ambiguous += called.counts.ambiguous;
      const localSinks = collectLocalSinks(sf, ts, bindings, ctx);
      const discovery: HandlerDiscovery = {
        pending: [],
        unresolved: 0,
        loadWrapper(ref) {
          const target = graph.resolveLocal(file, ref.specifier);
          const parsedTarget = target ? handlerModule(target) : null;
          return parsedTarget ? findImportedHandler(parsedTarget.sf, ts, ref) : undefined;
        },
      };
      const facts = collectMountFacts(sf, ts, bindings);
      const found = extractFromFile(sf, ts, localSinks, bindings, ctx, discovery, facts.routers);
      const implicitHead = appRoot ? implicitNextHead(sf, ctx, appRoot, ts) : undefined;
      if (implicitHead) frameworkRoutes.push({ endpoint: implicitHead, file: relFile, fingerprint });
      for (const ref of discovery.pending) pendingRefs.push({ ref, from: file });
      unresolvedHandlerRefs += discovery.unresolved;
      // Keyed by absolute path: graph.resolveLocal answers absolute, and `--dir` may be relative.
      mountFacts.set(resolve(file), facts);
      for (const ep of found) {
        if (ep.entryKind === 'library-route' && libraryRouteCount++ >= MAX_LIBRARY_ROUTES_PER_MAP) {
          libraryRoutesOmitted++;
          continue;
        }
        const added = addEndpoint(ep, relFile, fingerprint);
        const receiver = endpointReceiver.get(ep);
        if (receiver) registered.push({ ep: added, file: resolve(file), receiver, ...(rootOnlyRoutes.has(ep) ? { rootOnly: true } : {}) });
      }
    } catch (e) {
      // The fail-open below is right for production but hides bugs during development: a crash in the
      // extractor looks identical to an unparseable file. PS_MAP_DEBUG surfaces it.
      if (typeof process !== 'undefined' && process.env?.PS_MAP_DEBUG) console.error('[patchstack] map error', file, e);
      // Fail-open: one unreadable/unparseable file must never kill the whole map.
      failed.push(relative(cwd, file));
    }
  }

  // --- handlers registered by reference ---------------------------------------
  // `router.get('/users/:id', ctrl.getUser)`: the route is declared in the file above, the handler lives in
  // a module it imports. Read the handler where it is written, with that module's imports, so its inputs,
  // sinks and flows are the handler's own. Follow one local import in the project.
  let referencedHandlers = 0;
  for (const { ref, from } of pendingRefs) {
    const target = graph.resolveLocal(from, ref.specifier);
    if (target === undefined) { unresolvedHandlerRefs++; continue; }
    const parsedTarget = handlerModule(target);
    const fn = parsedTarget ? findImportedHandler(parsedTarget.sf, ts, ref) : undefined;
    if (!parsedTarget || !fn) { unresolvedHandlerRefs++; continue; }
    try {
      const ep = referencedHandlerEntry(ref, fn, ts, parsedTarget.localSinks, parsedTarget.bindings, parsedTarget.ctx);
      const added = addEndpoint(ep, relative(cwd, target), parsedTarget.fingerprint);
      // The prefix belongs to where the route was REGISTERED, not where its handler is written.
      if (ref.receiver) registered.push({ ep: added, file: resolve(from), receiver: ref.receiver });
      referencedHandlers++;
    } catch (e) {
      if (typeof process !== 'undefined' && process.env?.PS_MAP_DEBUG) console.error('[patchstack] map handler error', target, e);
      unresolvedHandlerRefs++;
    }
  }

  function handlerModule(target: string) {
    if (!parsedTargets.has(target)) parsedTargets.set(target, parseHandlerModule(target));
    return parsedTargets.get(target) ?? null;
  }

  function parseHandlerModule(target: string) {
    try {
      const text = readFileSync(target, 'utf8');
      const sf = ts.createSourceFile(target, text, ts.ScriptTarget.Latest, true, guessScriptKind(ts, target));
      const bindings = buildModuleBindings(sf, ts);
      const ctx = { file: target, owner: relative(cwd, target), graph };
      return {
        sf, bindings, ctx,
        localSinks: collectLocalSinks(sf, ts, bindings, ctx),
        fingerprint: createHash('sha256').update(text).digest('hex').slice(0, 16),
      };
    } catch (e) {
      if (typeof process !== 'undefined' && process.env?.PS_MAP_DEBUG) console.error('[patchstack] map handler error', target, e);
      return null;
    }
  }

  function addEndpoint(ep: Omit<Endpoint, 'file'>, relFile: string, fingerprint: string): Endpoint {
    const links = ep.dependencyInputFlows ?? [];
    const remaining = Math.max(0, MAX_DEPENDENCY_INPUT_FLOWS_PER_MAP - dependencyInputFlowCount);
    if (links.length > remaining) {
      ep.dependencyInputFlows = links.slice(0, remaining);
      ep.dependencyInputFlowsTruncated = true;
    }
    dependencyInputFlowCount += ep.dependencyInputFlows?.length ?? 0;
    const bounded = boundUnprovenFlows(ep.flows, Math.max(0, MAX_UNPROVEN_FLOWS_PER_MAP - unprovenFlowCount));
    if (bounded.truncated) {
      ep.flows = bounded.flows;
      ep.flowsTruncated = true;
    }
    unprovenFlowCount += ep.flows.filter((f) => !isProvenFlow(f.confidence)).length;
    // A FILE-BASED route handler carries its URL path in its location, not in the code, so derive
    // it here — without this a rule can only be param-pinned, never route-scoped (`when.path`).
    if (ep.route === undefined && ep.entryKind === 'edge-function') {
      const fn = functionNameFromPath(relFile);
      if (fn) ep.route = '/' + fn; // how the platform invokes it (…/functions/v1/<name>)
    }
    // A server action has no URL of its own: it is posted to whichever page renders it, so its file
    // location names no route, and a route scope derived from it would never match its traffic.
    if (ep.route === undefined && ep.entryKind === 'route-handler') {
      const derived = routeFromFilePath(relFile);
      if (derived.route) {
        ep.route = derived.route;
        if (derived.dynamic) ep.routeDynamic = true;
      }
    }
    const added: Endpoint = { ...ep, file: relFile, fingerprint };
    endpoints.push(added);
    return added;
  }

  // Preserve explicit endpoints when a large map reaches its document budget.
  for (const { endpoint, file, fingerprint } of frameworkRoutes) addEndpoint(endpoint, file, fingerprint);

  // --- router mount prefixes ----------------------------------------------------
  // Applied after every route is known, since a router and its mount usually live in different files.
  let untracedReceivers = 0;
  let unknownMountRoutes = 0;
  let truncatedMountRoutes = 0;
  {
    const prefixesOf = createMountResolver(
      mountFacts,
      (fromFile, spec) => {
        const target = graph.resolveLocal(fromFile, spec);
        return target === undefined ? undefined : resolve(target);
      },
      (file) => {
        try {
          const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, guessScriptKind(ts, file));
          return collectMountFacts(sf, ts, buildModuleBindings(sf, ts));
        } catch {
          return undefined;
        }
      },
    );
    for (const { ep, file, receiver, rootOnly } of registered) {
      if (ep.route === undefined) continue;
      const prefixes = prefixesOf(file, receiver);
      // A library route's path is only as certain as the router it is registered on: one the map cannot
      // trace may be mounted anywhere, so it gets no route rather than the bare registration path.
      if (prefixes === undefined && !ep.libraryRoute) {
        untracedReceivers++;
        continue;
      }
      // A table route matched against the whole URL holds only where its router is served at the root.
      const movedOffRoot = rootOnly === true && prefixes !== null && prefixes !== undefined && prefixes.some((p) => p !== '');
      if (prefixes === null || prefixes === undefined || movedOffRoot) {
        if (prefixes === null) unknownMountRoutes++;
        delete ep.route;
        delete ep.routeDynamic;
        if (ep.libraryRoute) ep.libraryRoute.pathDynamic = true;
        for (const flow of ep.flows) {
          flow.ruleGeneratable = false;
          flow.ruleGeneratableReasons = [...(flow.ruleGeneratableReasons ?? []), 'router mount path is unknown'];
        }
        continue;
      }
      if (prefixes.length > MAX_MOUNT_PREFIXES) truncatedMountRoutes++;
      const nonEmpty = prefixes.filter((p) => p !== '');
      if (nonEmpty.length === 0) continue;
      const original = ep.route;
      const [first, ...rest] = prefixes.slice(0, MAX_MOUNT_PREFIXES);
      const place = (target: Endpoint, prefix: string) => {
        target.route = joinPath(prefix, original);
        if (target.name === original) target.name = target.route;
      };
      // The same router mounted at more than one prefix serves the route at each of them.
      for (const prefix of rest) {
        const copy: Endpoint = { ...ep };
        place(copy, prefix);
        endpoints.push(copy);
      }
      place(ep, first!);
    }
  }

  // --- one hop: the local modules an entry file imports ----------------------
  // An entry file's dependency calls are usually not written IN the entry file. `src/server.js` imports
  // `loadConfig` from `./config`, and the `JSON5.parse(...)` call lives in config.js — a file with no entry
  // signal, so the walk above only scanned its imports. Reading the call from the file it is written in is
  // the difference between reporting the API an advisory names and reporting nothing about it.
  //
  // ONE hop, from entry files only, invocations only: no sinks, no endpoints, no recursion into what the
  // hop file itself imports. The bound is structural — reachable from an entry by a relative import —
  // rather than a file budget, so coverage is predictable from the app's shape instead of from its size.
  let hopParsed = 0;
  let hopFailures = 0;
  for (const target of hopTargets) {
    if (entryFiles.has(target)) continue; // already collected above, along with its endpoints
    try {
      const text = readFileSync(target, 'utf8');
      const sf = ts.createSourceFile(target, text, ts.ScriptTarget.Latest, true, guessScriptKind(ts, target));
      const bindings = buildModuleBindings(sf, ts);
      // `owner` is the hop file, so a site points at the line that makes the call rather than at the
      // entry file that reaches it. A coordinate naming the wrong file cannot be checked by hand.
      const called = collectInvocations(sf, ts, bindings, { file: target, owner: relative(cwd, target), graph });
      invocations.add(called.invocations);
      calls.total += called.counts.total;
      calls.dependency += called.counts.dependency;
      calls.local += called.counts.local;
      calls.ambiguous += called.counts.ambiguous;
      hopParsed++;
    } catch (e) {
      if (typeof process !== 'undefined' && process.env?.PS_MAP_DEBUG) console.error('[patchstack] map hop error', target, e);
      // Fail-open, and counted: these files were already read once for their imports, so they must NOT
      // join `failed` (that would double-count the skip and flip the import-completeness flag over a
      // gap that belongs to a different question).
      hopFailures++;
    }
  }

  notes.push('Static analysis is best-effort — this is the DETECTED surface, not a proof of completeness.');
  if (unknownMountRoutes > 0) {
    notes.push(`${unknownMountRoutes} route(s) are registered on a router whose mount point could not be found statically (a dynamic prefix, or a mount in code the map did not read). Their registration names remain in the inventory without resolved route coordinates.`);
  }
  if (untracedReceivers > 0) {
    notes.push(`${untracedReceivers} route(s) retain their registration path because the map could not trace the receiver to an app or router. Verify the deployed path before using these coordinates.`);
  }
  if (truncatedMountRoutes > 0) {
    notes.push(`${truncatedMountRoutes} route(s) have more than ${MAX_MOUNT_PREFIXES} mount paths. The map records the first ${MAX_MOUNT_PREFIXES} paths per route.`);
  }
  const libraryRoutes = endpoints.filter((e) => e.entryKind === 'library-route');
  if (libraryRoutes.length > 0) {
    const dynamic = libraryRoutes.filter((e) => e.libraryRoute?.pathDynamic).length;
    notes.push(`${libraryRoutes.length} route(s) are registered by library calls rather than handlers in app source (\`entryKind: 'library-route'\`)${dynamic > 0 ? `; ${dynamic} of them have a route that could not be established statically and carry no route coordinate` : ''}.`);
  }
  if (libraryRoutesOmitted > 0) {
    notes.push(`${libraryRoutesOmitted} more route(s) registered by library calls were left out: the map carries at most ${MAX_LIBRARY_ROUTES_PER_MAP}.`);
  }
  if (unresolvedHandlerRefs > 0) {
    notes.push(`${unresolvedHandlerRefs} route(s) have a handler that could not be traced statically, including unresolved references or wrappers. Their request inputs are unknown.`);
  }
  const builtHandlers = endpoints.filter((e) => e.handlerCall);
  if (builtHandlers.length > 0) {
    const tables = builtHandlers.filter((e) => e.handlerCall?.registrar);
    const dynamicTables = tables.filter((e) => e.handlerCall?.pathDynamic).length;
    notes.push(`${builtHandlers.length} route(s) are served by a handler a library call built rather than a function in app source (\`handlerCall\`): the route is known, the inputs are not, and there are no flows.${tables.length > 0 ? ` ${tables.length} of them serve a library's fixed route table, emitted as \`library-route\` endpoints${dynamicTables > 0 ? `, except for ${dynamicTables} whose routes could not be established statically (\`handlerCall.pathDynamic\`)` : ''}.` : ''}`);
  }
  notes.push('`inputs` and `sinks` are INVENTORIES (both present in the handler). Only `flows` asserts that an input reaches a sink: require confidence "exact-local" or "transformed-local" before pinning a rule, and identify the input by `inputId` — a field NAME can occur in more than one request namespace.');
  if (dependencyInputFlowCount > 0) {
    notes.push('`dependencyInputFlows` records request inputs observed in arguments of dependency API calls. This is weaker than a modeled sink: it does not establish what the dependency does internally or authorize a blocking rule. Absence is not evidence that no such call exists.');
  }
  notes.push('Sinks are followed into same-file helpers and ONE hop into an imported relative module (a dependency\u2019s internals are not followed); deeper or dynamic indirection is not traced. Sinks inside declared-but-uncalled local functions are excluded.');
  notes.push('A sink `package` is resolved from the file’s imports (`attribution: "import"`) or inferred from another import in the same file (`"inferred"`); an inferred package is a hint for a reviewer, not evidence about the receiver, and never licenses a rule.');
  if (!options.followSymlinks) notes.push('Symlinks leaving the project directory were not followed (use --follow-symlinks to include them).');
  if (failed.length > 0) {
    const sample = failed.slice(0, 5).join(', ');
    notes.push(`${failed.length} file(s) could not be analyzed and were skipped (fail-open): ${sample}${failed.length > 5 ? ', …' : ''}.`);
  }
  const unresolved = endpoints.filter((e) => e.inputsResolved === false && !e.handlerCall).length;
  const truncatedDependencyFlows = endpoints.filter((e) => e.dependencyInputFlowsTruncated).length;
  if (truncatedDependencyFlows > 0) {
    notes.push(`${truncatedDependencyFlows} endpoint(s) had more dependency-input links than the bounded map carries; those endpoint records are marked dependencyInputFlowsTruncated.`);
  }
  const truncatedFlows = endpoints.filter((e) => e.flowsTruncated).length;
  if (truncatedFlows > 0) {
    notes.push(`${truncatedFlows} endpoint(s) had more unproven flows than the bounded map carries; those endpoint records are marked flowsTruncated. Every proven flow is kept.`);
  }
  if (unresolved > 0) {
    notes.push(`${unresolved} endpoint(s) declare an input validator that could not be statically parsed — their inputs are UNKNOWN, not empty (marked inputsResolved: false).`);
  }
  const heuristicOnly = endpoints.filter((e) => e.sinks.length > 0 && e.inputs.length > 0 && !e.flows.some((f) => isProvenFlow(f.confidence))).length;
  if (heuristicOnly > 0) {
    notes.push(`${heuristicOnly} endpoint(s) have inputs and sinks but no proven data link — their flows say "may reach", not "does reach" (see each flow's confidence).`);
  }
  if (componentFiles > 0) {
    notes.push(`${componentFiles} single-file component(s) (.vue, .svelte, .astro) were scanned for imports only. Code in their script blocks and Astro frontmatter can run on the server, but it is not analyzed for endpoints, inputs or sinks.`);
  }
  if (endpoints.length === 0) notes.push('No recognized server-side entry points found under the analyzed roots.');

  // A sibling whose source is on disk is walked like the app's own code, for its imports and its dependency
  // calls (no endpoints: a library package registers no routes of its own). One that can't be located, or
  // whose walk hits a gap, stays a gap. Siblings' own workspace dependencies are followed too, bounded.
  const unwalkedSiblings = new Set<string>();
  const walkedSiblings = new Set<string>();
  const siblingQueue = localPackageSourcesOutside(cwd, boundary).map((p) => ({ ...p, depth: 0 }));
  const packageBoundary = siblingQueue.length > 0 ? localPackageBoundary(boundary) : boundary;
  const siblingResults = new Map<string, boolean>();
  while (siblingQueue.length > 0) {
    const sibling = siblingQueue.shift()!;
    if (sibling.dir === null || (!options.followSymlinks && !isInside(sibling.dir, packageBoundary))) {
      unwalkedSiblings.add(sibling.name);
      continue;
    }
    // The same dependency name can resolve to distinct source trees in different packages.
    const existing = siblingResults.get(sibling.dir);
    if (existing !== undefined) {
      (existing ? walkedSiblings : unwalkedSiblings).add(sibling.name);
      continue;
    }
    if (sibling.depth > 3) {
      unwalkedSiblings.add(sibling.name);
      continue;
    }
    const complete = walkSibling(sibling.dir);
    siblingResults.set(sibling.dir, complete);
    (complete ? walkedSiblings : unwalkedSiblings).add(sibling.name);
    for (const next of localPackageSourcesOutside(sibling.dir, boundary)) siblingQueue.push({ ...next, depth: sibling.depth + 1 });
  }
  const outsidePackages = [...unwalkedSiblings].sort();
  if (walkedSiblings.size > 0) {
    notes.push(`Workspace package(s) outside the mapped directory were read for their imports and dependency calls: ${[...walkedSiblings].sort().join(', ')}. Their files appear in import sites with paths relative to the mapped directory.`);
  }

  function walkSibling(dir: string): boolean {
    let real = dir;
    try { real = realpathSync(dir); } catch { return false; }
    const siblingStats: WalkStats = { discovered: 0, unwalked: 0, skippedWithSource: [], skippedUnknown: 0 };
    const siblingFiles = collectSources(real, real, { followOutside: false }, [], new Set(), siblingStats);
    let complete = siblingStats.unwalked === 0 && siblingStats.skippedWithSource.length === 0 && siblingStats.skippedUnknown === 0;
    for (const file of siblingFiles) {
      try {
        const text = readFileSync(file, 'utf8');
        const relFile = relative(boundary, file); // Both paths are resolved by the walk.
        if (isComponentFile(file)) {
          const script = componentScript(text, file);
          const scanned = script === null ? null : scanFileImports(script, ts);
          if (scanned === null) complete = false;
          else imports.add(relFile, scanned, false);
          if (script !== null && countUnresolvableImports(script, ts) > 0) complete = false;
          continue;
        }
        const scanned = scanFileImports(text, ts);
        if (scanned === null) { complete = false; continue; }
        imports.add(relFile, scanned, false);
        imports.add(relFile, loadedByName(text), false);
        if (countUnresolvableImports(text, ts) > 0) complete = false;
        const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, guessScriptKind(ts, file));
        const called = collectInvocations(sf, ts, buildModuleBindings(sf, ts), { file, owner: relFile, graph });
        invocations.add(called.invocations);
      } catch (e) {
        if (typeof process !== 'undefined' && process.env?.PS_MAP_DEBUG) console.error('[patchstack] map sibling error', file, e);
        complete = false;
      }
    }
    return complete;
  }

  const importList = imports.list();
  const unmodelled = importList.filter((d) => d.recognizedSinkKinds.length === 0).length;
  // A file we could not read is a file whose imports we do not know — the same unknown as a failed scan.
  // An unwalked subtree is the quietest gap of the three: it produces no file, so no counter moves and
  // the tree just looks smaller. It has to be part of this or the flag certifies an inventory with a
  // hole in it.
  // Two kinds of gap, one flag. ENVIRONMENTAL gaps (unread, unscanned, unwalked) might close on a
  // re-run with different permissions; an INHERENT gap — a specifier computed at runtime — never will,
  // because no static pass can resolve it. Both make the inventory incomplete, so both clear the flag;
  // they are reported apart so a reviewer can tell "try again" from "this app cannot be answered
  // statically" instead of re-running against a permanent property of the source.
  // Relativized once: `WalkStats` carries these as absolute paths (see its doc), and both the coverage
  // field and the note below would otherwise ship the user's filesystem layout to the server.
  const skippedDirsWithSource = stats.skippedWithSource.map((d) => relative(cwd, d));
  const importCoverageGaps = {
    unreadableFiles: failed.length,
    unscannableFiles: importScanFailures,
    unwalkedPaths: stats.unwalked,
    unresolvableImports,
    // A directory skipped by NAME that turned out to hold source. It moved no other counter, so before
    // this an app whose server lived under `vendor/` was indistinguishable from one with no such
    // directory — and the inventory still claimed to be complete.
    skippedDirsWithSource,
    skippedDirsUnsettled: stats.skippedUnknown,
  };
  // Workspace packages the app depends on but this walk never entered. Only present when there are some,
  // so a map with none is byte-identical to one from before the field existed.

  const environmentalGaps =
    failed.length + importScanFailures + stats.unwalked + stats.skippedWithSource.length + stats.skippedUnknown
    + outsidePackages.length;
  const importsComplete = environmentalGaps === 0 && unresolvableImports === 0;
  const skipped = describeSkippedDirs(cwd, stats);
  const sourceRoots = sourceRootsOf(cwd, files);
  const onlyIgnoredBuildOutput =
    failed.length + importScanFailures + stats.unwalked + unresolvableImports + outsidePackages.length === 0
    && skipped.truncated === 0
    && skipped.dirs.every((d) => d.gitignored && (d.kind === 'build-output' || d.kind === 'tool-cache'))
    && sourceRoots.length > 0;
  // The reasons are added only to an incomplete inventory, so a complete map is byte-identical to one
  // from before they existed and keeps its build identity.
  const gaps = {
    ...importCoverageGaps,
    ...(outsidePackages.length > 0 ? { localPackagesOutside: outsidePackages } : {}),
    ...(importsComplete ? {} : {
      ...(skipped.dirs.length > 0 ? { skippedDirs: skipped.dirs } : {}),
      ...(skipped.truncated > 0 ? { skippedDirsTruncated: skipped.truncated } : {}),
      sourceRoots,
      importsCompleteExceptIgnoredBuildOutput: onlyIgnoredBuildOutput,
    }),
  };
  notes.push('`imports` lists every package the app imports, from ALL source files — not only files holding an entry point. Absence of a SINK for a package is never evidence; absence of the PACKAGE is evidence only when coverage.importsComplete is true.');
  notes.push(`${unmodelled} of ${importList.length} imported package(s) have no recognized sink family (recognizedSinkKinds: []). The extractor models a small set of API families, so for those packages it cannot tell whether input reaches them: a vulnerability in one must stay "needs review" and can never be closed as unreachable using this map.`);
  if (environmentalGaps > 0) {
    notes.push(`The import inventory is INCOMPLETE: ${failed.length} file(s) could not be read, ${importScanFailures} could not be scanned, and ${stats.unwalked} path(s) could not be walked at all (unreadable directory, broken link, or a symlink leaving the project). A package may therefore be imported without appearing in \`imports\`. Do not read a package's absence as "not imported" while coverage.importsComplete is false.`);
  }
  if (stats.skippedWithSource.length > 0) {
    notes.push(`${stats.skippedWithSource.length} director(ies) skipped by name hold source that was NOT analyzed: ${skippedDirsWithSource.slice(0, 10).join(', ')}${skippedDirsWithSource.length > 10 ? ', …' : ''}. The walk excludes these names because they are usually generated or vendored, which is a guess about where app source lives — and here the guess was wrong. Code in them can import, and serve, anything. Point the scan at the directory, or move the app source out of it, before reading any package's absence as evidence.`);
  }
  if (stats.skippedUnknown > 0) {
    notes.push(`${stats.skippedUnknown} skipped director(ies) could not be settled either way — the probe for source hit its budget or the directory could not be read. Counted against completeness deliberately: "we stopped looking" is not the same answer as "nothing there".`);
  }
  if (outsidePackages.length > 0) {
    notes.push(`The map could not fully inventory ${outsidePackages.length} declared local package(s) (${outsidePackages.slice(0, 10).join(', ')}). Run the map from the workspace root to include in-workspace sources.`);
  }
  if (unresolvableImports > 0) {
    notes.push(`The import inventory is INCOMPLETE for a reason no re-run can fix: ${unresolvableImports} import(s) do not name a resolvable module — either the specifier is computed at runtime (\`require(REGISTRY[kind])\`) or the loader itself was aliased (\`const r = require\`), so which package is loaded is not knowable from the source. Those imports appear NOWHERE in \`imports\` — not as an unresolved entry, simply absent — so a package's absence is not evidence of it being unused. This is a property of the application's code, not a scan failure. Reported conservatively: an aliased loader counts even if every call through it uses a literal.`);
  }

  const invocationList = invocations.list();
  if (invocationList.length > 0 || parsed > 0) {
    notes.push(`\`apiInvocations\` records ${invocationList.length} dependency API call(s) resolved from ${parsed} entry file(s) plus ${hopParsed} local module(s) they import directly. POSITIVE EVIDENCE ONLY: a package missing from it may still have its API called — see coverage.apiInventoryLimitations.`);
  }
  if (hopFailures > 0) {
    notes.push(`${hopFailures} local module(s) imported by an entry file could not be parsed, so any dependency call written in them is missing from \`apiInvocations\`.`);
  }

  // Node-only and best-effort: the map runs in a build, but the runtime this file belongs to must stay
  // edge-safe, so nothing here may assume `process`.
  //
  // Two numbers, because the obvious one is not the one a performance decision needs. `memoryUsage().rss`
  // is the resident size AT THIS MOMENT — after extraction, with the walk's garbage possibly already
  // collected — so calling it a peak would overstate what it measures. `resourceUsage().maxRSS` is a real
  // high-water mark, but for the whole process (it includes loading TypeScript), so it is an upper bound on
  // the cost of running `map` rather than extraction's own peak. Both are reported and both are labelled
  // for what they are.
  let rssBytes;
  let peakRssBytes;
  try {
    if (typeof process !== 'undefined') {
      if (typeof process.memoryUsage === 'function') rssBytes = process.memoryUsage().rss;
      if (typeof process.resourceUsage === 'function') {
        const maxRssKb = process.resourceUsage().maxRSS; // kilobytes, per Node's docs
        if (typeof maxRssKb === 'number' && maxRssKb > 0) peakRssBytes = maxRssKb * 1024;
      }
    }
  } catch { /* not available */ }

  const deploymentShapes = detectDeploymentShapes(cwd, { boundary, followOutside: options.followSymlinks });
  // Emitted UNCONDITIONALLY, and the empty case is the one that needs it most: an empty list is the only
  // state a consumer could read as "this app has no server", and a JSON reader sees none of the type
  // documentation that says otherwise. Attaching the caveat only when something was found put the warning
  // everywhere except the case it warns about.
  notes.push(deploymentShapes.length === 0
    ? '`deploymentShapes` is EMPTY: no deployment artifact was recognized. That is not evidence the app has no server-side runtime — a serverless handler this analysis cannot parse produces no endpoint and looks identical to an app that has none, and entry-point recognition has no completeness flag (coverage.importsComplete covers the import inventory only). A definitive answer needs deployment or build attestation, which source analysis cannot supply.'
    : `\`deploymentShapes\` records ${deploymentShapes.length} deployment artifact(s) the project declares (${deploymentShapes.map((s) => s.shape).join(', ')}). POSITIVE EVIDENCE ONLY, and findings differ in strength: only \`runtime-entry\` (a worker entry, or a provider function directory with source) shows something that serves. \`deployment-config\` means the project deploys to a platform — a static site on Netlify has a \`netlify.toml\` — and \`layout\` (a root \`api/\` or \`functions/\` folder) is an ordinary application folder. Neither may on its own be read as a server runtime.`);

  // Classified from what was positively found: the endpoints above, the deployment artifacts, and the
  // manifest. Emitted with its evidence and its own caveat, in every state — the `unknown` and static
  // states are the ones a consumer could over-read, so neither travels without the sentence that bounds it.
  const serverSurface = classifyServerSurface(cwd, endpoints.length, deploymentShapes, ts);
  notes.push(surfaceNote(serverSurface));

  // Fitted to the size the Patchstack API accepts, so a large app still sends a (bounded) map.
  return budgetDocument({
    version: 3,
    framework,
    deploymentShapes,
    serverSurface,
    endpoints,
    imports: importList,
    apiInvocations: invocationList,
    coverage: {
      adapter: 'agnostic-v1',
      filesDiscovered: stats.discovered,
      filesParsed: parsed,
      filesPreFiltered: preFiltered,
      filesHopParsed: hopParsed,
      filesSkipped: failed.length,
      pathsUnwalked: stats.unwalked,
      importsComplete,
      importCoverageGaps: gaps,
      apiInvocations: invocationList.length,
      callsTotal: calls.total,
      callsDependency: calls.dependency,
      callsLocal: calls.local,
      callsAmbiguous: calls.ambiguous,
      sourceBytes,
      analysisMs: Date.now() - startedAt,
      ...(rssBytes !== undefined ? { rssBytes } : {}),
      ...(peakRssBytes !== undefined ? { peakRssBytes } : {}),
      // The list IS the partiality statement. There is deliberately no `apiInventoryComplete`: parsing
      // every file would raise recall without removing any of these, so no parsing budget could make an
      // absent invocation mean "not called".
      apiInventoryLimitations: [
        'only files carrying an entry-point signal, and the local modules they import directly, are parsed — a call two hops away is unseen',
        'a computed callee or property (`client[name]()`) cannot be resolved to an API',
        'a dynamic import()/require() with a non-literal specifier is not traced',
        'reflection, generated code, and syntax that fails to parse are invisible',
        'a receiver reached through more than one local hop, or through dependency injection, is not followed',
      ],
      roots: ['.'],
      notes,
    },
  });
}


function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Re-exported so `./extract.js` stays the directory's entry point for consumers and tests.
export { runtimeCoordinate } from './coordinates.js';
export { functionNameFromPath, routeFromFilePath } from './routes.js';
export type { WalkStats } from './sources.js';
export type { ModuleGraph } from './sinks.js';

const SKIPPED_DIRS_CAP = 50;
const SOURCE_ROOTS_CAP = 20;

/** The skipped directories that count against completeness, repo-relative, with what is known about each. */
function describeSkippedDirs(cwd: string, stats: WalkStats): { dirs: SkippedDirGap[]; truncated: number } {
  const ignored = createGitignoreMatcher(cwd);
  const all: SkippedDirGap[] = [
    ...stats.skippedWithSource.map((d) => ({ dir: d, holdsSource: true as const })),
    ...(stats.skippedUnknownDirs ?? []).map((d) => ({ dir: d, holdsSource: 'unknown' as const })),
  ]
    .map(({ dir, holdsSource }) => {
      const rel = relative(cwd, dir).split(sep).join('/');
      return { path: rel, kind: skippedDirKind(basename(dir)), gitignored: ignored(relative(cwd, dir)), holdsSource };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { dirs: all.slice(0, SKIPPED_DIRS_CAP), truncated: Math.max(0, all.length - SKIPPED_DIRS_CAP) };
}

/** The first path segment of every walked source file inside the project, `.` for files at its root. */
function sourceRootsOf(cwd: string, files: string[]): string[] {
  const roots = new Set<string>();
  for (const file of files) {
    const rel = relative(cwd, file);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
    const parts = rel.split(sep);
    roots.add(parts.length === 1 ? '.' : parts[0]!);
  }
  return [...roots].sort().slice(0, SOURCE_ROOTS_CAP);
}
