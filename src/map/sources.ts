import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { ROUTE_CALL_RE } from './routes.js';
import type { DeploymentEvidence, DeploymentShape } from './types.js';

// Cheap textual pre-filter so we only parse files that could contain an entry point. Derived from the
// same list as the AST recognizer (see ROUTE_REGISTER_NAMES).
export function hasEntrySignal(text: string): boolean {
  return (
    text.includes('createServerFn') ||
    /\bexport\s+(async\s+)?(function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/.test(text) ||
    // `export const { GET, POST } = …` and `export { handler as GET }` / `export { GET } from '…'`.
    /\bexport\s+(const|let|var)\s*\{[^=]*\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b[^=]*\}\s*=/.test(text) ||
    /\bexport\s*\{[^}]*\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b[^}]*\}/.test(text) ||
    ROUTE_CALL_RE.test(text) ||
    text.includes("'use server'") || text.includes('"use server"') ||
    text.includes('Deno.serve') || /\bserve\s*\(/.test(text)
  );
}

export function detectFramework(cwd: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    const d = { ...pkg.dependencies, ...pkg.devDependencies };
    if (d['@tanstack/react-start'] || d['@tanstack/start'] || d['@tanstack/solid-start']) return 'tanstack-start';
    if (d['next']) return 'next';
    if (d['@sveltejs/kit']) return 'sveltekit';
    if (d['@nestjs/core']) return 'nestjs';
    if (d['fastify']) return 'fastify';
    if (d['express']) return 'express';
    if (d['hono']) return 'hono';
    if (d['koa'] || d['@koa/router'] || d['koa-router']) return 'koa';
  } catch { /* ignore */ }
  // A Deno/edge functions project may have no package.json at all.
  try {
    if (statSync(join(cwd, 'supabase', 'functions')).isDirectory()) return 'supabase-functions';
  } catch { /* not a supabase project */ }
  try {
    if (statSync(join(cwd, 'functions')).isDirectory()) return 'deno-functions';
  } catch { /* ignore */ }
  return 'unknown';
}

// Single-file components are source too: their script blocks import packages, and Astro frontmatter and
// SvelteKit/Nuxt component scripts can run on the server. They are scanned for imports only.
const isSourceFile = (name: string) => (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(name) && !name.endsWith('.d.ts')) || isComponentFile(name);

/** A `.vue`, `.svelte` or `.astro` single-file component. */
export const isComponentFile = (name: string) => /\.(vue|svelte|astro)$/.test(name);

/**
 * The script of a single-file component, with everything else blanked to spaces so offsets and line
 * numbers still point into the original file: every `<script>` block, plus an Astro file's `---`
 * frontmatter. Null when the component cannot be read reliably — an unterminated `<script>` or
 * frontmatter fence — because its imports are then unknown rather than absent.
 */
export function componentScript(text: string, file: string): string | null {
  const keep: Array<[number, number]> = [];
  if (file.endsWith('.astro')) {
    const open = /^﻿?\s*---[^\S\r\n]*\r?\n/.exec(text);
    if (open) {
      const start = open[0].length;
      const close = /\r?\n---[^\S\r\n]*(\r?\n|$)/g;
      close.lastIndex = start - 1;
      const end = close.exec(text);
      if (!end) return null;
      if (end.index > start) keep.push([start, end.index]);
    }
  }
  const opening = /<script\b[^>]*>/gi;
  for (let m = opening.exec(text); m; m = opening.exec(text)) {
    const start = m.index + m[0].length;
    const closing = /<\/script\s*>/gi;
    closing.lastIndex = start;
    const end = closing.exec(text);
    if (!end) return null;
    keep.push([start, end.index]);
    opening.lastIndex = end.index + end[0].length;
  }
  let out = text.replace(/[^\r\n]/g, ' ');
  for (const [start, end] of keep) out = out.slice(0, start) + text.slice(start, end) + out.slice(end);
  return out;
}

