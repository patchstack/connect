import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EDGE_FRAMEWORK_PROFILES, PROBE_PROFILES, entriesFromEnvironment, expandEntries, fileFilter, includeEntryProblem, includedPackageNames } from '../../src/probes/include.js';
import { ADVISORY_PACKAGES } from '../../src/probes/advisory-packages.js';
import { packageFileOf, ProbeBuildSession } from '../../src/probes/build.js';
import { probeSettings } from '../../src/probes/settings.js';

describe('include and exclude', () => {
  it('leaves framework internals out unless named, and Connect always', () => {
    const all = fileFilter(undefined);
    expect(all('qs', 'lib/parse.js')).toBe(true);
    expect(all('next', 'dist/server/next-server.js')).toBe(false);
    expect(all('@patchstack/connect', 'dist/index.js')).toBe(false);
    expect(fileFilter(['next'])('next', 'dist/build/index.js')).toBe(true);
    expect(fileFilter(['next'])('qs', 'lib/parse.js')).toBe(false);
    expect(fileFilter('*')('next', 'dist/build/index.js')).toBe(true);
    expect(fileFilter('*')('typescript', 'lib/typescript.js')).toBe(false);
  });

  it('matches file patterns inside a package', () => {
    const f = fileFilter(['next/dist/server/**', 'next/dist/compiled/next-server/*.prod.js', '@scope/pkg/lib/*.js']);
    expect(f('next', 'dist/server/next-server.js')).toBe(true);
    expect(f('next', 'dist/server/lib/router-utils/proxy-request.js')).toBe(true);
    expect(f('next', 'dist/compiled/next-server/app-page.runtime.prod.js')).toBe(true);
    expect(f('next', 'dist/compiled/next-server/app-page.runtime.dev.js')).toBe(false);
    expect(f('next', 'dist/compiled/next-server/x/app.prod.js')).toBe(false);
    expect(f('next', 'dist/build/index.js')).toBe(false);
    expect(f('next', 'dist/esm/server/next-server.js')).toBe(false);
    expect(f('@scope/pkg', 'lib/a.js')).toBe(true);
    expect(f('@scope/pkg', 'lib/sub/a.js')).toBe(false);
    expect(f('qs', 'lib/parse.js')).toBe(false);
  });

  it('ship a valid profile per framework, and take the edge frameworks into the edge default set', () => {
    expect(Object.keys(PROBE_PROFILES).sort()).toEqual(['advisories', 'astro', 'express', 'fastify', 'hono', 'next-externals', 'nextjs', 'nitro', 'react-router', 'realtime', 'sveltekit']);
    // Resolved from the app's node_modules on disk; nothing for a build plugin.
    expect(expandEntries(['profile:next-externals'])).toEqual([]);
    expect(PROBE_PROFILES.express).toContain('proxy-addr');
    expect(PROBE_PROFILES.fastify).toEqual(expect.arrayContaining(['fast-jwt', 'get-jwks']));
    expect(ADVISORY_PACKAGES).toEqual(expect.arrayContaining(['liquidjs', 'jsonata', 'mongoose', 'sequelize', '@mikro-orm/core', 'protobufjs', 'sanitize-html', '@auth/core', 'next-auth']));
    for (const [name, entries] of Object.entries(PROBE_PROFILES)) {
      for (const entry of entries) expect(includeEntryProblem(entry), `${name}: ${entry}`).toBeNull();
    }
    const fastify = fileFilter(['profile:fastify']);
    expect(fastify('fastify', 'lib/contentTypeParser.js')).toBe(true);
    expect(fastify('fastify', 'test/types/index.js')).toBe(false);
    expect(fileFilter(['profile:react-router'])('react-router', 'dist/development/chunk-OE4NN4TA.mjs')).toBe(true);
    const edge = fileFilter(undefined, [], [...ADVISORY_PACKAGES, ...EDGE_FRAMEWORK_PROFILES]);
    expect(edge('hono', 'dist/utils/jwt/jwt.js')).toBe(true);
    expect(edge('h3', 'dist/index.mjs')).toBe(true);
    expect(edge('astro', 'dist/core/app/node.js')).toBe(true);
    expect(edge('astro', 'dist/vite-plugin-astro/index.js')).toBe(false);
    expect(edge('@sveltejs/kit', 'src/runtime/server/respond.js')).toBe(true);
    expect(edge('qs', 'lib/parse.js')).toBe(true);
    expect(edge('express', 'lib/router/layer.js')).toBe(false);
    expect(edge('@clerk/shared', 'dist/pathMatcher-AB12cd34.mjs')).toBe(true);
  });

  it('expands profiles, and takes `*` in a list as the default set', () => {
    expect(expandEntries(['profile:nextjs'])).toEqual(['next/dist/server/**', 'next/dist/compiled/next-server/*.prod.js']);
    const f = fileFilter(['*', 'profile:nextjs']);
    expect(f('qs', 'lib/parse.js')).toBe(true);
    expect(f('react', 'index.js')).toBe(false);
    expect(f('next', 'dist/server/base-server.js')).toBe(true);
    expect(f('next', 'dist/build/index.js')).toBe(false);
    // On edge targets the default set is a list of packages.
    const edge = fileFilter(['*', 'extra'], [], ['qs']);
    expect([edge('qs', 'x.js'), edge('extra', 'x.js'), edge('lodash', 'x.js')]).toEqual([true, true, false]);
  });

  it('excludes by name or pattern, over any include', () => {
    const f = fileFilter(['profile:nextjs'], ['next/dist/server/dev/**']);
    expect(f('next', 'dist/server/dev/hot-reloader.js')).toBe(false);
    expect(f('next', 'dist/server/base-server.js')).toBe(true);
    expect(fileFilter('*', ['qs'])('qs', 'lib/parse.js')).toBe(false);
  });

  it('rejects entries it cannot use', () => {
    expect(includeEntryProblem('profile:nextjs')).toBeNull();
    expect(includeEntryProblem('*')).toBeNull();
    expect(includeEntryProblem('next/dist/server/**')).toBeNull();
    expect(includeEntryProblem('profile:other')).toMatch(/unknown profile/);
    expect(includeEntryProblem('next/../x')).toMatch(/relative/);
    expect(includeEntryProblem('')).toMatch(/non-empty/);
    expect(includeEntryProblem(3)).toMatch(/non-empty/);
    expect(includeEntryProblem('/abs/path')).toMatch(/package name/);
    expect(includeEntryProblem('*', { exclude: true })).toMatch(/cannot be excluded/);
    // A single name as a string, as JavaScript callers may pass it.
    expect(fileFilter('qs' as never)('qs', 'lib/parse.js')).toBe(true);
    expect(fileFilter('qs' as never)('ms', 'index.js')).toBe(false);
  });

  it('names the packages a bundler must bundle', () => {
    expect(includedPackageNames(['profile:nextjs', 'qs', '@scope/pkg/lib/**', '*'])).toEqual(['next', 'qs', '@scope/pkg']);
  });

  it('finds a file\'s package and its path inside it', () => {
    expect(packageFileOf('/app/node_modules/next/dist/server/a.js')).toEqual({ name: 'next', rel: 'dist/server/a.js' });
    expect(packageFileOf('C:\\app\\node_modules\\@scope\\pkg\\lib\\a.js')).toEqual({ name: '@scope/pkg', rel: 'lib/a.js' });
    expect(packageFileOf('/app/node_modules/a/node_modules/b/index.js')).toEqual({ name: 'b', rel: 'index.js' });
    expect(packageFileOf('/home/u/.cache/deno/npm/registry.npmjs.org/qs/6.5.2/lib/parse.js')).toEqual({ name: 'qs', rel: 'lib/parse.js' });
    expect(packageFileOf('/app/src/index.js')).toBeNull();
  });

  it('applies file patterns in build sessions', () => {
    const session = new ProbeBuildSession({ include: ['profile:nextjs'] });
    expect(session.wants('/app/node_modules/next/dist/server/base-server.js')).not.toBeNull();
    expect(session.wants('/app/node_modules/next/dist/build/index.js')).toBeNull();
    expect(session.wants('/app/node_modules/qs/lib/parse.js')).toBeNull();
  });
});

