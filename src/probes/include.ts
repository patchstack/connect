// Which dependency files get probes: `include` and `exclude`, shared by the build plugins, the load-time
// hooks and the on-disk CLI.
//
// An entry is one of:
//   - a package name: every script in it (`qs`, `@scope/name`);
//   - a file pattern: the package name followed by a path inside it, where `*` matches within one path
//     segment and `**` across segments (`next/dist/server/**`, `next/dist/compiled/next-server/*.prod.js`);
//   - a profile, `profile:<name>`, standing for a curated list of patterns (`profile:nextjs`);
//   - `*`, the path's default set: every package for the build plugins (edge targets included) and the
//     hooks, only the packages with advisories and the edge frameworks' profiles on edge targets built
//     with `edgeAllDependencies: false`, the application's production dependencies on disk. So
//     `['*', 'profile:nextjs']` adds the Next.js server to what would be instrumented anyway.
//
// Connect itself and its compiler are always left out (but for the self-test's canary), and framework internals (FRAMEWORK_PACKAGES) are
// left out unless an entry names them, by name, pattern or profile, or `include` is the string `'*'`.

import { ADVISORY_PACKAGES } from './advisory-packages.js';

/** Always left out: Connect itself and its compiler. */
export const ALWAYS_EXCLUDED = ['@patchstack/connect', 'typescript'];

/**
 * The one file of Connect that is instrumented, on every path and whatever the settings: the canary the
 * guard's probe self-test calls (`src/protect/probe-canary.cjs`).
 */
export const PROBE_CANARY = { name: '@patchstack/connect', rel: 'dist/probe-canary.cjs' } as const;
const isCanary = (name: string, rel: string) => name === PROBE_CANARY.name && rel === PROBE_CANARY.rel;

/**
 * Framework internals, left out unless `include` names them: they are a large share of a server build
 * (most of the modules of a Next.js build are `next/dist`) and are rarely where an advisory's fix lands.
 */
export const FRAMEWORK_PACKAGES = ['next', 'react', 'react-dom', 'react-server-dom-webpack', 'react-server-dom-turbopack', 'scheduler', '@swc/helpers', 'styled-jsx'];

/**
 * Curated include lists, one per framework: the files where its security fixes land, and the parsers it
 * hands requests to. Not build tooling, compilers or client code.
 *   - `nextjs`: the server (`dist/server`, and `dist/esm/server`, which edge builds bundle), the bundled
 *     request runtimes (`dist/compiled/next-server/*.prod.js`, which also carry the React server), the
 *     router and request helpers in `dist/shared/lib` and `dist/lib` (both builds), and the copies of
 *     request-path packages Next.js vendors in `dist/compiled` (cookie, path-to-regexp, send, image
 *     helpers, body and multipart parsers, among others).
 *   - `express`: Express's own code (4 in `lib`, 5 split into `router`), the query, body, path,
 *     static-file, cookie and multipart parsers it uses, and `proxy-addr`, which reads its `trust proxy`.
 *   - `fastify`: Fastify's request pipeline, its router and query parser, the official plugins whose
 *     fixes have advisories, and the JWT libraries `@fastify/jwt` verifies tokens with.
 *   - `hono`: Hono, whose ESM and CommonJS builds both live under `dist`.
 *   - `nitro`: h3, Nitro's server runtime (v2 `nitropack`, v3 `nitro`) and Nuxt's app and server runtime.
 *   - `astro`: Astro's request pipeline, rendering and image endpoint, and the adapter helpers it runs.
 *   - `sveltekit`: SvelteKit's server runtime, and `@sveltejs/kit/node`, which adapter-node bundles into
 *     `build/handler.js` to turn each Node request into a `Request`.
 *   - `react-router`: React Router 7 (whose `dist` chunks carry hashed names) and the Remix and React
 *     Router server adapters.
 *   - `realtime`: WebSocket and socket.io servers and multipart parsers.
 *   - `advisories`: the packages with published advisories (`ADVISORY_PACKAGES`), the installer's base set.
 *   - `next-externals`: on disk only, the app's production dependencies that Next.js leaves out of its
 *     server build and loads from `node_modules` (its `serverExternalPackages` defaults, such as mongoose,
 *     mongodb, pg and firebase-admin), with the packages they depend on.
 */