// Directories that never hold app source, so walking the whole project stays cheap. (We walk the whole
// project rather than `src` only: server entrypoints, route dirs and platform function dirs commonly
// live at the root — `server.ts`, `app/`, `api/`, `routes/`, `functions/`, `netlify/`, `supabase/`.)
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', 'public', 'static', 'assets',
  '.git', '.next', '.nuxt', '.svelte-kit', '.output', '.vercel', '.wrangler', '.turbo', '.cache',
  'vendor', 'tmp', 'temp', '__pycache__',
]);

/**
 * The only two exclusions that are DEFINITIONAL rather than a guess.
 *
 * `node_modules`: the import inventory answers "which packages does the app's own code import".
 * Dependency-internal imports are a different question with its own answer, so not walking it cannot
 * make this inventory wrong. Probing it would also cost more than the entire walk.
 *
 * `.git`: an object database. Its contents are compressed objects and packfiles, not modules any runtime
 * can load or serve, so nothing in it can be an import this inventory should have named.
 *
 * NOTHING ELSE qualifies, and dot-directories especially do not. `.output`, `.next`, `.svelte-kit`,
 * `.vercel`, `.wrangler` are build output — and a Nuxt production image legitimately contains only
 * `.output/server/*.mjs` and no `src/` at all, which is the same case that made the `dist` exemption
 * indefensible. `.turbo` and `.cache` can hold copies of source outright. A dot in the name is a
 * convention about visibility, not evidence about content.
 */
const SKIP_IS_DEFINITIONAL = new Set(['node_modules', '.git']);

/**
 * Why "derived" is not an exemption.
 *
 * An earlier version of this let `dist`, `build`, `out`, `public` and friends hold source without
 * clearing `importsComplete`, on the reasoning that they are generated from source the walk did read.
 * That reasoning is an assumption about the checkout, not evidence about it: a production or Docker image
 * legitimately contains only the compiled server under `dist/` and no `src/` at all. There the exemption
 * recreates the exact failure this code exists to prevent — a vulnerable import sitting in the only
 * server present, while the map reports the import inventory complete.
 *
 * Scanning them instead is not a way out either. Bundling ERASES imports: a bundle with lodash inlined
 * contains no `import 'lodash'`, so an import scan over build output cannot establish that a package is
 * absent. No parsing budget makes a negative answer available there.
 *
 * So a skipped directory holding source clears the flag, whatever its name. That does mean a project
 * with a committed build output reports `importsComplete: false` — correctly: the honest reading is "do
 * not treat a package's absence as evidence here", and the named directory says where to look.
 */

/**
 * Entries read while probing a skipped directory for source, across all such probes.
 *
 * The probe exits at the FIRST source file, so a directory holding app code is cheap to detect. The cap
 * bounds the other case — a large generated or vendored tree with no source in it at all. Exhausting it
 * is reported as a gap rather than as "no source", because "we stopped looking" is not an answer.
 */
const PROBE_BUDGET = 4096;

/**
 * Does this directory hold a source file? `'unknown'` when the probe ran out of budget first.
 *
 * The two definitional exclusions (`node_modules`, `.git`) are not descended into even here. Everything
 * else is, dot-directories included — the question is whether the skip hid source that can be loaded and
 * served, and a dot in the name says nothing about that.
 */
export function probeForSource(dir: string, budget: { left: number }): boolean | 'unknown' {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return 'unknown'; }
  const dirs: string[] = [];
  for (const e of entries) {
    if (budget.left-- <= 0) return 'unknown';
    if (e.isDirectory()) {
      // Descend into everything but the definitional exclusions. Skipping dot-subdirectories here was the
      // same bypass one level down: `vendor/.hidden/server.ts` probed as "no source".
      if (!SKIP_IS_DEFINITIONAL.has(e.name)) dirs.push(join(dir, e.name));
    } else if (isSourceFile(e.name)) return true;
    // A symlink is neither: `isDirectory()` is false for one pointing at a directory, and its NAME is not
    // a source file name, so it fell through both branches and a linked subtree full of handlers probed as
    // "no source". Following it needs cycle protection and a boundary check that this cheap probe does not
    // do, so it is reported as unsettled — the one answer that cannot license a negative.
    else if (e.isSymbolicLink()) return 'unknown';
  }
  // Breadth-first: source at a shallow depth is the common case, and finding it ends the probe.
  for (const sub of dirs) {
    const found = probeForSource(sub, budget);
    if (found !== false) return found;
  }
  return false;
}

