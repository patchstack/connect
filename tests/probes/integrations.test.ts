import { describe, it, expect, afterEach, vi } from 'vitest';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ProbeBuildSession, prologueEnd } from '../../src/probes/build.js';
import { patchstackProbesEsbuild, placeBanner } from '../../src/probes/esbuild.js';
import { ADVISORY_PACKAGES, RETURN_PROBE_PACKAGES } from '../../src/probes/advisory-packages.js';
import { TRANSFORM_VERSION, transformProbes } from '../../src/probes/transform.js';
import { instrumentOnDisk } from '../../src/probes/disk.js';
import { PLAN_FOLDER } from '../../src/probes/plan-cache.js';
import { STUB_SOURCE } from '../../src/protect/probes/stub.js';
import { patchstackProbes } from '../../src/probes/vite.js';
import { PatchstackProbesWebpackPlugin, TURBOPACK_STUB, gatherProbeMap, turbopackShared, withPatchstackProbes } from '../../src/probes/webpack.js';
import { patchstackProbesNitro, patchstackProbesNuxt } from '../../src/probes/nitro.js';
import { execFileSync } from 'node:child_process';
import { bundleForNode, fixturesRoot, repoRoot, runNode, scratchDir } from './helpers.js';
import { webpackLoader } from './webpack-loader-build.js';

const fixture = join(fixturesRoot, 'edgecases');

