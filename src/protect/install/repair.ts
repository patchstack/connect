// The check every install and build makes: is the guard `protect` connected still connected? An app builder
// or a merge can rewrite a server file without our lines; the app then deploys as before, unprotected.
//
// It puts back only what Connect connected before: `protect` records that beside the rules' digests (see
// rules-record.ts). For an app set up before there was a record, a guard helper only one adapter writes, or
// a managed region left in the source, says so. Each repair is the installer's own edit, kept whole or taken
// back whole. Nothing here throws, and nothing is written where the guard is connected.

import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { buildsWithoutServer, classifyArchitecture } from '../../architecture.js';
import { lockFolder } from '../../probes/disk.js';
import { trackChanges, type Changes } from '../../safe-file.js';
import { probesSwitchedOffByEnvironment } from '../probes/switch.js';
import { wiredNextRoutes } from './adapters/next.js';
import { wiredReactRouterRoot } from './adapters/react-router.js';
import { findAppInstance } from './find-app.js';
import { genericVerify } from './generic.js';
import { brokenChecks, encoreApp, guardRecord, matchingAdapters, wireAdapters } from './index.js';
import { enclosingWorkspaceRoot, hasBuildPlugin, probeParts, probesOptedOut, wireProbes } from './probes.js';
import { guardFilesIn, readGuardRecord, readRulesRecord, recordGuard, RULES_RECORD } from './rules-record.js';
import { soundSource } from './sound-source.js';
import { sourceCompiler } from './syntax.js';
import { writtenFromTemplate } from './template-upgrade.js';
import type { Adapter, VerifyCheck } from './types.js';
import { collectProtectLog, read } from './util.js';
import { workspacePackageDirs } from './workspaces.js';
import { deploysWorker } from './wrangler-build.js';

export interface GuardRepair {
  /** Files changed, relative to where the command runs. */
  repaired: string[];
  /** Whether what was put back reaches only the next build (a step of the script already running). */
  nextBuild: boolean;
  /** What could not be put back, a few words each. */
  warnings: string[];
  /** Our lines in an app whose framework now builds without a server, which they can break. */
  serverless?: { setting: string; files: string[] };
}

const LOCK = '.patchstack-guard.lock';
const LOCK_WAIT_MS = 15_000;

/** Check the guard of the app at `cwd`, and at a workspace root of each package, and put back what is missing. */
export function repairGuard(cwd: string, options: { install: boolean }): GuardRepair {
  const total: GuardRepair = { repaired: [], nextBuild: false, warnings: [] };
  let apps: string[] = [];
  try {
    apps = [cwd, ...workspacePackageDirs(cwd)].filter((dir) => existsSync(join(dir, RULES_RECORD)) || guardFilesIn(dir).length > 0);
  } catch { /* no readable workspace */ }
  for (const dir of apps) {
    const rel = relative(cwd, resolve(dir)).replace(/\\/g, '/');
    // A generic guard at a workspace root is no request path where a package has the app.
    if (rel === '' && apps.length > 1 && matchingAdapters(dir).length === 0 && typeof readGuardRecord(dir) !== 'object') continue;
    const at = (file: string) => (rel === '' ? file : `${rel}/${file}`);
    let one: GuardRepair;
    try {
      one = collectProtectLog(() => repairAt(dir, options.install)).result;
    } catch (error) {
      one = { repaired: [], nextBuild: false, warnings: [`the guard could not be put back (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})`] };
    }
    total.repaired.push(...one.repaired.map(at));
    total.nextBuild ||= one.nextBuild;
    if (one.serverless) total.serverless = { setting: one.serverless.setting, files: [...(total.serverless?.files ?? []), ...one.serverless.files.map(at)] };
    total.warnings.push(...one.warnings.map((text) => (rel === '' ? text : `${rel}: ${text}`)));
  }
  return total;
}

const NOTHING: GuardRepair = { repaired: [], nextBuild: false, warnings: [] };

function repairAt(dir: string, install: boolean): GuardRepair {
  if (optedOut(dir) || readGuardRecord(dir) === 'removed') return NOTHING;
  const serverless = wiredWithoutServer(dir);
  return serverless === null ? repairServer(dir, install) : { ...repairServer(dir, install), serverless };
}

function wiredWithoutServer(dir: string): GuardRepair['serverless'] | null {
  for (const [framework, wired] of [['react-router', wiredReactRouterRoot], ['nextjs', wiredNextRoutes]] as const) {
    const setting = buildsWithoutServer(dir, framework);
    const files = setting === null ? [] : wired(dir);
    if (setting !== null && files.length > 0) return { setting, files };
  }
  return null;
}