export interface WalkStats {
  discovered: number;
  /**
   * Directories or links the walk could not traverse (permissions, a broken link, a vanished path) plus
   * subtrees deliberately left unvisited because a symlink escapes the project.
   *
   * These never become "files", so nothing downstream can notice them by counting: an unreadable
   * directory simply makes the tree look smaller. That is fine for the surface view and NOT fine for the
   * import inventory, whose whole value is that a package's absence means something — an unwalked subtree
   * can import anything. Any non-zero value here forfeits that claim.
   */
  unwalked: number;
  /**
   * Directories the walk skipped BY NAME that were found to hold source files.
   *
   * Positive evidence, and the reason it exists: a skip by name moves no other counter, so an app whose
   * server lives under `vendor/` looked identical to one with no such directory. Naming them lets a
   * reader see which guess to check, instead of re-running the scan and reading the same silence.
   *
   * ABSOLUTE paths; the caller relativizes, as it already does for unreadable files. Relativizing here
   * would have to use `boundary`, which is a REALPATH while the walk descends from `cwd` — on a machine
   * where those differ (macOS `/var` vs `/private/var`) that produces a `../..` escape, and relativizing
   * a second time at the caller resolves it against `process.cwd()` and lands somewhere else entirely.
   * One relativization, against the same root every other path in the document uses.
   */
  skippedWithSource: string[];
  /**
   * Skipped directories whose contents could not be settled — the probe hit its budget, or the directory
   * could not be read. Counted as a gap: "we stopped looking" is not the same answer as "nothing there".
   *
   * Also covers a symlink where a skipped directory was expected: following it safely needs cycle
   * protection this probe does not do, so it is unsettled rather than assumed empty.
   */
  skippedUnknown: number;
  /** The directories counted in `skippedUnknown`, absolute, like `skippedWithSource`. */
  skippedUnknownDirs?: string[];
}

/**
 * What a directory skipped by name usually is. A guess from the name alone, reported so a reader can
 * weigh the skip; it is never evidence about what the directory actually holds.
 *
 *   build-output   what a bundler or framework writes (`dist`, `.next`, `.nuxt`, `.output`, …)
 *   tool-cache     caches and reports a tool writes (`.turbo`, `.cache`, `coverage`, `tmp`)
 *   static-assets  files served as they are (`public`, `static`, `assets`)
 *   vendored       third-party code copied in (`vendor`)
 *   hidden         any other dot-directory
 */
export type SkippedDirKind = 'build-output' | 'tool-cache' | 'static-assets' | 'vendored' | 'hidden';

const BUILD_OUTPUT_DIRS = new Set(['dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', '.output', '.vercel', '.wrangler']);
const TOOL_CACHE_DIRS = new Set(['coverage', '.turbo', '.cache', 'tmp', 'temp', '__pycache__']);
const STATIC_ASSET_DIRS = new Set(['public', 'static', 'assets']);

export function skippedDirKind(name: string): SkippedDirKind {
  if (BUILD_OUTPUT_DIRS.has(name)) return 'build-output';
  if (TOOL_CACHE_DIRS.has(name)) return 'tool-cache';
  if (STATIC_ASSET_DIRS.has(name)) return 'static-assets';
  if (name === 'vendor') return 'vendored';
  return 'hidden';
}

/**
 * Walk the project for source files. Symlinks are followed ONLY while they stay inside the project
 * boundary (`boundary`, a realpath) — a link to an external repo would otherwise pull unrelated code
 * (and its paths) into the map. `followOutside` opts out of the boundary check. A realpath visited-set
 * makes link cycles safe.
 */