describe('build sessions', () => {
  it('instrument dependency scripts only, never Connect or its compiler', () => {
    const session = new ProbeBuildSession({ exclude: ['@scope/skip'] });
    expect(session.wants('/app/node_modules/qs/lib/parse.js')).toBe('/app/node_modules/qs/lib/parse.js');
    expect(session.wants('/app/node_modules/qs/lib/parse.js?commonjs-proxy')).toBe('/app/node_modules/qs/lib/parse.js');
    expect(session.wants('/app/src/server.js')).toBeNull();
    expect(session.wants('/app/node_modules/qs/package.json')).toBeNull();
    expect(session.wants('\u0000virtual:/node_modules/x.js')).toBeNull();
    expect(session.wants('/app/node_modules/@patchstack/connect/dist/protect.js')).toBeNull();
    expect(session.wants('/app/node_modules/typescript/lib/typescript.js')).toBeNull();
    expect(session.wants('/app/node_modules/@scope/skip/index.js')).toBeNull();
  });

  it('skip tool output under node_modules, files of no package, and files that already carry probes', () => {
    const session = new ProbeBuildSession();
    expect(session.wants('/app/node_modules/.nitro/vite/services/ssr/index.js')).toBeNull();
    expect(session.wants('/app/node_modules/.vite/deps/qs.js')).toBeNull();
    expect(session.wants('/app/node_modules/.cache/x/index.js')).toBeNull();
    // pnpm keeps packages under node_modules/.pnpm, inside a node_modules of their own.
    expect(session.wants('/app/node_modules/.pnpm/qs@6.0.0/node_modules/qs/lib/parse.js')).toBe('/app/node_modules/.pnpm/qs@6.0.0/node_modules/qs/lib/parse.js');
    expect(session.wants('/app/node_modules/@scope/pkg/index.js')).toBe('/app/node_modules/@scope/pkg/index.js');
    // No package.json with a name and version above it: nothing a rule could name.
    expect(session.transform('function a() { return b(); }', '/nowhere/node_modules/ghost/a.js')).toBeNull();
    const pkgFile = join(fixture, 'node_modules', 'edgecases', 'index.js');
    const once = session.transform(readFileSync(pkgFile, 'utf8'), pkgFile)!;
    expect(once).not.toBeNull();
    expect(session.transform(once.code, pkgFile)).toBeNull();
  });

  it('instrument only the listed packages, and by default framework internals on no target', () => {
    const listed = new ProbeBuildSession({ include: ['qs'] });
    expect(listed.wants('/app/node_modules/qs/lib/parse.js')).not.toBeNull();
    expect(listed.wants('/app/node_modules/react/index.js')).toBeNull();
    const edge = new ProbeBuildSession({}, 'edge');
    expect(edge.wants('/app/node_modules/qs/lib/parse.js')).not.toBeNull();
    expect(edge.wants('/app/node_modules/react/index.js')).toBeNull();
    expect(new ProbeBuildSession({ include: '*' }, 'edge').wants('/app/node_modules/react/index.js')).not.toBeNull();
    expect(ADVISORY_PACKAGES).toContain('qs');
  });

  it('leave framework internals out unless include names them', () => {
    const session = new ProbeBuildSession({}, 'node');
    for (const file of ['next/dist/server/next-server.js', 'react-dom/cjs/react-dom.production.js', '@swc/helpers/esm/_extends.js', 'styled-jsx/index.js']) {
      expect(session.wants(`/app/node_modules/${file}`)).toBeNull();
    }
    expect(session.wants('/app/node_modules/qs/lib/parse.js')).not.toBeNull();
    expect(new ProbeBuildSession({ include: ['next'] }, 'node').wants('/app/node_modules/next/dist/server/next-server.js')).not.toBeNull();
    expect(new ProbeBuildSession({ include: '*' }, 'node').wants('/app/node_modules/react/index.js')).not.toBeNull();
  });

  it('compile return probes in for the listed packages only', () => {
    const session = new ProbeBuildSession({ returnProbes: ['a'] });
    const file = join(fixture, 'node_modules', 'edgecases', 'index.js');
    expect(session.plan(readFileSync(file, 'utf8'), file)!.returnProbes).toBe(false);
    expect(new ProbeBuildSession({ returnProbes: ['edgecases'] }).plan(readFileSync(file, 'utf8'), file)!.returnProbes).toBe(true);
  });

  it('compile return probes in for crypto-js, minimatch, node-forge and nodemailer unless returnProbes is false', () => {
    const code = 'exports.parse = function parse(s) { return { s }; };';
    const root = mkdtempSync(join(tmpdir(), 'ps-return-'));
    const pkg = (name: string) => {
      mkdirSync(join(root, 'node_modules', name, 'lib'), { recursive: true });
      writeFileSync(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
      return join(root, 'node_modules', name, 'lib', 'index.js');
    };
    const other = pkg('other');
    expect([...RETURN_PROBE_PACKAGES].sort()).toEqual(['crypto-js', 'minimatch', 'node-forge', 'nodemailer']);
    for (const name of ['crypto-js', 'minimatch', 'node-forge', 'nodemailer']) {
      const file = pkg(name);
      expect(new ProbeBuildSession({ include: '*' }, 'node').plan(code, file)!.returnProbes, name).toBe(true);
      expect(new ProbeBuildSession({ include: '*', returnProbes: ['other'] }, 'node').plan(code, file)!.returnProbes, name).toBe(true);
      expect(new ProbeBuildSession({ include: '*', returnProbes: false }, 'node').plan(code, file)!.returnProbes, name).toBe(false);
    }
    expect(new ProbeBuildSession({ include: '*' }, 'node').plan(code, other)!.returnProbes).toBe(false);
    // A minimatch-like package under the build's defaults: its returns pass through the return probe.
    const minimatch = join(root, 'node_modules', 'minimatch', 'minimatch.js');
    writeFileSync(minimatch, 'function Minimatch(pattern) { if (!pattern) return null; return { set: [pattern] }; }\nmodule.exports = Minimatch;');
    const out = new ProbeBuildSession({}, 'node').transform(readFileSync(minimatch, 'utf8'), minimatch)!;
    expect(out.code.match(/__psv=\(/g)).toHaveLength(2);
  });

  it('say in the probe map where the options leave packages without probes', () => {
    const narrowed = (options: object, target?: 'node' | 'edge') => new ProbeBuildSession(options, target).manifest().narrowed;
    for (const options of [{}, { include: '*' }, { include: ['*', 'profile:nextjs'], exclude: [] }]) expect(narrowed(options)).toBeUndefined();
    for (const options of [{ include: ['hono'] }, { include: [] }, { exclude: ['qs'] }, { include: '*', exclude: ['qs'] }]) expect(narrowed(options)).toBe(true);
    expect(narrowed({ edgeAllDependencies: true }, 'edge')).toBeUndefined();
    expect(narrowed({ edgeAllDependencies: false }, 'edge')).toBe(true);
  });

  it('describe every module by key in the probe map, and keep names out of the code for Node targets', () => {
    const session = new ProbeBuildSession();
    const file = join(fixture, 'node_modules', 'edgecases', 'index.js');
    const out = session.transform(readFileSync(file, 'utf8'), file)!;
    const [key, entry] = out.record;
    expect(session.manifest()).toEqual({ version: 2, transform: expect.any(Number), modules: { [key]: entry } });
    expect(entry.prefix).toBe('edgecases@1.0.0:index.js:');
    expect(entry.fingerprints).toHaveLength(entry.names.length * 8);
    expect(out.code).not.toContain(JSON.stringify(entry.names[0]));
    expect(session.banner('cjs')).toBe(`${STUB_SOURCE}typeof __patchstack_probes=="object"&&__patchstack_probes&&__patchstack_probes.v===2&&__patchstack_probes.u(__filename);`);
    const edge = new ProbeBuildSession({ include: '*' }, 'edge');
    expect(edge.transform(readFileSync(file, 'utf8'), file)!.code).toContain(JSON.stringify(entry.names[0]));
    expect(edge.banner('esm')).toBe(STUB_SOURCE);
    expect(new ProbeBuildSession({}, 'browser').manifestName()).toBeNull();
  });

  it('find where code can go without moving a line or a directive', () => {
    expect(prologueEnd('"use strict";\nvar a;')).toBe(13);
    expect(prologueEnd("#!/usr/bin/env node\n'use strict'\nvar a;")).toBe(32);
    expect(prologueEnd('#!/usr/bin/env node\nvar a;')).toBe(20);
    expect(prologueEnd('/* c */ "use strict"; "use asm";\nx')).toBe(32);
    expect(prologueEnd('var a = "x";')).toBe(0);
    expect(prologueEnd('"a" + b;')).toBe(0);
    const text = '#!/usr/bin/env node\n/*__patchstack_probes__*/\n"use strict";\nmodule.exports = 1;\n';
    const placed = placeBanner(text, 'STUB');
    expect(placed).toBe('#!/usr/bin/env node\n\n"use strict";;STUB\nmodule.exports = 1;\n');
    expect(placed.split('\n')).toHaveLength(text.split('\n').length);
  });
});

describe('dependencies instrumented on disk, in builds for the browser', () => {
  it('go into the bundle as they were, through the esbuild plugin and the webpack loader', async () => {
    const { dir, remove } = scratchDir('disk-browser');
    try {
      const pkg = join(dir, 'node_modules', 'lib');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', main: 'index.js' }));
      const original = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
      writeFileSync(join(pkg, 'index.js'), original);
      writeFileSync(join(dir, 'entry.js'), "import { parse } from 'lib'; console.log(parse('a&b'));");
      instrumentOnDisk(dir);
      expect(readFileSync(join(pkg, 'index.js'), 'utf8')).toContain('__patchstack_probes');
      const esbuild = await import('esbuild');
      const bundle = async (plugins: never[]) =>
        (await esbuild.build({ entryPoints: [join(dir, 'entry.js')], bundle: true, platform: 'browser', write: false, plugins, logLevel: 'silent' })).outputFiles[0]!.text;
      expect(await bundle([])).toContain('__patchstack_probes');
      const clean = await bundle([patchstackProbesEsbuild() as never]);
      expect(clean).not.toContain('__patchstack_probes');
      expect(clean).toContain('String(s).split("&")');
      // The loader, as the webpack and Turbopack browser rules run it.
      let out: unknown;
      const loader = (await import('../../src/probes/webpack-loader.js')).default;
      loader.call({ resourcePath: join(pkg, 'index.js'), getOptions: () => ({ target: 'browser', originals: true }), callback: (_e: unknown, code: unknown) => (out = code) }, readFileSync(join(pkg, 'index.js'), 'utf8'));
      expect(out).toBe(original);
      // Without a journal the browser rule is not added at all.
      expect(withPatchstackProbes({}, { turbopack: true }).turbopack!.rules!['*.js']).toHaveLength(2);
    } finally {
      remove();
    }
  });
});

describe('esbuild plugin', () => {
  let cleanup = () => {};
  afterEach(() => cleanup());

  it('replaces its banner placeholder, writes the probe map, and maps back to the sources', async () => {
    const { dir, remove } = scratchDir('esbuild-plugin');
    cleanup = remove;
    cpSync(fixture, dir, { recursive: true });
    writeFileSync(join(dir, 'entry.js'), "module.exports = require('edgecases');");
    const esbuild = await import('esbuild');
    await esbuild.build({
      entryPoints: [join(dir, 'entry.js')], bundle: true, platform: 'node', format: 'cjs', outdir: join(dir, 'out'),
      sourcemap: true, logLevel: 'silent', absWorkingDir: dir, plugins: [patchstackProbesEsbuild()],
    });
    const code = readFileSync(join(dir, 'out', 'entry.js'), 'utf8');
    expect(code.startsWith(';(function(){var g;try{g=globalThis}catch(e){return}')).toBe(true);
    expect(code).not.toContain('/*__patchstack_probes__*/');
    const map = JSON.parse(readFileSync(join(dir, 'out', 'patchstack-probes.json'), 'utf8'));
    expect(Object.values(map.modules).map((m: any) => m.prefix)).toContain('edgecases@1.0.0:index.js:');
    // Each function left without a probe is listed with why.
    const skipped = Object.values(map.modules).flatMap((m: any) => m.skipped);
    expect(skipped).toContainEqual({ name: expect.any(String), reason: 'trivial' });
    expect(skipped.every((s: any) => typeof s.name === 'string' && ['trivial', 'asm', 'source-read'].includes(s.reason))).toBe(true);
    const sourceMap = JSON.parse(readFileSync(join(dir, 'out', 'entry.js.map'), 'utf8'));
    expect(sourceMap.sources.some((s: string) => s.endsWith('node_modules/edgecases/index.js'))).toBe(true);
    // Written by esbuild exactly as it writes the application's own files: the map the transform hands it
    // names each file relative to itself, so no path of ours reaches the output.
    const entrySource = sourceMap.sources.find((s: string) => s.endsWith('entry.js'));
    const base = entrySource.slice(0, -'entry.js'.length);
    expect(sourceMap.sources).toContain(`${base}node_modules/edgecases/index.js`);
  });

  it("keeps a CommonJS bundle's 'use strict' and hashbang first", async () => {
    const { dir, remove } = scratchDir('esbuild-strict');
    cleanup = remove;
    mkdirSync(join(dir, 'node_modules', 'strictdep'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'strictdep', 'package.json'), JSON.stringify({ name: 'strictdep', version: '1.0.0' }));
    writeFileSync(join(dir, 'node_modules', 'strictdep', 'index.js'), "exports.mode = function mode() { try { undeclared = 1; return 'sloppy'; } catch { return 'strict'; } };\n");
    writeFileSync(join(dir, 'entry.js'), "#!/usr/bin/env node\n'use strict';\nconsole.log(require('strictdep').mode());\n");
    const esbuild = await import('esbuild');
    const run = async (plugins: unknown[], out: string) => {
      await esbuild.build({
        entryPoints: [join(dir, 'entry.js')], bundle: true, platform: 'node', format: 'cjs', outfile: join(dir, out, 'entry.cjs'),
        logLevel: 'silent', absWorkingDir: dir, plugins: plugins as never,
      });
      const code = readFileSync(join(dir, out, 'entry.cjs'), 'utf8');
      return { result: runNode([join(dir, out, 'entry.cjs')], { cwd: dir }).trim(), code };
    };
    const plain = await run([], 'plain');
    const probes = await run([patchstackProbesEsbuild()], 'probes');
    expect(plain.result).toBe('strict');
    expect(probes.result).toBe('strict');
    // The stub goes on the directive's own line, after it; the reserved banner line stays, empty.
    const lines = probes.code.split('\n');
    expect(lines[0]).toBe('#!/usr/bin/env node');
    expect(lines[1]).toBe('');
    expect(lines[2]!.startsWith('"use strict";;(function(){var g;')).toBe(true);
  });

  it('leaves browser builds alone unless asked', async () => {
    const esbuild = await import('esbuild');
    const result = await esbuild.build({
      entryPoints: [join(fixture, 'node_modules', 'edgecases', 'index.js')], bundle: true, write: false, platform: 'browser',
      logLevel: 'silent', plugins: [patchstackProbesEsbuild()],
    });
    expect(result.outputFiles[0]!.text).not.toContain('patchstack_probes');
  });

  it('does nothing with PATCHSTACK_PROBES=off', async () => {
    const { dir, remove } = scratchDir('esbuild-off');
    cleanup = remove;
    cpSync(fixture, dir, { recursive: true });
    process.env.PATCHSTACK_PROBES = 'off';
    try {
      const esbuild = await import('esbuild');
      const result = await esbuild.build({
        entryPoints: [join(dir, 'node_modules', 'edgecases', 'index.js')], bundle: true, write: false, platform: 'node',
        logLevel: 'silent', plugins: [patchstackProbesEsbuild()],
      });
      expect(result.outputFiles[0]!.text).not.toContain('patchstack_probes');
    } finally {
      delete process.env.PATCHSTACK_PROBES;
    }
  });
});

describe('Vite plugin', () => {
  let cleanup = () => {};
  afterEach(() => cleanup());

  it('leaves what the SSR build bundles alone by default, and bundles dependencies only when asked', async () => {
    const { dir, remove } = scratchDir('vite-externals');
    cleanup = remove;
    cpSync(fixture, dir, { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'edgecases', 'params-named-arguments.js'), "module.exports = 'param-named-arguments';");
    mkdirSync(join(dir, 'node_modules', 'kept'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'kept', 'package.json'), JSON.stringify({ name: 'kept', version: '1.0.0', main: 'index.js' }));
    writeFileSync(join(dir, 'node_modules', 'kept', 'index.js'), 'exports.f = function f(x) { return String(x).trim(); };');
    writeFileSync(join(dir, 'entry.js'), "import E from 'edgecases'; import { f } from 'kept'; export default [E, f];");
    const vite = await import('vite');
    const build = async (out: string, plugin: unknown, ssr: Record<string, unknown> = {}) => {
      await vite.build({ configFile: false, root: dir, logLevel: 'silent', plugins: [plugin as never], ssr, build: { ssr: join(dir, 'entry.js'), outDir: join(dir, out), minify: false } });
      return readdirSync(join(dir, out)).filter((f) => /\.m?js$/.test(f)).map((f) => readFileSync(join(dir, out, f), 'utf8')).join('');
    };
    // Only the listed packages (by default, those with advisories) are bundled: some packages do not
    // survive being bundled, and the rest get probes at load time or on disk.
    // By default nothing changes in what Vite bundles: an external dependency stays external.
    const untouched = await build('untouched', patchstackProbes({ include: ['edgecases', 'kept'] }));
    expect(untouched).toMatch(/from ["']edgecases["']/);
    expect(await patchstackProbes().config({}, { command: 'build' })).toBeNull();
    const bundled = await build('default', patchstackProbes({ include: ['edgecases', 'kept'], bundleDependencies: true }), { external: ['kept'] });
    expect(bundled).toContain('edgecases@1.0.0:index.js:');
    // What the config keeps external stays external.
    expect(bundled).toMatch(/from ["']kept["']/);
    expect(await build('unlisted', patchstackProbes({ include: ['other'], bundleDependencies: true }))).toMatch(/from ["']edgecases["']/);
    // Asked to bundle, it bundles the packages with advisories, less those that load parts of themselves by name.
    const defaults = (await patchstackProbes({ bundleDependencies: true }).config({}, { command: 'build' }))!.ssr.noExternal as string[];
    expect(defaults).toEqual(expect.arrayContaining(['qs', 'liquidjs', 'jsonata', 'handlebars']));
    expect(ADVISORY_PACKAGES.filter((n) => !defaults.includes(n)).sort()).toEqual(['@adonisjs/bodyparser', '@mikro-orm/core', '@payloadcms/drizzle', 'jspdf', 'mongoose', 'mysql2', 'next-auth', 'protobufjs', 'sequelize', 'sharp']);
    expect(((await patchstackProbes({ include: ['*', 'mongoose'], bundleDependencies: true }).config({}, { command: 'build' }))!.ssr.noExternal as string[])).toContain('mongoose');
    const external = await build('external', patchstackProbes({ bundleDependencies: false }));
    expect(external).not.toContain('edgecases@1.0.0');
    expect(await patchstackProbes({ bundleDependencies: true }).config({ ssr: { noExternal: ['x'] } }, { command: 'build' })).toBeNull();
    // A failed build that bundled dependencies says how to keep them external.
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (message: string) => warned.push(message);
    try {
      const plugin = patchstackProbes({ bundleDependencies: true });
      await plugin.config({}, { command: 'build' });
      plugin.buildEnd(new Error('MISSING_EXPORT'));
    } finally {
      console.warn = warn;
    }
    expect(warned[0]).toContain('bundleDependencies: false');
    // Under `vite dev` it bundles nothing; it only gives the dependency prebundling the originals.
    expect(await patchstackProbes({ bundleDependencies: true }).config({}, { command: 'serve' })).not.toHaveProperty('ssr');
    expect(await patchstackProbes().config.call({ meta: { rolldownVersion: '1.0.0' } }, {}, { command: 'serve' })).toEqual({ optimizeDeps: { rolldownOptions: { plugins: [expect.objectContaining({ name: 'patchstack:probes-originals' })] } } });
    expect(await patchstackProbes().config.call({ meta: {} }, {}, { command: 'serve' })).toEqual({ optimizeDeps: { esbuildOptions: { plugins: [expect.objectContaining({ name: 'patchstack:probes-originals' })] } } });
    expect(await patchstackProbes({ client: true }).config({}, { command: 'serve' })).toBeNull();
  }, 60_000);

  it('instruments the server build and leaves the client build alone', async () => {
    const { dir, remove } = scratchDir('vite-plugin');
    cleanup = remove;
    cpSync(fixture, dir, { recursive: true });
    writeFileSync(join(dir, 'entry.js'), "import E from 'edgecases'; export default E;");
    // Rolldown refuses a parameter named `arguments` with or without probes.
    writeFileSync(join(dir, 'node_modules', 'edgecases', 'params-named-arguments.js'), "module.exports = 'param-named-arguments';");
    const vite = await import('vite');
    const common = { configFile: false as const, root: dir, logLevel: 'silent' as const, plugins: [patchstackProbes()] };
    await vite.build({ ...common, ssr: { noExternal: true }, build: { ssr: join(dir, 'entry.js'), outDir: join(dir, 'server'), minify: false } });
    await vite.build({ ...common, build: { lib: { entry: join(dir, 'entry.js'), formats: ['es'], fileName: 'client' }, outDir: join(dir, 'client'), minify: false } });
    const server = readdirSync(join(dir, 'server'));
    expect(server).toContain('patchstack-probes.json');
    const serverCode = server.filter((f) => /\.m?js$/.test(f)).map((f) => readFileSync(join(dir, 'server', f), 'utf8')).join('');
    // Rolldown reprints the code, so look for the stub's first statement rather than its exact text, and
    // check it comes before the first probe.
    const stub = serverCode.search(/\(function\s*\(\)\s*\{\s*var g;\s*try\s*\{\s*g = globalThis;/);
    const probe = serverCode.search(/typeof \$ps_?[0-9a-z]{9,} == "function"/);
    expect(stub).toBeGreaterThanOrEqual(0);
    expect(probe).toBeGreaterThan(stub);
    const clientCode = readdirSync(join(dir, 'client')).filter((f) => /\.m?js$/.test(f)).map((f) => readFileSync(join(dir, 'client', f), 'utf8')).join('');
    expect(clientCode).not.toContain('patchstack_probes');
    expect(existsSync(join(dir, 'client', 'patchstack-probes.json'))).toBe(false);
  }, 60_000);

  it('does not instrument a server bundle a framework builds again from node_modules', async () => {
    const { dir, remove } = scratchDir('vite-twice');
    cleanup = remove;
    cpSync(fixture, dir, { recursive: true });
    writeFileSync(join(dir, 'entry.js'), "import E from 'edgecases'; export default E;");
    writeFileSync(join(dir, 'node_modules', 'edgecases', 'params-named-arguments.js'), "module.exports = 'param-named-arguments';");
    const vite = await import('vite');
    const common = { configFile: false as const, root: dir, logLevel: 'silent' as const, plugins: [patchstackProbes()], ssr: { noExternal: true } };
    // The first pass writes where a framework keeps its intermediate server build; the second bundles that.
    const first = join(dir, 'node_modules', '.nitro', 'vite', 'services', 'ssr');
    await vite.build({ ...common, build: { ssr: join(dir, 'entry.js'), outDir: first, minify: false, rollupOptions: { output: { entryFileNames: 'index.js' } } } });
    writeFileSync(join(dir, 'second.js'), "export { default } from './node_modules/.nitro/vite/services/ssr/index.js';");
    await vite.build({ ...common, build: { ssr: join(dir, 'second.js'), outDir: join(dir, 'final'), minify: false } });
    const before = JSON.parse(readFileSync(join(first, 'patchstack-probes.json'), 'utf8'));
    const after = JSON.parse(readFileSync(join(dir, 'final', 'patchstack-probes.json'), 'utf8'));
    expect(Object.keys(after.modules)).toEqual(Object.keys(before.modules));
    const code = readdirSync(join(dir, 'final')).filter((f) => /\.m?js$/.test(f)).map((f) => readFileSync(join(dir, 'final', f), 'utf8')).join('');
    expect(code).not.toMatch(/\(unknown\)@0\.0\.0/);
    const firstCode = readdirSync(first).filter((f) => /\.m?js$/.test(f)).map((f) => readFileSync(join(first, f), 'utf8')).join('');
    const count = (text: string) => (text.match(/=="function"\)|== "function"\)/g) ?? []).length;
    expect(count(code)).toBe(count(firstCode));
  }, 60_000);

  it("keeps a CommonJS chunk's 'use strict' first", async () => {
    const { dir, remove } = scratchDir('vite-cjs');
    cleanup = remove;
    mkdirSync(join(dir, 'node_modules', 'strictdep'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'strictdep', 'package.json'), JSON.stringify({ name: 'strictdep', version: '1.0.0', type: 'module', main: 'index.js' }));
    writeFileSync(
      join(dir, 'node_modules', 'strictdep', 'index.js'),
      "export function mode() { try { undeclared = 1; return 'sloppy'; } catch { return 'strict'; } }\n",
    );
    writeFileSync(join(dir, 'entry.js'), "import { mode } from 'strictdep'; console.log(mode());");
    const vite = await import('vite');
    const run = async (plugins: unknown[], out: string) => {
      await vite.build({
        configFile: false, root: dir, logLevel: 'silent', plugins: plugins as never, ssr: { noExternal: true },
        build: { ssr: join(dir, 'entry.js'), outDir: join(dir, out), minify: false, rollupOptions: { output: { format: 'cjs', entryFileNames: 'entry.cjs', strict: true } } },
      });
      return runNode([join(dir, out, 'entry.cjs')], { cwd: dir }).trim();
    };
    expect(await run([], 'plain')).toBe('strict');
    expect(await run([patchstackProbes()], 'probes')).toBe('strict');
  }, 60_000);
});

describe('the build plan cache', () => {
  it('keep the plans a build made for the next one', async () => {
    const { dir, remove } = scratchDir('build-cache');
    try {
      const pkg = join(dir, 'node_modules', 'lib');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
      const source = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
      const cacheDir = join(dir, 'cache');
      const first = new ProbeBuildSession({ cacheDir }, 'node').transform(source, join(pkg, 'index.js'))!;
      await new Promise((r) => setTimeout(r, 300));
      expect(readdirSync(join(cacheDir, PLAN_FOLDER), { recursive: true }).filter((f) => String(f).endsWith('.json'))).toHaveLength(1);
      expect(new ProbeBuildSession({ cacheDir }, 'node').transform(source, join(pkg, 'index.js'))!.code).toBe(first.code);
    } finally {
      remove();
    }
  });
});

describe('webpack and Next.js', () => {
  it('add probes to server and edge builds only, the edge build as an edge target', () => {
    const wrapped = withPatchstackProbes({ reactStrictMode: true });
    const server = wrapped.webpack!({ plugins: [] }, { isServer: true, nextRuntime: 'nodejs' }) as { plugins: unknown[] };
    const edge = wrapped.webpack!({ plugins: [] }, { isServer: true, nextRuntime: 'edge' }) as { plugins: unknown[] };
    const client = wrapped.webpack!({ plugins: [] }, { isServer: false }) as { plugins: unknown[] };
    expect((server.plugins[0] as PatchstackProbesWebpackPlugin).options.target).toBe('node');
    expect((edge.plugins[0] as PatchstackProbesWebpackPlugin).options.target).toBe('edge');
    // The client build gets the plugin as a browser target, which adds probes to nothing.
    expect((client.plugins[0] as PatchstackProbesWebpackPlugin).options.target).toBe('browser');
    expect(wrapped.reactStrictMode).toBe(true);
  });

  it('rebuild correctly from a persistent cache after a dependency changes', async () => {
    const { dir, remove } = scratchDir('webpack-cache');
    try {
      for (const [name, body] of [['a', 'return Math.abs(x) + 1;'], ['b', 'return Math.abs(x) * 2;']]) {
        mkdirSync(join(dir, 'node_modules', name!), { recursive: true });
        writeFileSync(join(dir, 'node_modules', name!, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
        writeFileSync(join(dir, 'node_modules', name!, 'index.js'), `exports.f = function f(x) { ${body} };\n`);
      }
      // Prints the result and the registered module keys.
      const entry = (tag: string) =>
        `const sum = require('a').f(1) + require('b').f(2); // ${tag}\n` +
        'console.log(JSON.stringify({ sum, keys: globalThis.__patchstack_probes.m.map((m) => m[0]) }));';
      writeFileSync(join(dir, 'entry.js'), entry('first'));
      const loader = await webpackLoader();
      const { default: webpack } = await import('webpack');
      const build = async () => {
        const compiler = webpack({
          mode: 'production', target: 'node', context: dir, entry: join(dir, 'entry.js'),
          output: { path: join(dir, 'dist'), filename: 'main.cjs' },
          cache: { type: 'filesystem', cacheDirectory: join(dir, '.cache') },
          plugins: [new PatchstackProbesWebpackPlugin({ loader }) as never],
        });
        const stats = await new Promise<import('webpack').Stats>((resolve, reject) =>
          compiler.run((error, result) => (error || !result ? reject(error) : resolve(result))),
        );
        await new Promise((resolve) => compiler.close(resolve));
        expect(stats.hasErrors()).toBe(false);
        // Which dependency modules webpack built this time rather than took from its cache.
        const built = (stats.toJson({ modules: true }).modules ?? [])
          .filter((m) => m.built && /node_modules/.test(m.name ?? ''))
          .map((m) => m.name!.replace(/.*node_modules\//, ''))
          .sort();
        const { sum, keys } = JSON.parse(runNode([join(dir, 'dist', 'main.cjs')], { cwd: dir }).trim());
        const map = JSON.parse(readFileSync(join(dir, 'dist', 'patchstack-probes.json'), 'utf8'));
        expect([...keys].sort()).toEqual(Object.keys(map.modules).sort());
        expect(keys).toHaveLength(2);
        return { sum, built };
      };
      expect(await build()).toEqual({ sum: 6, built: ['a/index.js', 'b/index.js'] });
      writeFileSync(join(dir, 'entry.js'), entry('second')); // only application code changes
      // Instrumented dependencies come from the cache, and the probe map still lists them.
      expect(await build()).toEqual({ sum: 6, built: [] });
      writeFileSync(join(dir, 'node_modules', 'b', 'index.js'), 'exports.f = function f(x) { return Math.abs(x) * 3; };\n');
      expect(await build()).toEqual({ sum: 8, built: ['b/index.js'] });
    } finally {
      remove();
    }
  }, 120_000);

  it('bundle dependencies instrumented on disk with one copy of the registry stub, at the top of the chunk', async () => {
    const { dir, remove } = scratchDir('webpack-disk-stub');
    try {
      for (const [name, body] of [['a', 'return Math.abs(x) + 1;'], ['b', 'return Math.abs(x) * 2;']]) {
        mkdirSync(join(dir, 'node_modules', name!), { recursive: true });
        writeFileSync(join(dir, 'node_modules', name!, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
        writeFileSync(join(dir, 'node_modules', name!, 'index.js'), `exports.f = function f(x) { ${body} };\n`);
      }
      instrumentOnDisk(dir);
      writeFileSync(join(dir, 'entry.js'),
        "const sum = require('a').f(1) + require('b').f(2);\n" +
        'console.log(JSON.stringify({ sum, modules: globalThis.__patchstack_probes.m.length }));');
      const loader = await webpackLoader();
      const { default: webpack } = await import('webpack');
      const compiler = webpack({
        mode: 'production', target: 'node', context: dir, entry: join(dir, 'entry.js'),
        output: { path: join(dir, 'dist'), filename: 'main.cjs' },
        optimization: { minimize: false },
        plugins: [new PatchstackProbesWebpackPlugin({ loader }) as never],
      });
      await new Promise((resolve, reject) => compiler.run((error, result) => (error || result?.hasErrors() ? reject(error ?? result?.toString()) : resolve(result))));
      await new Promise((resolve) => compiler.close(resolve));
      const out = readFileSync(join(dir, 'dist', 'main.cjs'), 'utf8');
      expect(out.split(STUB_SOURCE)).toHaveLength(2);
      expect(out.indexOf(STUB_SOURCE)).toBeLessThan(out.indexOf('Math.abs'));
      expect(JSON.parse(runNode([join(dir, 'dist', 'main.cjs')], { cwd: dir }).trim())).toEqual({ sum: 6, modules: 2 });
    } finally {
      remove();
    }
  }, 120_000);

  it("keep the bundle strict when output is not wrapped in a function", async () => {
    const { dir, remove } = scratchDir('webpack-strict');
    try {
      mkdirSync(join(dir, 'node_modules', 'strictdep'), { recursive: true });
      writeFileSync(join(dir, 'node_modules', 'strictdep', 'package.json'), JSON.stringify({ name: 'strictdep', version: '1.0.0', type: 'module' }));
      writeFileSync(join(dir, 'node_modules', 'strictdep', 'index.js'), "export function mode() { try { undeclared = 1; return 'sloppy'; } catch { return 'strict'; } }\n");
      writeFileSync(join(dir, 'entry.mjs'), "import { mode } from 'strictdep'; console.log(mode());\n");
      const loader = await webpackLoader();
      const { default: webpack } = await import('webpack');
      const build = async (plugins: unknown[], out: string) => {
        const compiler = webpack({
          mode: 'none', target: 'node', context: dir, entry: join(dir, 'entry.mjs'),
          output: { path: join(dir, out), filename: 'main.cjs', iife: false },
          plugins: plugins as never,
        });
        await new Promise((resolve, reject) => compiler.run((error, result) => (error || result?.hasErrors() ? reject(error ?? result?.toString()) : resolve(result))));
        await new Promise((resolve) => compiler.close(resolve));
        return runNode([join(dir, out, 'main.cjs')], { cwd: dir }).trim();
      };
      expect(await build([], 'plain')).toBe('strict');
      expect(await build([new PatchstackProbesWebpackPlugin({ loader })], 'probes')).toBe('strict');
    } finally {
      remove();
    }
  }, 120_000);

  it('leave builds for the browser alone unless asked', () => {
    const rules: unknown[] = [];
    const compiler = { options: { module: { rules }, target: 'web' }, hooks: { thisCompilation: { tap() {} } } };
    // Only the rule that swaps in the originals of files `probes instrument` changed on disk.
    new PatchstackProbesWebpackPlugin().apply(compiler as never);
    expect(rules).toHaveLength(1);
    expect((rules[0] as { use: Array<{ options: unknown }> }).use[0]!.options).toEqual({ target: 'browser', originals: true });
    new PatchstackProbesWebpackPlugin({ client: true }).apply({ ...compiler, webpack: {} } as never);
    expect(rules).toHaveLength(2);
    expect((rules[1] as { use: Array<{ options: { originals?: boolean } }> }).use[0]!.options.originals).toBeUndefined();
  });

  it('keep a webpack function the config already has', () => {
    const seen: string[] = [];
    const wrapped = withPatchstackProbes({ webpack: (config: { plugins?: unknown[] }) => { seen.push('own'); return config; } });
    wrapped.webpack!({ plugins: [] }, { isServer: true });
    expect(seen).toEqual(['own']);
  });

  it('add Turbopack rules for dependencies on the server, beside rules the config already has', () => {
    const own = { loaders: ['svg-loader'], as: '*.js' };
    const wrapped = withPatchstackProbes({ turbopack: { rules: { '*.js': own } } } as never, { turbopack: true, include: ['qs'] }) as any;
    const rules = wrapped.turbopack.rules;
    expect(Object.keys(rules).sort()).toEqual(['*.cjs', '*.cts', '*.js', '*.jsx', '*.mjs', '*.mts', '*.ts', '*.tsx']);
    expect(rules['*.js'][0]).toBe(own);
    const [node, edge] = rules['*.mjs'];
    expect(node.condition).toEqual({ all: ['foreign', 'node'] });
    expect(edge.condition).toEqual({ all: ['foreign', 'edge-light'] });
    expect(node.loaders[0].options).toEqual({ include: ['qs'], advisoryRoot: process.cwd(), target: 'node', standalone: true });
    expect(edge.loaders[0].options.target).toBe('edge');
    // Loader options must survive Next.js serialising them for its workers.
    expect(JSON.parse(JSON.stringify(rules))).toEqual(rules);
    expect(withPatchstackProbes({}, { turbopack: false })).not.toHaveProperty('turbopack');
  });

  it('bundle Pages Router dependencies only when asked, and never over the config', () => {
    expect(withPatchstackProbes({}, { turbopack: false })).not.toHaveProperty('bundlePagesRouterDependencies');
    expect(withPatchstackProbes({}, { turbopack: false, bundleDependencies: true }).bundlePagesRouterDependencies).toBe(true);
    expect(withPatchstackProbes({ bundlePagesRouterDependencies: false }, { turbopack: false, bundleDependencies: true }).bundlePagesRouterDependencies).toBe(false);
  });

  it('wrap what a config function or promise gives, keeping every setting', async () => {
    const fromFunction = withPatchstackProbes((phase: string, { defaultConfig }: { defaultConfig: object }) => ({ ...defaultConfig, phase, reactStrictMode: true }), { turbopack: false });
    const config = fromFunction('phase-production-build', { defaultConfig: { poweredByHeader: false } }) as any;
    expect(config).toMatchObject({ phase: 'phase-production-build', reactStrictMode: true, poweredByHeader: false });
    expect(config.webpack).toBeTypeOf('function');
    const asyncFunction = withPatchstackProbes(async () => ({ reactStrictMode: true }), { turbopack: false });
    expect(await asyncFunction()).toMatchObject({ reactStrictMode: true });
    const promised = await withPatchstackProbes(Promise.resolve({ reactStrictMode: true }), { turbopack: false });
    expect(promised).toMatchObject({ reactStrictMode: true });
  });

  it('change nothing with PATCHSTACK_PROBES=off', () => {
    process.env.PATCHSTACK_PROBES = 'off';
    try {
      const config = { reactStrictMode: true };
      expect(withPatchstackProbes(config)).toBe(config);
    } finally {
      delete process.env.PATCHSTACK_PROBES;
    }
  });

  it('fall back to self-contained modules on webpack 4, where no banner can be added', () => {
    const rules: any[] = [];
    let tapped = false;
    const compiler = { options: { module: { rules }, target: 'node' }, hooks: { thisCompilation: { tap() { tapped = true; } } } };
    new PatchstackProbesWebpackPlugin().apply(compiler as never);
    expect(rules).toHaveLength(1);
    expect(rules[0].use[0].options).toMatchObject({ target: 'node', standalone: true });
    expect(tapped).toBe(false);
  });

  it('load as webpack 4 loads it, with options on `query`, and give each module its own stub', async () => {
    const { default: load } = await import('../../src/probes/webpack-loader.js');
    const file = join(fixture, 'node_modules', 'edgecases', 'index.js');
    let out = '';
    load.call({ resourcePath: file, query: { target: 'node', standalone: true }, callback: (_e: unknown, code?: string) => { out = code!; } } as never, readFileSync(file, 'utf8'));
    expect(out.startsWith(';(function(){var g;') || out.includes(STUB_SOURCE)).toBe(true);
    expect(out).toContain('"edgecases@1.0.0:index.js:"');
  });
});

describe('Turbopack production builds for Node', () => {
  const previous = process.env.NODE_ENV;
  const phase = process.env.NEXT_PHASE;
  afterEach(() => {
    process.env.NODE_ENV = previous;
    if (phase === undefined) delete process.env.NEXT_PHASE;
    else process.env.NEXT_PHASE = phase;
  });

  it('share one stub, alias it, gather the names after compiling, and trace the map', async () => {
    process.env.NODE_ENV = 'production';
    process.env.NEXT_PHASE = 'phase-production-build';
    const seen: unknown[] = [];
    const own = async (context: unknown) => void seen.push(context);
    const wrapped = withPatchstackProbes(
      { distDir: 'out', compiler: { runAfterProductionCompile: own }, turbopack: { resolveAlias: { a: './a.js' } }, outputFileTracingIncludes: { '/api': ['./x'] } } as never,
      { turbopack: true },
    ) as any;
    const [node, edge] = wrapped.turbopack.rules['*.js'];
    expect(node.loaders[0].options.shared.module).toBe(TURBOPACK_STUB);
    expect(edge.loaders[0].options).toMatchObject({ target: 'edge', standalone: true });
    expect(edge.loaders[0].options.shared).toBeUndefined();
    const alias = wrapped.turbopack.resolveAlias[TURBOPACK_STUB];
    expect(wrapped.turbopack.resolveAlias.a).toBe('./a.js');
    expect(alias).toMatch(/^\.\/node_modules\/\.cache\/patchstack-probes\/turbopack-stub-[0-9a-f]{12}\.mjs$/);
    expect(readFileSync(join(process.cwd(), alias), 'utf8').startsWith(STUB_SOURCE)).toBe(true);
    expect(wrapped.outputFileTracingIncludes).toEqual({ '/api': ['./x'], '/**': ['./out/server/chunks/patchstack-probes.json', './out/server/chunks/patchstack-probes-start.cjs'] });
    expect(JSON.parse(JSON.stringify(wrapped.turbopack.rules))).toEqual(wrapped.turbopack.rules);
    // The config's own step still runs, before the probe map is written.
    const { dir, remove } = scratchDir('turbopack-after');
    try {
      const entry = join(dir, 'out', 'server', 'app', 'route.js');
      mkdirSync(dirname(entry), { recursive: true });
      writeFileSync(join(dir, 'out', 'server', 'app-paths-manifest.json'), JSON.stringify({ '/route': 'app/route.js' }));
      writeFileSync(entry, 'module.exports = {};');
      writeFileSync(`${entry}.nft.json`, '{}');
      await wrapped.compiler.runAfterProductionCompile({ distDir: join(dir, 'out'), projectDir: dir });
      expect(seen).toHaveLength(1);
      expect(readFileSync(entry, 'utf8')).toContain('@patchstack/connect.nextRequests');
    } finally {
      remove();
    }
    // A build with a NODE_ENV of the app's own has the step too, where the installed Next.js knows it.
    process.env.NODE_ENV = 'staging';
    const { dir: project, remove: removeProject } = scratchDir('next-schema');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(project);
    try {
      mkdirSync(join(project, 'node_modules', 'next', 'dist', 'server'), { recursive: true });
      writeFileSync(join(project, 'node_modules', 'next', 'package.json'), '{"name":"next","version":"16.0.0"}');
      writeFileSync(join(project, 'node_modules', 'next', 'dist', 'server', 'config-schema.js'), 'runAfterProductionCompile');
      expect(withPatchstackProbes({}, { turbopack: true })).toHaveProperty('compiler.runAfterProductionCompile');
    } finally {
      cwd.mockRestore();
      removeProject();
    }
    // Outside a production build (`next dev`) each module carries both, as before.
    process.env.NODE_ENV = 'development';
    delete process.env.NEXT_PHASE;
    const dev = withPatchstackProbes({}, { turbopack: true }) as any;
    expect(dev.turbopack.rules['*.js'][0].loaders[0].options).toMatchObject({ target: 'node', standalone: true });
    expect(dev).not.toHaveProperty('compiler');
    // `next start` loads the config in production too, and writes nothing.
    process.env.NODE_ENV = 'production';
    delete process.env.NEXT_PHASE;
    expect((withPatchstackProbes({}, { turbopack: true }) as any).turbopack.rules['*.js'][0].loaders[0].options.standalone).toBe(true);
    const started = (withPatchstackProbes(() => ({}), { turbopack: true }) as any)('phase-production-server');
    expect(started.turbopack.rules['*.js'][0].loaders[0].options.standalone).toBe(true);
    const built = (withPatchstackProbes(() => ({}), { turbopack: true }) as any)('phase-production-build');
    expect(built.turbopack.rules['*.js'][0].loaders[0].options.shared.module).toBe(TURBOPACK_STUB);
    process.env.NEXT_PHASE = 'phase-production-build';
    expect((withPatchstackProbes({}, { turbopack: true, turbopackProbeMap: false }) as any).turbopack.rules['*.js'][0].loaders[0].options.standalone).toBe(true);
  });

  it('fall back to a stub in each module where the shared one cannot be written', () => {
    process.env.NODE_ENV = 'production';
    process.env.NEXT_PHASE = 'phase-production-build';
    const { dir, remove } = scratchDir('turbopack-readonly');
    const cwd = process.cwd();
    const warn = console.warn;
    const warned: string[] = [];
    try {
      // `node_modules/.cache` is a file: nothing can be written under it.
      mkdirSync(join(dir, 'node_modules'), { recursive: true });
      writeFileSync(join(dir, 'node_modules', '.cache'), '');
      process.chdir(dir);
      console.warn = (m: string) => void warned.push(m);
      const wrapped = withPatchstackProbes({}, { turbopack: true }) as any;
      expect(wrapped.turbopack.rules['*.js'][0].loaders[0].options.standalone).toBe(true);
      expect(wrapped).not.toHaveProperty('compiler');
      expect(warned[0]).toContain('could not write the shared probe stub');
    } finally {
      console.warn = warn;
      process.chdir(cwd);
      remove();
    }
  });

  it('trace the probe map under experimental before Next.js 15, and say that a Turbopack build before 16 reads disk probes, whatever is on disk', () => {
    process.env.NODE_ENV = 'production';
    process.env.NEXT_PHASE = 'phase-production-build';
    const cwd = process.cwd();
    const warn = console.warn;
    const turbopack = process.env.TURBOPACK;
    for (const [version, nested] of [['14.2.35', true], ['15.5.9', false]] as const) {
      const { dir, remove } = scratchDir('next-major');
      const warned: string[] = [];
      try {
        mkdirSync(join(dir, 'node_modules', 'next'), { recursive: true });
        writeFileSync(join(dir, 'package.json'), '{}');
        writeFileSync(join(dir, 'node_modules', 'next', 'package.json'), JSON.stringify({ name: 'next', version }));
        process.chdir(dir);
        process.env.TURBOPACK = '1';
        console.warn = (m: string) => void warned.push(m);
        const wrapped = withPatchstackProbes({ experimental: { other: true } } as never) as any;
        const traced = { '/**': ['./.next/server/chunks/patchstack-probes.json', './.next/server/chunks/patchstack-probes-start.cjs'] };
        if (nested) {
          expect(wrapped.outputFileTracingIncludes).toBeUndefined();
          expect(wrapped.experimental).toEqual({ other: true, outputFileTracingIncludes: traced });
        } else {
          expect(wrapped.outputFileTracingIncludes).toEqual(traced);
          expect(wrapped.experimental).toEqual({ other: true });
        }
        expect(warned.some((m) => m.includes('next build --turbopack'))).toBe(true);
      } finally {
        console.warn = warn;
        process.chdir(cwd);
        if (turbopack === undefined) delete process.env.TURBOPACK;
        else process.env.TURBOPACK = turbopack;
        remove();
      }
    }
  });

  it('give Next.js 15 Turbopack rules nested by condition where its config schema takes them', () => {
    // Loaded by `next dev`, which always gets the browser originals.
    process.env.NODE_ENV = 'development';
    const cwd = process.cwd();
    const warn = console.warn;
    const { dir, remove } = scratchDir('next-15-nested');
    const warned: string[] = [];
    try {
      mkdirSync(join(dir, 'node_modules', 'next', 'dist', 'server'), { recursive: true });
      writeFileSync(join(dir, 'package.json'), '{}');
      writeFileSync(join(dir, 'node_modules', 'next', 'package.json'), JSON.stringify({ name: 'next', version: '15.5.9' }));
      // The part of Next.js 15's schema the wrapper reads: the built-in conditions and the top-level key.
      writeFileSync(join(dir, 'node_modules', 'next', 'dist', 'server', 'config-schema.js'), "_zod.z.literal('foreign'), _zod.z.literal('edge-light')\nturbopack: zTurbopackConfig.optional(),\n");
      process.chdir(dir);
      console.warn = (m: string) => void warned.push(m);
      const own = { loaders: ['own-loader'] };
      const wrapped = withPatchstackProbes({ turbopack: { rules: { '*.ts': own } } } as never, { include: ['qs'] }) as any;
      const rule = wrapped.turbopack.rules['*.js'];
      expect(Object.keys(rule)).toEqual(['foreign']);
      expect(Object.keys(rule.foreign)).toEqual(['node', 'edge-light', 'browser']);
      expect(rule.foreign.node.loaders[0].options).toMatchObject({ target: 'node', include: ['qs'] });
      expect(rule.foreign['edge-light'].loaders[0].options.target).toBe('edge');
      // The browser gets the originals of what `probes instrument` changed on disk.
      expect(rule.foreign.browser.loaders[0].options).toEqual({ target: 'browser', originals: true });
      // A glob the config already has a rule for keeps it alone, and the build says so.
      expect(wrapped.turbopack.rules['*.ts']).toBe(own);
      expect(warned.some((m) => m.includes('*.ts'))).toBe(true);
      expect(warned.some((m) => m.includes('next build --turbopack'))).toBe(false);
      // Only where the schema takes them: an older Next.js 15 gets no rules.
      writeFileSync(join(dir, 'node_modules', 'next', 'dist', 'server', 'config-schema.js'), "experimental: { turbo: zTurbo }\n");
      expect(withPatchstackProbes({})).not.toHaveProperty('turbopack');
    } finally {
      console.warn = warn;
      process.chdir(cwd);
      remove();
    }
  });

  it('write a shared file whole, from any number of writers, and leave no temporary file', async () => {
    const { writeWhole } = await import('../../src/probes/write-whole.js');
    const { dir, remove } = scratchDir('write-whole');
    try {
      const file = join(dir, 'a', 'k.json');
      for (let i = 0; i < 20; i++) writeWhole(file, '{"same":true}');
      expect(readFileSync(file, 'utf8')).toBe('{"same":true}');
      expect(readdirSync(join(dir, 'a'))).toEqual(['k.json']);
    } finally {
      remove();
    }
  });

  it('import the shared stub instead of carrying it, and leave the names to a record', async () => {
    const { default: load } = await import('../../src/probes/webpack-loader.js');
    const { dir, remove } = scratchDir('turbopack-records');
    try {
      const records = join(dir, 'records');
      const run = (file: string, source: string) => {
        let out = '';
        load.call({ resourcePath: file, getOptions: () => ({ target: 'node', shared: { module: TURBOPACK_STUB, records } }), callback: (_e: unknown, code?: string) => { out = code!; } } as never, source);
        return out;
      };
      const cjsFile = join(fixture, 'node_modules', 'edgecases', 'index.js');
      const cjs = run(cjsFile, readFileSync(cjsFile, 'utf8'));
      expect(cjs).toContain(`;require(${JSON.stringify(TURBOPACK_STUB)});`);
      expect(cjs).not.toContain(STUB_SOURCE);
      const key = /__patchstack_probes\.r\("(_?[0-9a-z]{10})",\d+,"edgecases@1\.0\.0:index\.js:",\d+\)/.exec(cjs)![1]!;
      expect(JSON.parse(readFileSync(join(records, `${key}.json`), 'utf8')).names.length).toBeGreaterThan(0);
      const esm = run(join(dir, 'node_modules', 'm', 'index.mjs'), 'export function parse(a) { return a.split(","); }\n');
      // Not an instrumented package path: unchanged. The ESM form is covered through the session.
      expect(esm).not.toContain('require(');
      const session = new ProbeBuildSession({ names: 'manifest' }, 'node');
      const pkg = join(fixture, 'node_modules', 'edgecases', 'index.mjs');
      const out = session.transform('export function parse(a) { return a.split(","); }\n', pkg, 'shared', false, TURBOPACK_STUB);
      expect(out?.code).toContain(`;import ${JSON.stringify(TURBOPACK_STUB)};`);
    } finally {
      remove();
    }
  });

  it('write the probe map from the records of the modules the build emitted, and list it in each route trace', () => {
    const { dir, remove } = scratchDir('turbopack-gather');
    try {
      const server = join(dir, '.next', 'server');
      const records = join(dir, 'records');
      mkdirSync(join(server, 'chunks'), { recursive: true });
      mkdirSync(join(server, 'app', 'api'), { recursive: true });
      mkdirSync(records);
      writeFileSync(join(server, 'chunks', 'a.js'), 'x;__patchstack_probes.r("aaaaaaaaaa",1,"p@1:a.js:",0);__patchstack_probes.r("bbbbbbbbbb",1,"p@1:b.js:",0);__patchstack_probes.r("cccccccccc",1,"q@1:c.js:",0,["f"],"00000000")');
      writeFileSync(join(records, 'aaaaaaaaaa.json'), JSON.stringify({ prefix: 'p@1:a.js:', returnProbes: false, names: ['f'], fingerprints: '00000000', skipped: [] }));
      writeFileSync(join(records, 'stalestale.json'), '{}');
      writeFileSync(join(server, 'app', 'api', 'route.js.nft.json'), JSON.stringify({ version: 1, files: ['../../chunks/a.js'] }));
      const warn = console.warn;
      const warned: string[] = [];
      console.warn = (m: string) => void warned.push(m);
      let result;
      try {
        result = gatherProbeMap(server, records);
      } finally {
        console.warn = warn;
      }
      expect(result).toEqual({ modules: 1, missing: ['bbbbbbbbbb'] });
      expect(warned[0]).toContain('1 instrumented modules have no probe names');
      const map = JSON.parse(readFileSync(join(server, 'chunks', 'patchstack-probes.json'), 'utf8'));
      expect(Object.keys(map.modules)).toEqual(['aaaaaaaaaa']);
      expect(JSON.parse(readFileSync(join(server, 'app', 'api', 'route.js.nft.json'), 'utf8')).files).toEqual(['../../chunks/a.js', '../../chunks/patchstack-probes.json', '../../chunks/patchstack-probes-start.cjs']);
      gatherProbeMap(server, records);
      expect(JSON.parse(readFileSync(join(server, 'app', 'api', 'route.js.nft.json'), 'utf8')).files).toHaveLength(3);
    } finally {
      remove();
    }
  });

  it('write the starter, and no map, for files `probes instrument` had changed, which carry their names', () => {
    const { dir, remove } = scratchDir('turbopack-disk');
    try {
      const server = join(dir, '.next', 'server');
      mkdirSync(join(server, 'chunks', 'ssr'), { recursive: true });
      mkdirSync(join(server, 'app'), { recursive: true });
      writeFileSync(join(server, 'chunks', 'ssr', 'a.js'), '__patchstack_probes.r("cccccccccc",1,"q@1:c.js:",0,["f"],"00000000")');
      writeFileSync(join(server, 'app', 'page.js.nft.json'), JSON.stringify({ version: 1, files: [] }));
      expect(gatherProbeMap(server, join(dir, 'records'), dir)).toEqual({ modules: 0, missing: [] });
      expect(existsSync(join(server, 'chunks', 'patchstack-probes.json'))).toBe(false);
      expect(JSON.parse(readFileSync(join(server, 'app', 'page.js.nft.json'), 'utf8')).files).toEqual(['../chunks/patchstack-probes-start.cjs']);
    } finally {
      remove();
    }
  });

  it('keep the names a webpack build wrote into the map itself, and say nothing about them', () => {
    const { dir, remove } = scratchDir('webpack-gather');
    try {
      const chunks = join(dir, '.next', 'server', 'chunks');
      const records = join(dir, 'records');
      mkdirSync(chunks, { recursive: true });
      mkdirSync(records);
      const record = (name: string) => ({ prefix: `p@1:${name}.js:`, returnProbes: false, names: [name], fingerprints: '00000000', skipped: [] });
      writeFileSync(join(chunks, 'a.js'), '__patchstack_probes.r("aaaaaaaaaa",1,"p@1:a.js:",0);__patchstack_probes.r("bbbbbbbbbb",1,"p@1:b.js:",0)');
      writeFileSync(join(chunks, 'patchstack-probes.json'), JSON.stringify({ version: 2, modules: { aaaaaaaaaa: record('a'), bbbbbbbbbb: record('b') } }));
      // One of the modules was built by Turbopack before, which left its record.
      writeFileSync(join(records, 'aaaaaaaaaa.json'), JSON.stringify(record('a')));
      expect(gatherProbeMap(join(dir, '.next', 'server'), records)).toEqual({ modules: 2, missing: [] });
      expect(Object.keys(JSON.parse(readFileSync(join(chunks, 'patchstack-probes.json'), 'utf8')).modules)).toEqual(['aaaaaaaaaa', 'bbbbbbbbbb']);
    } finally {
      remove();
    }
  });

  it('find the registrations the transform actually writes, whatever their flags', () => {
    const { dir, remove } = scratchDir('turbopack-real');
    try {
      const server = join(dir, '.next', 'server');
      const records = join(dir, 'records');
      mkdirSync(join(server, 'chunks'), { recursive: true });
      mkdirSync(records);
      const keys: string[] = [];
      let code = '';
      for (const returnProbes of [false, true]) {
        const out = transformProbes(`exports.f${returnProbes ? 1 : 0} = function f(s) { return s; };`, {
          file: `/app/node_modules/p/${returnProbes ? 'b' : 'a'}.js`,
          package: { name: 'p', version: '1.0.0', dir: '/app/node_modules/p' },
          prelude: 'inline',
          returnProbes,
          trivialFunctions: true,
        })!;
        keys.push(out.plan.key);
        code += out.code;
        writeFileSync(join(records, `${out.plan.key}.json`), JSON.stringify({ prefix: out.plan.prefix, returnProbes, names: ['f'], fingerprints: '00000000', skipped: [] }));
      }
      writeFileSync(join(server, 'chunks', 'a.js'), code);
      expect(gatherProbeMap(server, records)).toEqual({ modules: 2, missing: [] });
      expect(Object.keys(JSON.parse(readFileSync(join(server, 'chunks', 'patchstack-probes.json'), 'utf8')).modules).sort()).toEqual([...keys].sort());
    } finally {
      remove();
    }
  });

  it('point the runtime at the probe map from where the stub module runs', () => {
    const { dir, remove } = scratchDir('turbopack-stub');
    try {
      // The cache folder sits under the working directory, as by default: both as the process sees them.
      const cache = join(realpathSync(dir), 'node_modules', '.cache', 'patchstack-probes');
      const cwd = process.cwd();
      mkdirSync(join(dir, '.next', 'server', 'chunks'), { recursive: true });
      writeFileSync(join(dir, '.next', 'server', 'chunks', 'patchstack-probes.json'), '{}');
      process.chdir(dir);
      let alias;
      try {
        alias = turbopackShared('.next', cache).alias;
      } finally {
        process.chdir(cwd);
      }
      const located = runNode(['--input-type=module', '-e', `await import(${JSON.stringify(join(realpathSync(dir), alias))}.replace(/^/, 'file://')); console.log(globalThis.__patchstack_probes.l[0])`]);
      // The runtime reads it as a path and normalises it.
      expect(realpathSync(resolve(fileURLToPath(located.trim())))).toBe(realpathSync(join(dir)) + '/.next/server/chunks/patchstack-probes.json'.replace(/\//g, sep));
    } finally {
      remove();
    }
  });
});

describe('TypeScript and JSX dependencies', () => {
  it('instrument .ts, .tsx and .jsx sources with the parser their extension needs, and skip declarations', async () => {
    const session = new ProbeBuildSession();
    const { dir, remove } = scratchDir('ts-deps');
    try {
      const pkg = join(dir, 'node_modules', 'tsdep');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'tsdep', version: '1.0.0' }));
      const ts = 'export function cast(this: Window, x: unknown): number { return Number(<number>x) + Number(String(x)); }\nexport const id = <T,>(v: T): T => v ?? (null as T);\n';
      const tsx = 'export function View(props: { name: string }) { return <b>{props.name.trim()}</b>; }\n';
      expect(session.wants(join(pkg, 'index.d.ts'))).toBeNull();
      const out = session.transform(ts, join(pkg, 'index.ts'))!;
      // The `this` parameter only types `this`; the probe passes the real parameters. A package outside the
      // patch set gets a block-only site, which calls the hook itself.
      expect(out.code).toMatch(/\$ps[0-9a-z]{11}\(this,x\)/);
      expect(session.transform(tsx, join(pkg, 'view.tsx'))).not.toBeNull();
      // Instrumented TypeScript still compiles, and behaves the same.
      const esbuild = await import('esbuild');
      const compiled = esbuild.transformSync(out.code, { loader: 'ts', format: 'cjs' }).code;
      const module = { exports: {} as any };
      new Function('module', 'exports', compiled)(module, module.exports);
      expect(module.exports.cast.call({}, '2')).toBe(4);
      writeFileSync(join(pkg, 'index.ts'), ts);
      writeFileSync(join(dir, 'entry.ts'), "import { cast } from 'tsdep'; console.log(cast.call({} as never, '2'));");
      await esbuild.build({ entryPoints: [join(dir, 'entry.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: join(dir, 'out.cjs'), absWorkingDir: dir, logLevel: 'silent', plugins: [patchstackProbesEsbuild()] });
      const bundled = readFileSync(join(dir, 'out.cjs'), 'utf8');
      expect(bundled).toMatch(/\$ps_?[0-9a-z]{11}/);
      expect(runNode([join(dir, 'out.cjs')], { cwd: dir }).trim()).toBe('4');
    } finally {
      remove();
    }
  });
});

describe('Nitro and Nuxt modules', () => {
  const fakeNitro = (options: Record<string, unknown>) => {
    const hooks: Record<string, (...args: any[]) => unknown> = {};
    return { nitro: { options, hooks: { hook: (name: string, fn: (...args: any[]) => unknown) => (hooks[name] = fn) } }, hooks };
  };

  it("add the plugin to Nitro's Rollup build, and bundle dependencies on Node presets only when asked", () => {
    const { nitro, hooks } = fakeNitro({ node: true });
    patchstackProbesNitro().setup(nitro);
    expect(nitro.options.noExternals).toBeUndefined();
    const asked = fakeNitro({ node: true });
    patchstackProbesNitro({ bundleDependencies: true }).setup(asked.nitro);
    expect(asked.nitro.options.noExternals).toBe(true);
    expect(asked.hooks.compiled).toBeUndefined();
    const config = { plugins: [{ name: 'other' }] as any[] };
    hooks['rollup:before']!(nitro, config);
    expect(config.plugins.map((p) => p.name)).toEqual(['other', 'patchstack:probes']);
  });

  it('leave an edge preset, which inlines everything, and an opt-out, as they are', () => {
    const edge = fakeNitro({ node: false });
    patchstackProbesNitro().setup(edge.nitro);
    expect(edge.nitro.options.noExternals).toBeUndefined();
    const config: { plugins?: unknown } = {};
    edge.hooks['rollup:before']!(edge.nitro, config);
    expect(config.plugins).toHaveLength(1);
    const kept = fakeNitro({ node: true });
    patchstackProbesNitro({ bundleDependencies: false }).setup(kept.nitro);
    expect(kept.nitro.options.noExternals).toBeUndefined();
  });

  it("leave Nitro's externals to a config that says something about them", () => {
    const off = fakeNitro({ node: true, noExternals: false });
    patchstackProbesNitro({ bundleDependencies: true }).setup(off.nitro);
    expect(off.nitro.options.noExternals).toBe(false);
    const listed = fakeNitro({ node: true, externals: { external: ['sharp'] } });
    patchstackProbesNitro({ bundleDependencies: true }).setup(listed.nitro);
    expect(listed.nitro.options.noExternals).toBeUndefined();
  });

  it("instrument the traced dependencies Nitro copies beside the output, once the build is written", async () => {
    const { dir, remove } = scratchDir('nitro-output');
    try {
      const pkg = join(dir, 'server', 'node_modules', 'qs');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'qs', version: '6.10.2', main: 'index.js' }));
      writeFileSync(join(pkg, 'index.js'), 'exports.parse = function parse(s) { return String(s).split("&"); };\n');
      const { nitro, hooks } = fakeNitro({ node: true, output: { serverDir: join(dir, 'server') } });
      patchstackProbesNitro().setup(nitro);
      const log = console.log;
      console.log = () => {};
      try {
        await hooks.compiled!(nitro);
      } finally {
        console.log = log;
      }
      expect(readFileSync(join(pkg, 'index.js'), 'utf8')).toMatch(/\$ps_?[0-9a-z]{11}/);
    } finally {
      remove();
    }
  });

  it('add the runtime plugin that runs each request as a probe request, once, unless told not to', () => {
    const { nitro } = fakeNitro({ node: false, plugins: ['./plugins/app.ts'] });
    patchstackProbesNitro().setup(nitro);
    patchstackProbesNitro().setup(nitro);
    expect(nitro.options.plugins).toEqual(['./plugins/app.ts', '@patchstack/connect/probes/nitro-runtime']);
    const off = fakeNitro({ node: true });
    patchstackProbesNitro({ requestSeam: false }).setup(off.nitro);
    expect(off.nitro.options.plugins).toBeUndefined();
  });

  it('set Nitro up from Nuxt once Nitro starts', () => {
    const nuxtHooks: Record<string, (...args: any[]) => unknown> = {};
    const module = patchstackProbesNuxt();
    module({}, { hook: (name, fn) => (nuxtHooks[name] = fn) });
    const { nitro, hooks } = fakeNitro({ node: true });
    nuxtHooks['nitro:init']!(nitro);
    expect(hooks['rollup:before']).toBeTypeOf('function');
  });
});

describe("Deno's npm cache", () => {
  it('name packages by their folder in the cache, and instrument them when a build bundles them', async () => {
    const session = new ProbeBuildSession();
    expect(session.wants('/home/u/.cache/deno/npm/registry.npmjs.org/@scope/lib/2.1.0/dist/index.js')).not.toBeNull();
    expect(session.wants('/app/src/npm/vendor/lib.js')).toBeNull();
    const { dir, remove } = scratchDir('deno-cache');
    try {
      const pkg = join(dir, 'deno', 'npm', 'registry.npmjs.org', 'lib', '1.0.0');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
      writeFileSync(join(pkg, 'index.js'), 'export function parse(s) { return String(s).split("&"); }\n');
      writeFileSync(join(dir, 'entry.mjs'), `import { parse } from ${JSON.stringify(join(pkg, 'index.js'))}; console.log(parse('a&b').length);`);
      const esbuild = await import('esbuild');
      await esbuild.build({ entryPoints: [join(dir, 'entry.mjs')], bundle: true, platform: 'node', format: 'esm', outfile: join(dir, 'out.mjs'), logLevel: 'silent', plugins: [patchstackProbesEsbuild({ include: ['lib'] })] });
      expect(readFileSync(join(dir, 'out.mjs'), 'utf8')).toMatch(/\$ps_?[0-9a-z]{11}/);
      expect(runNode([join(dir, 'out.mjs')], { cwd: dir }).trim()).toBe('2');
    } finally {
      remove();
    }
  });
});

describe('Deno and Supabase Edge Functions', () => {
  const deno = (() => {
    const binary = process.env.PS_TEST_DENO || 'deno';
    try {
      execFileSync(binary, ['--version'], { encoding: 'utf8' });
      return binary;
    } catch {
      return null;
    }
  })();
  // An Edge Function is a module that hands `Deno.serve` its handler. Bundled with the esbuild plugin for
  // the edge, the guard's fetch wrapper runs each request as a probe request, and a block answers 403.
  it.skipIf(deno === null)('bundles a function with the esbuild plugin, and a block under Deno.serve answers 403', async () => {
    const { dir, remove } = scratchDir('deno-function');
    try {
      const pkg = join(dir, 'node_modules', 'lib');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
      writeFileSync(join(pkg, 'index.js'), 'exports.parse = function parse(s) { return String(s).split("&"); };\n');
      writeFileSync(join(dir, 'index.ts'), [
        `import { createProtection } from ${JSON.stringify(join(repoRoot, 'dist', 'protect.edge.js'))};`,
        "import lib from 'lib';",
        "const rule = { id: 'r', kind: 'probe', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block' };",
        "const protection = await createProtection({ rules: { firewall: [], probes: [rule] }, mode: 'block', probes: true, cache: false, reportDetections: false });",
        "const handler = (req: Request) => new Response(JSON.stringify(lib.parse(new URL(req.url).searchParams.get('q') ?? '')));",
        'const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, protection.fetch(handler));',
        'const base = `http://127.0.0.1:${server.addr.port}`;',
        'const short = await fetch(`${base}/?q=a%26b`);',
        'const long = await fetch(`${base}/?q=toolongvalue`);',
        'console.log(JSON.stringify({ short: [short.status, await short.json()], long: long.status, blocked: protection.probeStatus()?.stats?.blocked }));',
        'await long.body?.cancel();',
        'await server.shutdown();',
        'await protection.stop();',
      ].join('\n'));
      const esbuild = await import('esbuild');
      await esbuild.build({
        entryPoints: [join(dir, 'index.ts')], bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'],
        conditions: ['deno', 'import'], outfile: join(dir, 'out', 'index.js'), logLevel: 'silent',
        plugins: [patchstackProbesEsbuild({ target: 'edge', include: ['lib'] })],
      });
      const out = execFileSync(deno!, ['run', '-A', '--no-config', join(dir, 'out', 'index.js')], { cwd: dir, encoding: 'utf8' });
      expect(JSON.parse(out.trim().split('\n').pop()!)).toEqual({ short: [200, ['a', 'b']], long: 403, blocked: 1 });
    } finally {
      remove();
    }
  }, 120_000);
});

describe('Bun.build', () => {
  const bun = (() => {
    try {
      return execFileSync('bun', ['--version'], { encoding: 'utf8' }).trim();
    } catch {
      return null;
    }
  })();
  it.skipIf(bun === null)('builds with the esbuild plugin, and the bundle blocks under Bun and Node', async () => {
    const { dir, remove } = scratchDir('bun-build');
    try {
      const pkg = join(dir, 'node_modules', 'lib');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
      writeFileSync(join(pkg, 'index.js'), 'exports.parse = function parse(s) { return String(s).split("&"); };\n');
      // The output is an ES module in a .js file: say so, for Node versions that do not detect module syntax.
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
      const runtime = join(repoRoot, 'src', 'protect', 'probes', 'runtime.js');
      writeFileSync(join(dir, 'entry.js'), [
        `import { activateProbeRules, configureProbes, runInProbeRequest } from ${JSON.stringify(runtime)};`,
        "import lib from 'lib';",
        'configureProbes({ report: () => {} });',
        "activateProbeRules([{ id: 'r', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block' }]);",
        "let outcome = 'passed';",
        "try { runInProbeRequest({}, () => lib.parse('too long')); } catch (e) { outcome = e.code; }",
        "console.log(JSON.stringify({ ok: lib.parse('a&b'), outcome }));",
      ].join('\n'));
      const plugin = await bundleForNode(join(repoRoot, 'src', 'probes', 'esbuild.ts'), 'esbuild-plugin-for-bun');
      writeFileSync(join(dir, 'build.ts'), [
        `import { patchstackProbesEsbuild } from ${JSON.stringify(plugin)};`,
        "const r = await Bun.build({ entrypoints: ['./entry.js'], outdir: './out', target: 'node', plugins: [patchstackProbesEsbuild()] });",
        'if (!r.success) throw new Error(String(r.logs));',
      ].join('\n'));
      execFileSync('bun', ['build.ts'], { cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_PATH: join(repoRoot, 'node_modules') } });
      expect(readdirSync(join(dir, 'out'))).toContain('patchstack-probes.json');
      const expected = { ok: ['a', 'b'], outcome: 'PATCHSTACK_PROBE_BLOCKED' };
      expect(JSON.parse(execFileSync('bun', [join(dir, 'out', 'entry.js')], { cwd: dir, encoding: 'utf8' }).trim())).toEqual(expected);
      expect(JSON.parse(runNode([join(dir, 'out', 'entry.js')], { cwd: dir }).trim())).toEqual(expected);
    } finally {
      remove();
    }
  }, 60_000);
});