/**
 * The copies of other packages Next.js vendors in `dist/compiled` that its server runs on a request:
 * routing, cookies, static files and images, body and multipart parsing, compression, user agents and
 * WebSockets. Build tooling it vendors is left out.
 */
const NEXT_VENDORED_REQUEST_PACKAGES: readonly string[] = [
  'path-to-regexp', 'cookie', '@edge-runtime/cookies', 'send', 'fresh', 'content-disposition', 'bytes', '@hapi/accept', 'ipaddr.js',
  'picomatch', 'image-size', 'image-detector', 'is-animated', 'compression', 'semver', 'zod', 'ua-parser-js', 'ws', 'raw-body', 'busboy',
];

export const PROBE_PROFILES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  advisories: ADVISORY_PACKAGES,
  nextjs: Object.freeze([
    'next/dist/server/**', 'next/dist/esm/server/**', 'next/dist/compiled/next-server/*.prod.js',
    'next/dist/shared/lib/**', 'next/dist/esm/shared/lib/**', 'next/dist/lib/**', 'next/dist/esm/lib/**',
    ...NEXT_VENDORED_REQUEST_PACKAGES.map((name) => `next/dist/compiled/${name}/**`),
  ]),
  express: Object.freeze(['express/lib/**', 'express/index.js', 'router', 'qs', 'body-parser', 'path-to-regexp', 'send', 'serve-static', 'cookie', 'multer', 'append-field', 'busboy', 'dicer', 'proxy-addr']),
  fastify: Object.freeze(['fastify/fastify.js', 'fastify/lib/**', 'find-my-way', 'fast-querystring', 'secure-json-parse', '@fastify/static', '@fastify/multipart', '@fastify/busboy', '@fastify/express', '@fastify/reply-from', '@fastify/formbody', '@fastify/cookie', '@fastify/jwt', 'fast-jwt', 'get-jwks']),
  hono: Object.freeze(['hono/dist/**']),
  nitro: Object.freeze(['h3', 'nitropack/dist/runtime/**', 'nitro/dist/runtime/**', 'nuxt/dist/app/**', 'nuxt/dist/core/runtime/**']),
  astro: Object.freeze(['astro/dist/core/**', 'astro/dist/runtime/**', 'astro/dist/assets/**', 'astro/dist/actions/runtime/**', 'astro/dist/i18n/**', '@astrojs/internal-helpers', '@astrojs/node']),
  sveltekit: Object.freeze(['@sveltejs/kit/src/runtime/**', '@sveltejs/kit/src/exports/node/**']),
  'react-router': Object.freeze(['react-router/dist/**', '@react-router/node', '@react-router/express', '@remix-run/server-runtime', '@remix-run/node', '@remix-run/express']),
  realtime: Object.freeze(['ws', 'engine.io', 'engine.io-parser', 'socket.io', 'socket.io-parser', 'busboy', 'dicer', 'multer', 'append-field', '@fastify/busboy']),
  // Resolved by `probes instrument` from the app's own node_modules (`nextExternals` in disk.ts); a build
  // plugin has nothing to add for it, since the packages it stands for are never part of a build.
  'next-externals': Object.freeze([]),
});

/**
 * Next.js's default `serverExternalPackages` that run in a deployed server, as of Next.js 16; `probes
 * instrument` also reads the list from the installed Next.js. Build, test and lint tools on Next.js's list
 * are left out.
 */
export const NEXT_DEFAULT_EXTERNALS: readonly string[] = Object.freeze([
  '@appsignal/nodejs', '@aws-sdk/client-s3', '@aws-sdk/s3-presigned-post', '@blockfrost/blockfrost-js', '@highlight-run/node',
  '@huggingface/transformers', '@jpg-store/lucid-cardano', '@libsql/client', '@mikro-orm/core', '@mikro-orm/knex', '@node-rs/argon2',
  '@node-rs/bcrypt', '@prisma/client', '@react-pdf/renderer', '@sentry/profiling-node', '@sparticuz/chromium', '@sparticuz/chromium-min',
  '@statsig/statsig-node-core', '@xenova/transformers', '@zenstackhq/runtime', 'argon2', 'aws-crt', 'bcrypt', 'better-sqlite3', 'canvas',
  'chromadb-default-embed', 'config', 'cpu-features', 'dd-trace', 'express', 'firebase-admin', 'htmlrewriter', 'isolated-vm', 'jsdom',
  'keyv', 'libsql', 'mdx-bundler', 'mongodb', 'mongoose', 'newrelic', 'next-mdx-remote', 'next-seo', 'node-cron', 'node-pty',
  'node-web-audio-api', 'onnxruntime-node', 'oslo', 'pg', 'pino', 'pino-pretty', 'pino-roll', 'puppeteer', 'puppeteer-core', 'ravendb',
  'sharp', 'shiki', 'sqlite3', 'thread-stream', 'vscode-oniguruma', 'websocket', 'zeromq',
]);