function repairServer(dir: string, install: boolean): GuardRepair {
  // An image that installs before it copies the source has nothing to check yet; its build does.
  if (install && !hasSource(dir)) return NOTHING;
  const before = look(dir);
  if (!before.toDo) return { ...NOTHING, warnings: before.warnings };
  if (encoreApp(dir) !== null || ['none', 'elsewhere'].includes(classifyArchitecture(dir).requestPath)) return NOTHING;
  const release = takeLock(dir);
  if (release === null) return NOTHING;
  try {
    // Another build may have put it back while this one waited.
    const now = look(dir);
    return now.toDo ? putBack(dir, now) : { ...NOTHING, warnings: now.warnings };
  } finally {
    release();
  }
}

interface State {
  adapter: Adapter | null;
  /** Required checks that fail and mean the guard is not connected. */
  broken: VerifyCheck[];
  /** The installer adds something the guard does without. */
  add: boolean;
  /** Parts of the probe wiring that are gone, and whether they are known to have been there. */
  probes: string[];
  probesKnown: boolean;
  toDo: boolean;
  warnings: string[];
}

function look(dir: string): State {
  const verified = matchingAdapters(dir).map((adapter) => ({ adapter, result: adapter.verify(dir) }));
  const found = verified.find(({ result }) => brokenChecks(result).length === 0) ?? verified[0];
  const result = found?.result ?? genericVerify(dir);
  const adapter = found?.adapter ?? null;
  const broken = brokenChecks(result);
  const add = result.checks.some((check) => !check.ok && check.repair === 'add');
  const lost = broken.length === 0 ? missingProbes(dir, adapter) : { parts: [], known: false };
  return {
    adapter, broken, add, probes: lost.parts, probesKnown: lost.known,
    toDo: broken.length > 0 || add || lost.parts.length > 0,
    warnings: result.checks.filter((check) => !check.ok && check.repair === 'warn').map((check) => check.warning ?? (check.hint ?? check.label).split(/ — |: /)[0]!.replace('without one', 'without the guard')),
  };
}

function putBack(dir: string, before: State): GuardRepair {
  const disconnected = `the guard is not connected (${before.broken[0]?.label ?? ''})`;
  if (before.broken.length > 0 && (before.adapter === null || !connectedBefore(dir, before.adapter))) {
    // Said while something of the guard is there, or known to have been; the rest was deleted by hand.
    return typeof readGuardRecord(dir) === 'object' || guardFilesIn(dir).length > 0 || rulesLeft(dir) ? { ...NOTHING, warnings: [disconnected] } : NOTHING;
  }
  const out: GuardRepair = { repaired: [], nextBuild: false, warnings: before.warnings };
  const keep = (files: string[]) => out.repaired.push(...files.map((file) => relative(realpathSync(dir), file).replace(/\\/g, '/')).filter((file) => file !== RULES_RECORD && !out.repaired.includes(file)));

  let after = before;
  if (before.broken.length > 0 || (before.add && connectedBefore(dir, before.adapter!))) {
    const guard = trackChanges(() => {
      wireAdapters(dir, { repair: true });
      after = look(dir);
      return after.broken.length === 0;
    });
    // An app this root's guard is in, in a package that opted out.
    if (workspacePackageDirs(dir).some((member) => optedOut(member) && guard.files.some((file) => !relative(realpathSync(member), file).startsWith('..')))) {
      guard.undo();
      return NOTHING;
    }
    if (!guard.result || !allSound(dir, guard)) {
      guard.undo();
      return { ...out, warnings: [before.broken.length > 0 ? disconnected : 'some of the guard could not be put back', ...before.warnings] };
    }
    keep(guard.files);
    out.warnings = after.warnings;
  }

  if (after.probes.length > 0 && after.adapter !== null) {
    const { name } = after.adapter;
    const missing = after.probes;
    const probes = trackChanges(() => {
      wireProbes(dir, name);
      const parts = probeParts(dir);
      return missing.some((part) => parts.includes(part));
    });
    if (probes.result && allSound(dir, probes)) {
      keep(probes.files);
      // The package manager read the script before it ran this.
      out.nextBuild = missing.includes('step');
    } else {
      probes.undo();
      if (after.probesKnown) out.warnings = [...out.warnings, `dormant probes are not in the build (${missing.join(', ')})`];
    }
  }
  if (out.repaired.length > 0 && after.adapter !== null && readGuardRecord(dir) === undefined) recordGuard(dir, guardRecord(dir, after.adapter.name, true));
  return out;
}