export function collectSources(
  dir: string,
  boundary: string,
  opts: { followOutside?: boolean },
  out: string[] = [],
  seen = new Set<string>(),
  stats: WalkStats = { discovered: 0, unwalked: 0, skippedWithSource: [], skippedUnknown: 0 },
  probeBudget: { left: number } = { left: PROBE_BUDGET },
): string[] {
  let key: string;
  try { key = realpathSync(dir); } catch { stats.unwalked++; return out; }
  if (seen.has(key)) return out; // already walked via another path — not a gap
  if (!opts.followOutside && !isInside(key, boundary)) { stats.unwalked++; return out; }
  seen.add(key);
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { stats.unwalked++; return out; }
  // Directory order is filesystem-dependent (APFS and ext4 disagree), and it decides the order of
  // endpoints and import sites in the document. Sorting makes the same tree produce the same bytes on
  // any machine — otherwise a rebuild in CI looks like a changed app and cuts a pointless new revision.
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name) || (e.name.startsWith('.') && e.name !== '.')) {
      // EVERY skip that is a guess gets checked — including dot-directories, and including ones not in
      // `SKIP_DIRS` at all (the walk skips any name starting with a dot). Only the two definitional
      // exclusions are exempt. A previous version also exempted every dot-directory, which left
      // `.output/server/index.mjs` — a whole Nuxt server — invisible while the inventory claimed to be
      // complete: the same hole as the `dist` exemption, behind a different convention.
      const probeable = !SKIP_IS_DEFINITIONAL.has(e.name);
      // A SYMLINK named like a skipped directory is not `isDirectory()`, so it was not probed at all and
      // moved no counter — the same bypass as inside the probe, one level up.
      const unsettled = () => {
        stats.skippedUnknown++;
        (stats.skippedUnknownDirs ??= []).push(join(dir, e.name));
      };
      if (probeable && !e.isDirectory() && e.isSymbolicLink()) unsettled();
      else if (probeable && e.isDirectory()) {
        const held = probeForSource(join(dir, e.name), probeBudget);
        if (held === true) stats.skippedWithSource.push(join(dir, e.name));
        else if (held === 'unknown') unsettled();
      }
      continue;
    }
    const full = join(dir, e.name);
    if (e.isDirectory()) collectSources(full, boundary, opts, out, seen, stats, probeBudget);
    else if (e.isSymbolicLink()) {
      let st, real;
      try { st = statSync(full); real = realpathSync(full); } catch { stats.unwalked++; continue; }
      // The link escapes the project: deliberate, but still a part of the tree we did not read, so it
      // counts against the inventory's completeness exactly like a failure would — but only when it
      // could have held source. A symlinked README outside the project must not forfeit the claim.
      if (!opts.followOutside && !isInside(real, boundary)) {
        if (st.isDirectory() || isSourceFile(e.name)) stats.unwalked++;
        continue;
      }
      if (st.isDirectory()) collectSources(full, boundary, opts, out, seen, stats, probeBudget);
      else if (st.isFile() && isSourceFile(e.name)) { out.push(full); stats.discovered++; }
    } else if (isSourceFile(e.name)) { out.push(full); stats.discovered++; }
  }
  return out;
}

