import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { findRulesFile, ruleBundleOf } from './build-stamp.js';
import { writeProjectFileSync } from './safe-file.js';
import { siteFieldProblem } from './protect/probes/site.js';

/** Starter signatures shipped with every guard. They stay in the file whatever the site's rules are. */
const STARTER_PREFIX = 'ps-fallback-';

const COMMENT =
  "Patchstack rules for this site, refreshed from the project's workspace, used until the running guard " +
  "fetches live ones. _patchstack.rules_reader is a read-only credential for that fetch: it can read this " +
  "site's rules and nothing else. Server-side only — never import this file into browser code.";

export type BundledRulesResult = 'written' | 'unchanged' | 'skipped';

/**
 * How far behind the rules' real age the file's `_patchstack.fetched_at` stamp may fall before an otherwise
 * unchanged file is rewritten for it. Keeps a project that runs setup often from rewriting a committed file
 * on every run, while a guard reading the stamp sees an age at most this much too old.
 */
const STAMP_REFRESH_MS = 3_600_000;

/**
 * Whether this project keeps its guard's rules file current: it has a guard rules file, and has not
 * turned it off with `"bundleRules": false` in .patchstackrc.json.
 *
 * Decided from the project, not from which builder made it, so any builder that publishes from the
 * project files ships current rules and the read-only rules credential with its app.
 */
export function bundleRulesAllowed(cwd: string): boolean {
  try {
    const config = JSON.parse(readFileSync(join(cwd, '.patchstackrc.json'), 'utf8')) as { bundleRules?: unknown };
    if (config.bundleRules === false) return false;
  } catch {
    // No readable project config: nothing has turned it off.
  }

  return findRulesFile(cwd).kind === 'one';
}

/**
 * Put a site's current rules into the guard's own rules file, so a build made without the key ships them.
 *
 * The starter signatures already in the file are kept, the site's rules replace everything else, and any
 * other key (the map identity among them) is left as it is. With a rules-reader credential, that is
 * stored too, so the running guard can fetch rules that change after the build. When the rules service
 * last delivered or confirmed these rules is stamped as `_patchstack.fetched_at`, so a guard running them
 * can tell how old they are. Nothing is written when nothing changed but a stamp less than an hour old.
 */
export function writeBundledRules(
  cwd: string,
  live: { firewall?: unknown; whitelists?: unknown; whitelist_keys?: unknown; enforcement?: unknown; experimental_probes?: unknown; experimental_site?: unknown },
  rulesReader: string | null = null,
  fetchedAt: number | null = null,
): BundledRulesResult {
  const location = findRulesFile(cwd);
  if (location.kind !== 'one') return 'skipped';

  let raw: string;
  let current: Record<string, unknown>;
  try {
    raw = readFileSync(location.path, 'utf8');
    // A copied runtime cache entry is read as the bundle it carries, so this write leaves a plain rules file.
    const bundle = ruleBundleOf(JSON.parse(raw));
    if (bundle === null) return 'skipped';
    current = bundle;
  } catch {
    return 'skipped';
  }

  const id = (rule: unknown): string => (rule !== null && typeof rule === 'object' ? String((rule as { id?: unknown }).id ?? '') : '');
  const liveRules = Array.isArray(live.firewall) ? live.firewall : [];
  const liveIds = new Set(liveRules.map(id));
  const starter = (Array.isArray(current.firewall) ? current.firewall : []).filter(
    (rule) => id(rule).startsWith(STARTER_PREFIX) && !liveIds.has(id(rule)),
  );

  const next: Record<string, unknown> = {
    ...current,
    _comment: COMMENT,
    firewall: [...starter, ...liveRules],
    whitelists: Array.isArray(live.whitelists) ? live.whitelists : [],
    whitelist_keys: live.whitelist_keys !== null && typeof live.whitelist_keys === 'object' ? live.whitelist_keys : {},
  };
  if (typeof live.enforcement === 'string') next.enforcement = live.enforcement;
  // The site's probe rules, which the guard applies as it loads where it has fetched nothing yet. Where the
  // rules service sent none, none are kept: a withdrawn rule must not live on in the file.
  if (Array.isArray(live.experimental_probes) && live.experimental_probes.length > 0) next.experimental_probes = live.experimental_probes;
  else delete next.experimental_probes;
  // The site's hostnames and values travel with its probe rules.
  if (next.experimental_probes !== undefined && siteFieldProblem(live.experimental_site) === null) next.experimental_site = live.experimental_site;
  else delete next.experimental_site;
  // The read-only credential a guard without the site credential fetches live rules with. Beside the map
  // identity in the same namespace; a later run without one keeps whatever is there.
  const namespace = (): Record<string, unknown> =>
    next._patchstack !== null && typeof next._patchstack === 'object' ? (next._patchstack as Record<string, unknown>) : {};
  if (rulesReader !== null) next._patchstack = { ...namespace(), rules_reader: rulesReader };
  const priorStamp = Date.parse(String(namespace().fetched_at ?? ''));
  const given = typeof fetchedAt === 'number' && Number.isFinite(fetchedAt) && fetchedAt > 0 ? fetchedAt : null;
  // Never older than the stamp already in the file: a cache entry older than the last run is not news.
  const stamp = given !== null && Number.isFinite(priorStamp) && priorStamp > given ? priorStamp : given;
  if (stamp !== null) next._patchstack = { ...namespace(), fetched_at: new Date(stamp).toISOString() };

  const text = `${JSON.stringify(next, null, 2)}\n`;
  if (text === raw) return 'unchanged';
  // Only the stamp moved, and not by much: leave the file as it is.
  if (stamp !== null && Number.isFinite(priorStamp) && stamp >= priorStamp && stamp - priorStamp < STAMP_REFRESH_MS) {
    const unstamped = { ...next, _patchstack: { ...namespace(), fetched_at: new Date(priorStamp).toISOString() } };
    if (`${JSON.stringify(unstamped, null, 2)}\n` === raw) return 'unchanged';
  }
  writeProjectFileSync(cwd, location.path, text, { encoding: 'utf8' });

  return 'written';
}