/** Tools on Next.js's external list that never serve a request: not instrumented as externals. */
export const NEXT_EXTERNAL_TOOLS: readonly string[] = Object.freeze([
  '@alinea/generated', '@next/safe-image-optimization', '@swc/core', 'autoprefixer', 'cypress', 'eslint', 'import-in-the-middle', 'jest',
  'playwright', 'playwright-core', 'postcss', 'prettier', 'prisma', 'require-in-the-middle', 'rimraf', 'ts-morph', 'ts-node', 'typescript',
  'webpack',
]);

/**
 * An edge target's default set besides the packages with advisories when it is built with
 * `edgeAllDependencies: false`: the profiles of the frameworks that deploy to edge runtimes, so a Workers
 * build of Hono, Nitro, Astro, SvelteKit or React Router has probes in its framework without an
 * `include`, and the edge middleware libraries with advisories (Clerk's route matching runs in Next.js
 * middleware).
 */
export const EDGE_FRAMEWORK_PROFILES: readonly string[] = Object.freeze(['profile:hono', 'profile:nitro', 'profile:astro', 'profile:sveltekit', 'profile:react-router', '@tanstack/start-server-core', '@clerk/shared']);

const PROFILE = /^profile:([a-z0-9-]+)$/;

/** Where a package name ends in a pattern or a name: `@scope/name` takes two segments, anything else one. */
function splitEntry(entry: string): { name: string; path: string | null } {
  const parts = entry.split('/');
  const take = entry.startsWith('@') ? 2 : 1;
  const name = parts.slice(0, take).join('/');
  const path = parts.length > take ? parts.slice(take).join('/') : null;
  return { name, path };
}

function globToRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

/** Why an include (or, with `exclude`, an exclude) entry cannot be used, or null. */
export function includeEntryProblem(entry: unknown, { exclude = false }: { exclude?: boolean } = {}): string | null {
  if (typeof entry !== 'string' || entry === '' || entry.length > 512) return 'an entry must be a non-empty string';
  if (entry === '*') return exclude ? '"*" cannot be excluded' : null;
  const profile = PROFILE.exec(entry);
  if (profile) return Object.hasOwn(PROBE_PROFILES, profile[1]!) ? null : `unknown profile "${profile[1]}" (known: ${Object.keys(PROBE_PROFILES).join(', ')})`;
  const { name, path } = splitEntry(entry);
  if (!/^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i.test(name)) return `"${entry.slice(0, 64)}" does not start with a package name`;
  if (path !== null && (path === '' || path.split('/').some((s) => s === '..' || s === '.'))) return `"${entry.slice(0, 64)}" has an empty or relative path`;
  return null;
}

/**
 * Profiles replaced by their patterns. `advisories` are the packages the API added to the advisory list
 * for this build: `profile:advisories` stands for them too.
 */
export function expandEntries(entries: readonly string[], advisories: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    const profile = PROFILE.exec(entry);
    if (profile && Object.hasOwn(PROBE_PROFILES, profile[1]!)) out.push(...PROBE_PROFILES[profile[1]!]!, ...(profile[1] === 'advisories' ? advisories : []));
    else out.push(entry);
  }
  return out;
}

/** The package names entries name, by name, pattern or profile (not `*`): what a bundler must bundle. */
export function includedPackageNames(entries: readonly string[]): string[] {
  const names = new Set<string>();
  for (const entry of expandEntries(entries)) {
    if (entry !== '*' && includeEntryProblem(entry) === null) names.add(splitEntry(entry).name);
  }
  return [...names];
}