export function isInside(candidate: string, boundary: string): boolean {
  if (candidate === boundary) return true;
  const rel = relative(boundary, candidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

// --- deployment shapes ------------------------------------------------------
// What the PROJECT says about where it runs, as opposed to what its source says it does.
//
// The two answers come apart in the direction that matters. A project can hold a serverless function
// this extractor cannot parse — an unfamiliar handler signature, a runtime it does not model — and the
// endpoint walk then reports nothing, which is indistinguishable from an app that has no server at all.
// A consumer reading only `endpoints: []` would call that app static and tell its owner there is nothing
// to protect.
//
// So these are POSITIVE artifacts: a config file or a platform directory that exists. Each finding names
// the thing that proved it, because a classification a consumer cannot explain is one it should not act
// on — and the absence of every shape below is still not evidence of absence, only of "we found none".
//
// Findings are not equally strong, and the difference is carried in the data rather than left for a
// consumer to rediscover:
//
//   runtime-entry      code that SERVES — a worker entry, or a provider function directory with source
//   deployment-config  the project deploys to a platform, which says nothing about anything serving
//   layout             an ordinary application folder that MIGHT be functions (`api/`, `functions/`)
//
// The `deployment-config` line is the one worth being careful about: a static site on Netlify has a
// `netlify.toml`, a static Vercel project has a `vercel.json`, and a Pages project deploying only assets
// has a `wrangler.toml`. Reading any of those as a server runtime would classify a large share of purely
// static apps as having one — so they establish "deploys somewhere", nothing more.
//
// `layout` exists because `api/client.ts` is a perfectly normal front-end folder and `api/handler.ts` is a
// Vercel function, and from the outside they are the same directory name.
//
// A classifier may use `deployment-config` and `layout` to stay UNDECIDED; neither may conclude a runtime.
//
// `DeploymentEvidence` and `DeploymentShape` are imported from `types.ts` rather than restated: they are the
// document's contract, and two structural copies of a vocabulary is how the two drift apart later.
interface ShapeCandidate {
  shape: string;
  evidence: DeploymentEvidence;
  files?: string[];
  dirs?: string[];
  /**
   * Require the per-function directory layout (`<name>/index.ts`) rather than any source underneath.
   *
   * Supabase needs this: the convention puts shared code in `supabase/functions/_shared/*.ts`, which the
   * platform does not deploy and which exists in projects with no deployed function at all. Counting it
   * would report a runtime for a project that serves nothing — and this signal is the one the product
   * messaging leans on, so a false positive here is a wrong statement to a customer.
   */
  requiresFunctionEntry?: boolean;
}

/** The folder a builder platform keeps its backend functions in, deployed on Deno apart from the app's build. */
export const PLATFORM_FUNCTIONS_DIR = 'base44/functions';

const DEPLOYMENT_SHAPES: ShapeCandidate[] = [
  // Config first: these are declarations by the project itself, and they survive a build output being
  // absent (a fresh clone has no `.vercel`/`.wrangler` directory).
  { shape: 'vercel', evidence: 'deployment-config', files: ['vercel.json'] },
  { shape: 'netlify', evidence: 'deployment-config', files: ['netlify.toml'] },
  // Wrangler names a Workers/Pages deployment. `.jsonc` and `.json` are both current spellings.
  { shape: 'cloudflare-workers', evidence: 'deployment-config', files: ['wrangler.toml', 'wrangler.jsonc', 'wrangler.json'] },
  // Pages advanced mode: a single worker entry at the project root takes over routing entirely. Unlike a
  // wrangler config, this file IS the server — it is a runtime entry, not a deployment declaration.
  { shape: 'cloudflare-pages-advanced', evidence: 'runtime-entry', files: ['_worker.js', '_worker.ts'] },
  { shape: 'netlify-functions', evidence: 'runtime-entry', dirs: ['netlify/functions', 'netlify/edge-functions'] },
  { shape: 'supabase-functions', evidence: 'runtime-entry', dirs: ['supabase/functions'], requiresFunctionEntry: true },
  // A builder platform's backend functions, `<PLATFORM_FUNCTIONS_DIR>/<name>/entry.ts`, deployed on Deno apart from the app.
  { shape: 'platform-functions', evidence: 'runtime-entry', dirs: [PLATFORM_FUNCTIONS_DIR], requiresFunctionEntry: true },
  // Ambiguous by nature and reported as one shape: a root `functions/` directory is Cloudflare Pages
  // Functions, Firebase functions, or a Deno layout depending on the platform, and nothing inside the
  // repository always distinguishes them. Naming it honestly is better than guessing a provider.
  { shape: 'root-functions-directory', evidence: 'layout', dirs: ['functions'] },
  // The bare-root Vercel convention: `api/handler.ts` with no framework router. Next owns `pages/api`
  // and `app/api` instead, which the endpoint walk already recognizes, so this is reported as its own
  // shape rather than folded into `vercel`.
  { shape: 'root-api-directory', evidence: 'layout', dirs: ['api'] },
];

export interface DeploymentScanOptions {
  /** Project boundary (a real path). Candidates resolving outside it are refused. */
  boundary?: string;
  /** Follow artifacts that resolve outside the project (off by default, like the source walk). */
  followOutside?: boolean;
}

/**
 * Deployment artifacts present in the project, each with the file or directory that evidenced it.
 *
 * Cheap by construction: a handful of `statSync` calls at known paths, no walking. Never throws — an
 * unreadable project yields an empty list, which is a "found none" and must not be read as "has none".
 *
 * Symlinks are resolved and refused when they leave the project, the same rule the source walk applies. A
 * symlinked `api/` pointing at a sibling workspace would otherwise become THIS project's deployment
 * evidence — the analysis would describe a runtime that belongs to different code.
 */
export function detectDeploymentShapes(cwd: string, opts: DeploymentScanOptions = {}): DeploymentShape[] {
  let boundary = opts.boundary ?? cwd;
  try { boundary = realpathSync(boundary); } catch { /* use as given */ }

  const inProject = (path: string): boolean => {
    if (opts.followOutside) return true;
    try {
      return isInside(realpathSync(path), boundary);
    } catch {
      return false; // unresolvable is not in-project, and not evidence
    }
  };

  const found: DeploymentShape[] = [];

  for (const candidate of DEPLOYMENT_SHAPES) {
    for (const file of candidate.files ?? []) {
      const full = join(cwd, file);
      try {
        if (statSync(full).isFile() && inProject(full)) {
          found.push({ shape: candidate.shape, source: file, evidence: candidate.evidence });
          break; // one spelling is enough; the shape is the claim, not the filename
        }
      } catch { /* not this one */ }
    }

    for (const dir of candidate.dirs ?? []) {
      const full = join(cwd, dir);

      // Containment is settled BEFORE anything reads the directory. `statSync` follows symlinks, so a
      // linked `api/` reports as a directory here — and inspecting its contents first would mean this
      // analysis had already read a tree outside the project, whatever it then did with the result. The
      // guarantee is "we do not look", not "we look and discard".
      try {
        if (!statSync(full).isDirectory() || !inProject(full)) continue;
      } catch {
        continue; // missing, or unresolvable — either way not evidence
      }

      // A directory with no source file in it is scaffolding, not a deployment: an empty `api/` would
      // otherwise make every project that once considered serverless look like it ships it.
      if (candidate.requiresFunctionEntry ? holdsFunctionEntry(full) : holdsSourceFile(full)) {
        found.push({ shape: candidate.shape, source: dir, evidence: candidate.evidence });
        break;
      }
    }
  }

  return found;
}

/**
 * Whether a directory holds at least one deployable FUNCTION, in the per-function layout: a child directory
 * whose name does not start with `_`, containing an `index.*` (Supabase) or `entry.*` (`PLATFORM_FUNCTIONS_DIR`) source file.
 *
 * Only ever called for a directory the caller has already confirmed is inside the project.
 *
 * The underscore rule is the platform's own: Supabase treats `supabase/functions/_shared/` as shared code
 * and does not deploy it, so a project can have that directory full of TypeScript and serve nothing.
 */
function holdsFunctionEntry(dir: string): boolean {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
      try {
        for (const nested of readdirSync(join(dir, entry.name), { withFileTypes: true })) {
          if (nested.isFile() && /^(?:index|entry)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(nested.name)) return true;
        }
      } catch { /* unreadable candidate */ }
    }
  } catch { /* unreadable */ }

  return false;
}