describe('preload settings', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'ps-probe-settings-'));

  it('read environment variables before .patchstackrc.json', () => {
    const d = dir();
    try {
      writeFileSync(join(d, '.patchstackrc.json'), JSON.stringify({ probes: { include: ['qs'], exclude: ['ms'], returnProbes: true } }));
      expect(probeSettings({}, d)).toEqual({ include: ['qs'], exclude: ['ms'], returnProbes: true, problems: [] });
      expect(probeSettings({ PATCHSTACK_PROBES_INCLUDE: 'profile:nextjs, qs', PATCHSTACK_PROBES_RETURN: '0' }, d)).toEqual({
        include: ['profile:nextjs', 'qs'],
        exclude: ['ms'],
        returnProbes: false,
        problems: [],
      });
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('report entries they leave out, and ignore an unreadable file', () => {
    const d = dir();
    try {
      writeFileSync(join(d, '.patchstackrc.json'), '{ not json');
      expect(probeSettings({ PATCHSTACK_PROBES_INCLUDE: 'qs,profile:nope' }, d)).toMatchObject({ include: ['qs'], problems: [expect.stringMatching(/unknown profile/)] });
      writeFileSync(join(d, '.patchstackrc.json'), JSON.stringify({ probes: { include: 'qs' } }));
      expect(probeSettings({}, d).problems).toEqual(['include must be a list']);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('treat an empty environment list as unset', () => {
    expect(entriesFromEnvironment(' , ')).toBeUndefined();
  });
});