interface Matcher {
  names: Set<string>;
  patterns: Map<string, RegExp[]>;
  all: boolean;
}

function matcher(entries: readonly string[], advisories: readonly string[] = []): Matcher {
  const m: Matcher = { names: new Set(), patterns: new Map(), all: false };
  for (const entry of expandEntries(entries, advisories)) {
    if (includeEntryProblem(entry) !== null) continue;
    if (entry === '*') {
      m.all = true;
      continue;
    }
    const { name, path } = splitEntry(entry);
    if (path === null) {
      m.names.add(name);
    } else {
      let list = m.patterns.get(name);
      if (!list) m.patterns.set(name, (list = []));
      list.push(globToRegExp(path));
    }
  }
  return m;
}

const matches = (m: Matcher, name: string, rel: string) =>
  m.names.has(name) || (m.patterns.get(name)?.some((re) => re.test(rel)) ?? false);

/** A package's own tests, examples, benchmarks and docs, which an application does not load. */
const NOT_LOADED = /^(?:test|tests|__tests__|spec|specs|example|examples|bench|benchmark|benchmarks|coverage|docs?)\//;

/**
 * Decide, for a file in package `name` at `rel` inside it, whether it gets probes. `fallback` is the
 * path's default set, used when `include` is undefined and for a `*` entry in it; a `*` in `fallback`
 * itself means every package but framework internals. `advisories` join `profile:advisories`.
 */
export function fileFilter(
  include: readonly string[] | '*' | undefined,
  exclude: readonly string[] = [],
  fallback: readonly string[] = ['*'],
  advisories: readonly string[] = [],
): (name: string, rel: string) => boolean {
  const out = matcher([...ALWAYS_EXCLUDED, ...exclude.filter((entry) => entry !== '*')]);
  // A single package name given as a string, from JavaScript callers.
  if (typeof include === 'string' && include !== '*') include = [include];
  if (include === '*') return (name, rel) => isCanary(name, rel) || (!matches(out, name, rel) && !NOT_LOADED.test(rel));
  const chosen = include === undefined ? fallback : include.flatMap((entry) => (entry === '*' ? fallback : [entry]));
  const into = matcher(chosen, advisories);
  const frameworks = new Set(FRAMEWORK_PACKAGES);
  return (name, rel) => {
    if (isCanary(name, rel)) return true;
    if (matches(out, name, rel)) return false;
    // Only a file pattern that names one gets probes there; a package name does not.
    if (NOT_LOADED.test(rel)) return into.patterns.get(name)?.some((re) => re.test(rel)) ?? false;
    if (matches(into, name, rel)) return true;
    return into.all && !frameworks.has(name);
  };
}

/**
 * Which instrumented files get patch sites, by default: the packages with published advisories and the
 * frameworks' profiles. A profile only matches a framework that is installed, so this is the detected
 * framework's set. Every other instrumented file gets block-only sites, which are smaller.
 */
export const DEFAULT_PATCH_SITES: readonly string[] = Object.freeze([
  'profile:advisories',
  ...Object.keys(PROBE_PROFILES).filter((name) => name !== 'advisories' && name !== 'next-externals').map((name) => `profile:${name}`),
  ...EDGE_FRAMEWORK_PROFILES.filter((entry) => !entry.startsWith('profile:')),
]);

/**
 * Decide, for an instrumented file in package `name` at `rel`, whether its probes are patch sites: every
 * file (`true` or a `*` entry), none (`false`), the files the entries name, or by default
 * `DEFAULT_PATCH_SITES`. `advisories` join `profile:advisories`, which the default set holds.
 */
export function patchSiteFilter(
  patchSites: boolean | string | readonly string[] | undefined,
  advisories: readonly string[] = [],
): (name: string, rel: string) => boolean {
  if (patchSites === true) return () => true;
  if (patchSites === false) return () => false;
  // A single entry given as a string, from JavaScript callers.
  const into = matcher(typeof patchSites === 'string' ? [patchSites] : (patchSites ?? DEFAULT_PATCH_SITES), advisories);
  return (name, rel) => into.all || matches(into, name, rel);
}

/** Comma-separated entries from an environment variable, or undefined when it is unset or empty. */
export function entriesFromEnvironment(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const list = value.split(',').map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
}