/** The guard helper each adapter writes and no other does; NestJS shares the generic one, which proves nothing. */
const HELPERS: Record<string, (file: string) => string | null> = {
  express: (file) => `express-guard.${templateExtension(file)}`,
  fastify: (file) => `fastify-plugin.${templateExtension(file)}`,
  nextjs: (file) => (/patchstack\.next\.ts$/.test(file) ? 'next-guard.ts' : null),
  'react-router': () => 'react-router-guard.server.ts',
  'tanstack-supabase': () => 'guard.ts',
  'tanstack-start': () => 'fetch-guard.ts',
  'tanstack-start-middleware': () => 'fetch-guard.ts',
  vinext: () => 'fetch-guard.ts',
};
const templateExtension = (file: string): string => (file.endsWith('.mjs') ? 'js' : file.split('.').pop()!);

/** Whether Connect connected the guard at `dir` before: the record, or what an app set up before it still has. */
function connectedBefore(dir: string, adapter: Adapter): boolean {
  const record = readGuardRecord(dir);
  if (record !== undefined) return typeof record === 'object';
  if (guardFilesIn(dir).some((file) => {
    const template = HELPERS[adapter.name]?.(file);
    return template != null && writtenFromTemplate(dir, file, template);
  })) return true;
  return findAppInstance(dir, /^[ \t]*\/\/ (#region patchstack(?:-next-(?:composed|route)\b|[\w-]* \(managed by patchstack-connect protect))/m) !== null;
}

function rulesLeft(dir: string): boolean {
  try {
    return Object.keys(readRulesRecord(dir)).some((rules) => existsSync(join(dir, rules)));
  } catch {
    return false;
  }
}

/** What is gone of the probe wiring: against the record, else the half of it that is missing where the other is there. */
function missingProbes(dir: string, adapter: Adapter | null): { parts: string[]; known: boolean } {
  const none = { parts: [], known: false };
  if (adapter === null || probesOptedOut(dir) || probesSwitchedOffByEnvironment()) return none;
  const record = readGuardRecord(dir);
  const present = probeParts(dir);
  if (typeof record === 'object') return { parts: record.probes.filter((part) => !present.includes(part) && (part !== 'wrangler' || deploysWorker(dir))), known: true };
  if (record !== undefined || present.length === 0) return none;
  return { parts: (hasBuildPlugin(adapter.name) ? ['step', 'plugin'] : ['step']).filter((part) => !present.includes(part)), known: false };
}

/** `"repairGuard": false` in .patchstackrc.json, the app's or its workspace root's. */
function optedOut(dir: string): boolean {
  return [dir, enclosingWorkspaceRoot(dir)].some((at) => {
    try {
      return at !== null && (JSON.parse(read(join(at, '.patchstackrc.json'))) as { repairGuard?: unknown } | null)?.repairGuard === false;
    } catch {
      return false;
    }
  });
}

const SOURCE = /(?<!\.d|\.config)\.(?:[cm]?[jt]s|[jt]sx|svelte|astro|vue)$/;
const SOURCE_DIRS = ['src', 'app', 'pages', 'server', 'api', 'lib', 'routes'];

/** Whether the app's own source is here, not only its manifests and what Connect wrote. */
function hasSource(dir: string): boolean {
  const any = (at: string, depth: number): boolean => {
    let entries;
    try { entries = readdirSync(at, { withFileTypes: true }); } catch { return false; }
    return entries.some((entry) => entry.isFile()
      ? SOURCE.test(entry.name) && !/^(?:patchstack\.|instrumentation\.)/.test(entry.name)
      : entry.isDirectory() && depth > 0 && entry.name !== 'patchstack' && !entry.name.startsWith('.')
        && (at !== dir || SOURCE_DIRS.includes(entry.name)) && any(join(at, entry.name), depth - 1));
  };
  return any(dir, 5);
}

function allSound(dir: string, { files, before }: Changes): boolean {
  const ts = sourceCompiler(dir);
  return files.every((file) => {
    if (!existsSync(file)) return true;
    if (basename(file) === 'package.json') {
      try { JSON.parse(read(file)); return true; } catch { return false; }
    }
    return !SOURCE_OR_CONFIG.test(file) || (ts !== null && soundSource(ts, file, read(file), before(file)) !== null);
  });
}
const SOURCE_OR_CONFIG = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** The writes are atomic one by one; the lock keeps two builds of one folder from mixing theirs. Null: held too long. */
function takeLock(dir: string): (() => void) | null {
  let at: string | null = join(dir, 'node_modules');
  if (!existsSync(at)) {
    const root = enclosingWorkspaceRoot(dir);
    at = root === null ? null : join(root, 'node_modules');
  }
  if (at === null || !existsSync(at)) return () => {};
  try {
    return lockFolder(at, LOCK_WAIT_MS, LOCK);
  } catch (error) {
    // A folder this cannot write to: the lock is not what decides that.
    return (error as NodeJS.ErrnoException).code === undefined ? null : () => {};
  }
}