/**
 * Whether a directory holds at least one source file, one level down included.
 *
 * No boundary check here, and deliberately not: `readdirSync(withFileTypes)` classifies a symlink as
 * neither a file nor a directory, so a linked entry can never satisfy either branch and cannot smuggle
 * outside code into this test. Every entry that reaches a `return true` is a real file at a real path
 * under `dir`, which the caller has already confirmed is in-project.
 *
 * (A first version did check the boundary at each hop. It was unreachable — verified by removing the
 * top-level refusal, which failed the escaping-directory tests while the nested one stayed green.)
 *
 * The accepted cost is a legitimate in-project symlink inside a provider directory not counting as
 * source. That errs toward reporting no shape, which the map already states is not evidence of absence.
 */
function holdsSourceFile(dir: string): boolean {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && isSourceFile(entry.name)) return true;
      // One level deeper covers the per-function layout (`netlify/functions/hello/index.ts`) without
      // turning this into a walk.
      if (entry.isDirectory()) {
        try {
          for (const nested of readdirSync(join(dir, entry.name), { withFileTypes: true })) {
            if (nested.isFile() && isSourceFile(nested.name)) return true;
          }
        } catch { /* unreadable subdirectory */ }
      }
    }
  } catch { /* unreadable */ }

  return false;
}
