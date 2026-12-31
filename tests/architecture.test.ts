import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { classifyArchitecture, clientBundlerBuild, scriptChain, scriptCommand, scriptsOnlyBuildClient, sequentialSteps } from '../src/architecture.js';
import { createSiteProject, SITE_BUILD_SCRIPT } from '../src/bootstrap.js';
import { wireBuildScripts } from '../src/setup.js';

describe('classifyArchitecture', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), 'patchstack-architecture-'));
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  const manifest = (deps: Record<string, string>, devDeps: Record<string, string> = {}): void => {
    writeFileSync(
      path.join(cwd, 'package.json'),
      JSON.stringify({ name: 'app', dependencies: deps, devDependencies: devDeps }, null, 2),
    );
  };

  it('finds no request path in a static Eleventy site, even one that deploys to Netlify', () => {
    manifest({}, { '@11ty/eleventy': '^3.0.0' });
    // A platform config is where the app deploys, not something that serves a request.
    writeFileSync(path.join(cwd, 'netlify.toml'), '[build]\n  publish = "_site"\n');

    const verdict = classifyArchitecture(cwd);

    expect(verdict.requestPath).toBe('none');
    expect(verdict.evidence).toEqual(['static build: eleventy']);
    expect(verdict.note).toContain('no request path');
  });

  it.each([
    [{ next: '^16.0.0' }, 'next.config.ts', "const nextConfig: NextConfig = { output: 'export' };\nexport default nextConfig;", "Next.js with output: 'export' (next.config.ts)"],
    [{ next: '^16.0.0' }, 'next.config.js', "const base = { trailingSlash: true };\nmodule.exports = { ...base, output: 'export', webpack: (config) => { config.output.hashFunction = 'sha256'; return config; } };", "Next.js with output: 'export' (next.config.js)"],
    [{ next: '^15.0.0' }, 'next.config.mjs', "import { withPatchstackProbes } from '@patchstack/connect/probes';\nexport default withPatchstackProbes({ output: 'export' });", "Next.js with output: 'export' (next.config.mjs)"],
    [{ '@react-router/node': '^7.0.0', '@react-router/serve': '^7.0.0' }, 'react-router.config.ts', 'export default { ssr: false } satisfies Config;', 'React Router with ssr: false (react-router.config.ts)'],
  ])('finds no request path in %o built without a server', (deps, file, config, label) => {
    manifest(deps);
    expect(classifyArchitecture(cwd).requestPath).toBe('server');
    writeFileSync(path.join(cwd, file), config);
    expect(classifyArchitecture(cwd)).toMatchObject({ requestPath: 'none', evidence: [`static build: ${label}`] });
    // A server beside the build still is one.
    manifest({ ...deps, express: '^5.0.0' });
    expect(classifyArchitecture(cwd).requestPath).toBe('server');
  });

  it.each([
    ['next', 'next.config.mjs', "export default { output: process.env.STATIC ? 'export' : undefined };"],
    ['next', 'next.config.mjs', "export default { output: 'standalone' };"],
    ['next', 'next.config.mjs', "const c = { output: 'export' };\nif (process.env.SERVER) delete c.output;\nexport default c;"],
    ['next', 'next.config.mjs', "const c = { output: 'export' };\nif (process.env.SERVER) c.output = 'standalone';\nexport default c;"],
    ['next', 'next.config.mjs', "const c = { output: 'export' };\nif (process.env.SERVER) c['output'] = undefined;\nexport default c;"],
    ['next', 'next.config.mjs', "let c = { output: 'export' };\nif (process.env.SERVER) c = {};\nexport default c;"],
    ['next', 'next.config.mjs', "export default { output: 'export', ...(process.env.SERVER ? { output: 'standalone' } : {}) };"],
    ['next', 'next.config.mjs', "export default { output: 'export', output: process.env.OUTPUT };"],
    ['next', 'next.config.mjs', "function st() { const c = { output: 'export' }; return c; }\nconst c = process.env.S ? st() : {};\nexport default c;"],
    ['next', 'next.config.js', "module.exports = Object.assign({ output: 'export' }, { output: 'standalone' });"],
    ['@react-router/node', 'react-router.config.ts', 'const c = { ssr: false };\nif (process.env.SERVER) c.ssr = true;\nexport default c;'],
    ['@react-router/node', 'react-router.config.ts', 'export default { ssr: true };'],
    ['@react-router/node', 'react-router.config.ts', "export default { ssr: process.env.SPA !== '1' }; // ssr: false"],
  ])('keeps a request path for %s where %s does not say there is no server: %s', (dep, file, config) => {
    manifest({ [dep]: '^16.0.0' });
    writeFileSync(path.join(cwd, file), config);
    expect(classifyArchitecture(cwd).requestPath).toBe('server');
  });

  describe('SvelteKit with the static adapter installed', () => {
    const kit = (deps: Record<string, string> = {}) => manifest({}, { '@sveltejs/kit': '^2.0.0', '@sveltejs/adapter-static': '^3.0.0', ...deps });

    it.each([
      ['the config chooses between it and a server adapter', 'svelte.config.js', "import node from '@sveltejs/adapter-node';\nimport fixed from '@sveltejs/adapter-static';\nexport default { kit: { adapter: process.env.STATIC ? fixed() : node() } };"],
      ['the config uses another adapter', 'svelte.config.js', "import adapter from 'svelte-adapter-bun'; // not '@sveltejs/adapter-static'\nexport default { kit: { adapter: adapter() } };"],
      ['the config names none', 'svelte.config.js', "export { default } from './shared.js';"],
      ['the Vite config names a server adapter', 'vite.config.ts', "import node from '@sveltejs/adapter-node';\nexport default { plugins: [sveltekit({ adapter: node() })] };"],
    ])('has a request path where %s', (_name, file, config) => {
      kit({ '@sveltejs/adapter-node': '^5.0.0' });
      writeFileSync(path.join(cwd, file), config);
      expect(classifyArchitecture(cwd).requestPath).toBe('server');
    });

    it('has none where the config uses it alone, whatever else is installed', () => {
      kit({ '@sveltejs/adapter-auto': '^6.0.0' });
      writeFileSync(path.join(cwd, 'svelte.config.js'), "// import adapter from '@sveltejs/adapter-auto';\nimport adapter from '@sveltejs/adapter-static';\nexport default { kit: { adapter: adapter() } };");
      expect(classifyArchitecture(cwd).requestPath).toBe('none');
    });
  });

  it('finds a request path from a server framework', () => {
    manifest({ express: '^4.19.0' });

    const verdict = classifyArchitecture(cwd);

    expect(verdict.requestPath).toBe('server');
    expect(verdict.evidence).toContain('server dependency: express');
  });

  it('finds a request path from provider functions with source in them', () => {
    manifest({}, { vite: '^5.0.0' });
    mkdirSync(path.join(cwd, 'netlify', 'functions'), { recursive: true });
    writeFileSync(path.join(cwd, 'netlify', 'functions', 'hello.ts'), 'export default () => new Response("hi");');

    const verdict = classifyArchitecture(cwd);

    expect(verdict.requestPath).toBe('server');
    expect(verdict.evidence.join(' ')).toContain('netlify-functions');
  });

  it('will not call a project static when a root api/ folder holds source', () => {
    manifest({}, { vite: '^5.0.0' });
    mkdirSync(path.join(cwd, 'api'));
    writeFileSync(path.join(cwd, 'api', 'handler.ts'), 'export default (req: Request) => new Response("ok");');

    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });

  it('will not call a project static when edge-runtime tooling is installed', () => {
    manifest({}, { vite: '^5.0.0', wrangler: '^3.0.0' });

    const verdict = classifyArchitecture(cwd);

    expect(verdict.requestPath).toBe('unknown');
    expect(verdict.evidence.join(' ')).toContain('wrangler');
  });

  it('will not call a project static when a wrangler config names a deployment', () => {
    manifest({}, { vite: '^5.0.0' });
    writeFileSync(path.join(cwd, 'wrangler.toml'), 'name = "app"\n');

    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });

  it('treats a SvelteKit site with the static adapter as static, and without it as a server', () => {
    manifest({}, { '@sveltejs/kit': '^2.0.0', '@sveltejs/adapter-static': '^3.0.0' });
    expect(classifyArchitecture(cwd).requestPath).toBe('none');

    manifest({}, { '@sveltejs/kit': '^2.0.0' });
    expect(classifyArchitecture(cwd).requestPath).toBe('server');
  });

  it('is unknown for a project it cannot read, never static', () => {
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });
});

describe('classifyArchitecture: none needs positive static-only evidence', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), 'patchstack-architecture-static-'));
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  const manifest = (deps: Record<string, string>, extra: Record<string, unknown> = {}): void => {
    writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'app', devDependencies: deps, ...extra }));
  };

  it('does not call a project static on a bundler alone — vite builds servers too', () => {
    manifest({ vite: '^5.0.0' });
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });

  it('does not call a project static when a hand-written server sits beside the bundler', () => {
    manifest({ vite: '^5.0.0' });
    writeFileSync(
      path.join(cwd, 'server.mjs'),
      "import { createServer } from 'node:http';\ncreateServer((req, res) => res.end('ok')).listen(3000);\n",
    );

    const verdict = classifyArchitecture(cwd);

    expect(verdict.requestPath).toBe('unknown');
    expect(verdict.evidence).toContain('ambiguous: server entry: server.mjs');
  });

  it('does not call a project static when a generator sits beside a server entry', () => {
    manifest({ '@11ty/eleventy': '^3.0.0' });
    writeFileSync(path.join(cwd, 'src'), '', { flag: 'wx' }); // a file, so src/* candidates are simply absent
    writeFileSync(path.join(cwd, 'index.js'), "const app = require('express')();\napp.listen(8080);\n");

    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });

  it("reads the file package.json#main points at, inside the project only", () => {
    manifest({ '@11ty/eleventy': '^3.0.0' }, { main: 'lib/serve.js' });
    mkdirSync(path.join(cwd, 'lib'));
    writeFileSync(path.join(cwd, 'lib', 'serve.js'), "Bun.serve({ fetch: () => new Response('hi') });\n");
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');

    // A main outside the project is not followed.
    manifest({ '@11ty/eleventy': '^3.0.0' }, { main: '../elsewhere/serve.js' });
    expect(classifyArchitecture(cwd).requestPath).toBe('none');
  });

  it('still calls a generator with no server anywhere static', () => {
    manifest({ '@11ty/eleventy': '^3.0.0' });
    writeFileSync(path.join(cwd, 'index.js'), "console.log('build helper, serves nothing');\n");
    expect(classifyArchitecture(cwd).requestPath).toBe('none');
  });
});

describe('classifyArchitecture: a hand-written HTML site', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), 'patchstack-architecture-plain-'));
    // What `setup` leaves in a project with no build step: its own package, a dependency scan on install,
    // and the generic guard module, which nothing in such a project imports.
    writeFileSync(path.join(cwd, 'index.html'), '<!doctype html><script src="game/engine.js"></script>');
    writeFileSync(
      path.join(cwd, 'package.json'),
      JSON.stringify({
        name: 'site',
        scripts: { postinstall: 'patchstack-connect scan' },
        dependencies: { '@patchstack/connect': '^0.5.0' },
        devDependencies: { typescript: '^5.0.0' },
      }),
    );
    mkdirSync(path.join(cwd, 'game'));
    writeFileSync(path.join(cwd, 'game', 'engine.js'), 'window.addEventListener("keydown", () => {});\n');
    mkdirSync(path.join(cwd, 'patchstack'));
    writeFileSync(
      path.join(cwd, 'patchstack', 'guard.cjs'),
      readFileSync(new URL('../src/protect/templates/generic-guard.cjs', import.meta.url), 'utf8'),
    );
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it('has no request path', () => {
    const verdict = classifyArchitecture(cwd);

    expect(verdict.requestPath).toBe('none');
    expect(verdict.evidence).toEqual(['static build: plain HTML (index.html, no build step)']);
  });

  // `setup` runs again on a site it has already wired, so every script it writes has to read as its own.
  it.each(['npm', 'pnpm', 'yarn', 'bun'] as const)('still has no request path once setup wired its scripts for %s', (manager) => {
    wireBuildScripts(cwd, manager);
    expect(classifyArchitecture(cwd).requestPath).toBe('none');

    rmSync(path.join(cwd, 'package.json'));
    createSiteProject(cwd);
    wireBuildScripts(cwd, manager);
    expect(classifyArchitecture(cwd).requestPath).toBe('none');
  });

  // Each of these serves without an import or a file name the entry-point lists would catch, so only the
  // read of every script file stands between it and a verdict that withholds protection.
  it.each([
    ['a node:http server under any file name', 'tools/main.js', "require('http').createServer(() => {}).listen(3000);"],
    ['a Bun server', 'run.ts', "Bun.serve({ fetch: () => new Response('hi') });"],
    ['a worker handler', 'handler.ts', 'export default {\n  async fetch(request) { return new Response("hi"); },\n};'],
    ['a Pages-style function', 'deep/route.js', 'export const onRequest = () => new Response("hi");'],
  ])('is unknown beside %s', (_label, file, source) => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), source);

    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });

  it('is unknown when a platform config can declare a runtime', () => {
    writeFileSync(path.join(cwd, 'sf.jsonc'), '{ "runtime": { "kind": "functions", "entry": "handler.ts" } }');
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });

  it('is unknown with any other package, or any script that is not one setup wires', () => {
    const base = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8'));

    writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ ...base, dependencies: { ...base.dependencies, esbuild: '^0.20.0' } }));
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');

    writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ ...base, scripts: { ...base.scripts, start: 'node app.js' } }));
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });

  it('is unknown when a file could not be read in full', () => {
    // A link may point at a server outside the project, and a file past the size cap is not read.
    symlinkSync(path.join(cwd, 'game'), path.join(cwd, 'linked'));
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');

    rmSync(path.join(cwd, 'linked'));
    writeFileSync(path.join(cwd, 'game', 'bundle.js'), `// ${'x'.repeat(2 * 1024 * 1024)}\n`);
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });

  it('stays one with the build step setup writes for a folder of pages', () => {
    const base = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    const scripts = {
      build: SITE_BUILD_SCRIPT,
      postinstall: 'patchstack-connect scan',
      prebuild: 'patchstack-connect scan && patchstack-connect map --upload',
      postbuild: 'patchstack-connect mark-build',
    };
    writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ ...base, scripts }));

    expect(classifyArchitecture(cwd).requestPath).toBe('none');
  });

  it('needs the index.html', () => {
    rmSync(path.join(cwd, 'index.html'));
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });
});

describe('classifyArchitecture: a single-page app a bundler builds', () => {
  let cwd: string;

  const write = (file: string, text: string): void => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), text);
  };

  const manifest = (overrides: Record<string, unknown> = {}): void => {
    write('package.json', JSON.stringify({
      name: 'app',
      type: 'module',
      scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' },
      dependencies: { react: '^18.3.1', 'react-dom': '^18.3.1' },
      devDependencies: { vite: '^5.4.1', typescript: '^5.5.3' },
      ...overrides,
    }));
  };

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), 'patchstack-architecture-spa-'));
    manifest();
    write('index.html', '<!doctype html><div id="root"></div><script type="module" src="/src/main.tsx"></script>');
    write('vite.config.ts', 'import { defineConfig } from "vite";\nexport default defineConfig({ plugins: [] });\n');
    write('src/main.tsx', 'import { createRoot } from "react-dom/client";\ncreateRoot(document.getElementById("root")!).render(null);\n');
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it('has no request path', () => {
    const verdict = classifyArchitecture(cwd);

    expect(verdict.requestPath).toBe('none');
    expect(verdict.evidence).toEqual(['static build: vite single-page app (index.html entry, no server code)']);
  });

  it('has none when the bundler is parcel', () => {
    manifest({ devDependencies: { parcel: '^2.12.0' } });
    expect(classifyArchitecture(cwd).requestPath).toBe('none');
  });

  it('has its request path elsewhere when only Supabase edge functions serve, and scripts run only the bundler', () => {
    write('supabase/functions/parse/index.ts', 'Deno.serve(async (req) => new Response(await req.text()));\n');
    const verdict = classifyArchitecture(cwd);
    expect(verdict.requestPath).toBe('elsewhere');
    expect(verdict.separate).toEqual(['supabase/functions']);
    expect(verdict.note).toContain('No server code was found');
    // Anything that may serve from this build makes it a server, or leaves it unknown.
    manifest({ scripts: { build: 'vite build', start: 'node server.js' } });
    expect(classifyArchitecture(cwd).requestPath).toBe('server');
    manifest({ scripts: { build: 'vite build && node prerender.js' } });
    expect(classifyArchitecture(cwd).requestPath).toBe('server');
    manifest({ dependencies: { express: '^5.0.0' } });
    expect(classifyArchitecture(cwd).requestPath).toBe('server');
    manifest();
    write('api/hello.ts', 'export default function handler() {}\n');
    expect(classifyArchitecture(cwd).requestPath).toBe('server');
  });

  it('has its request path elsewhere when only a builder platform\'s Deno functions folder serves', () => {
    write('base44/functions/greet/entry.ts', 'Deno.serve(async (req) => new Response(await req.text()));\n');
    const verdict = classifyArchitecture(cwd);
    expect(verdict.requestPath).toBe('elsewhere');
    expect(verdict.separate).toEqual(['base44/functions']);
  });

  it('runs only a client bundler: the build steps and the deployment scripts', () => {
    expect(scriptsOnlyBuildClient({ build: 'vite build', dev: 'vite', lint: 'eslint .' })).toBe(true);
    // A client bundler whose root or config the shell expands is still that bundler's build or preview;
    // a command substitution, a chain or an expanded command is not.
    expect(scriptsOnlyBuildClient({ build: 'vite build $APP_DIR', start: 'vite preview ${APP_DIR}' })).toBe(true);
    expect(scriptsOnlyBuildClient({ build: 'pnpm exec vite build --config "configs/*.ts"' })).toBe(true);
    expect(scriptsOnlyBuildClient({ build: 'vite build $(pick-root)' })).toBe(false);
    expect(scriptsOnlyBuildClient({ build: 'vite build `pick-root`' })).toBe(false);
    expect(scriptsOnlyBuildClient({ build: 'vite build $APP_DIR; node server.js' })).toBe(false);
    expect(scriptsOnlyBuildClient({ build: '$BUNDLER build web' })).toBe(false);
    expect(scriptsOnlyBuildClient({ build: 'vite build', start: 'node $ENTRY' })).toBe(false);
    expect(scriptsOnlyBuildClient({ build: 'tsc -b && vite build --mode production', start: 'vite preview' })).toBe(true);
    expect(scriptsOnlyBuildClient({ build: 'patchstack-connect probes restore && vite build && patchstack-connect probes instrument --best-effort' })).toBe(true);
    // This package's step after install, as its installer writes it: alone, with its fallback, or grouped.
    const missing = ' || echo "patchstack-connect not installed: dependencies not instrumented"';
    expect(scriptsOnlyBuildClient({ build: 'vite build', postinstall: `patchstack-connect probes instrument --best-effort${missing}` })).toBe(true);
    expect(scriptsOnlyBuildClient({ build: 'vite build', postinstall: `husky && (patchstack-connect probes instrument --best-effort${missing})` })).toBe(false);
    expect(scriptsOnlyBuildClient({ build: 'vite build', postinstall: `tsc && (patchstack-connect probes instrument --best-effort${missing})` })).toBe(true);
    // Only a quoted message after it: anything else is not this package's own step.
    expect(scriptsOnlyBuildClient({ build: 'vite build', postinstall: 'patchstack-connect probes instrument || node x.js' })).toBe(false);
    expect(scriptsOnlyBuildClient({ build: 'vite build', postinstall: '(patchstack-connect probes instrument || echo "x"' })).toBe(false);
    expect(scriptsOnlyBuildClient({ build: 'vite build', postinstall: 'patchstack-connect probes instrument || echo "$(id)"' })).toBe(false);
    expect(scriptsOnlyBuildClient({ build: 'tsc' })).toBe(false);
    expect(scriptsOnlyBuildClient({ build: 'vite build; node x.js' })).toBe(false);
    expect(scriptsOnlyBuildClient({ build: 'vite build', postinstall: 'node setup.js' })).toBe(false);
    expect(scriptsOnlyBuildClient({ build: 'vite build', start: 'node server.js' })).toBe(false);
    expect(scriptsOnlyBuildClient({ dev: 'vite' })).toBe(false);
    expect(scriptsOnlyBuildClient(undefined)).toBe(false);
  });

  it('still has none once it is built', () => {
    // A bundle carries its libraries, and a client router's `history.listen(` reads like a server's.
    write('dist/index.html', '<!doctype html><script type="module" src="/assets/index.js"></script>');
    write('dist/assets/index.js', 'history.listen(()=>{});');

    expect(classifyArchitecture(cwd).requestPath).toBe('none');
  });

  it('still has none beside the guard helper an earlier setup left, which nothing calls', () => {
    write('src/patchstack/guard.js', readFileSync(new URL('../src/protect/templates/generic-guard.js', import.meta.url), 'utf8'));
    expect(classifyArchitecture(cwd).requestPath).toBe('none');
  });

  it('is unknown when that helper file serves in its code', () => {
    write('src/patchstack/guard.js', 'export default { fetch: () => new Response("hi") };\n');
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });

  // Each is a way a bundler-built app gets a server side with no server framework in its manifest.
  it.each([
    ['a file that serves, under any name', 'tools/run.ts', "Bun.serve({ fetch: () => new Response('hi') });"],
    ['a worker handler', 'src/worker.ts', 'export default {\n  async fetch(request) { return new Response("hi"); },\n};'],
    ['a file that renders on a server', 'src/render.tsx', 'import { renderToString } from "react-dom/server";\nexport const html = () => renderToString(null);'],
    ['a server function', 'src/actions.ts', '"use server";\nexport async function save() {}'],
    ['a file named as server code', 'src/entry-server.tsx', 'export const render = () => "";'],
    ['a folder named as server code', 'server/routes.ts', 'export const routes = [];'],
    ['a bundler config that builds for a server', 'vite.config.ts', 'export default { ssr: { noExternal: true } };'],
    ['a build output with no built page in it', 'dist/main.js', "require('http').createServer(() => {}).listen(3000);"],
  ])('is unknown beside %s', (_label, file, source) => {
    write(file, source);
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });

  it('is unknown with a toolkit that serves the routes itself', () => {
    manifest({ devDependencies: { vite: '^5.4.1', vinxi: '^0.5.0' } });
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });

  it('is unknown when a script builds for a server', () => {
    manifest({ scripts: { build: 'vite build && vite build --ssr src/render.tsx' } });
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });

  it('is unknown when the page loads no module script from the project', () => {
    write('index.html', '<!doctype html><script type="module" src="https://cdn.example/app.js"></script>');
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');

    rmSync(path.join(cwd, 'index.html'));
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });

  it('is unknown when a file could not be read in full', () => {
    symlinkSync(path.join(cwd, 'src'), path.join(cwd, 'linked'));
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');
  });

  it('has a request path when a server framework is installed, whatever the source reads like', () => {
    manifest({ dependencies: { react: '^18.3.1', express: '^4.19.0' } });
    expect(classifyArchitecture(cwd).requestPath).toBe('server');
  });

  it('is unknown beside provider-shaped folders, and has a request path beside provider functions', () => {
    write('api/handler.ts', 'export default (req: Request) => new Response("ok");');
    expect(classifyArchitecture(cwd).requestPath).toBe('unknown');

    write('netlify/functions/hello.ts', 'export default () => new Response("hi");');
    expect(classifyArchitecture(cwd).requestPath).toBe('server');
  });
});

describe('a client bundler build in a script', () => {
  it('is found however the script runs it, and nothing else is one', () => {
    for (const step of ['vite build', 'npx vite build', 'pnpm exec vite build', 'yarn vite build', 'bunx vite build --mode prod', 'cross-env NODE_ENV=production vite build', 'node node_modules/.bin/vite build', 'npx --yes parcel build index.html']) {
      expect(clientBundlerBuild(step), step).toBe(true);
    }
    for (const step of ['vite', 'vite dev', 'vitest run', 'npm run build', 'node build.js', 'tsc', 'vite-node build']) {
      expect(clientBundlerBuild(step), step).toBe(false);
    }
    expect(scriptCommand('pnpm exec vite --config "tools/dev.mjs"')).toEqual({ tool: 'vite', args: ['--config', 'tools/dev.mjs'] });
    expect(scriptCommand('npx @patchstack/connect probes restore')?.tool).toBe('@patchstack/connect');
    // A client-only build run through a package runner is still one.
    expect(scriptsOnlyBuildClient({ build: 'tsc && pnpm exec vite build', dev: 'pnpm exec vite' })).toBe(true);
    expect(scriptsOnlyBuildClient({ build: 'pnpm exec vite build', start: 'node server.js' })).toBe(false);
  });

  it('read a build that changes folder first as the client build it runs', () => {
    expect(scriptsOnlyBuildClient({ build: 'cd web && vite build', dev: 'cd web; vite' })).toBe(true);
    expect(scriptsOnlyBuildClient({ build: 'cd ./a/b && npx vite build --config x', start: 'pushd web && vite preview && popd' })).toBe(true);
    // A cd the shell expands still runs the bundler: its config is left to the hand.
    expect(scriptsOnlyBuildClient({ build: 'cd $APP && vite build' })).toBe(true);
    // A cd before a server is still a server.
    expect(scriptsOnlyBuildClient({ build: 'cd web && vite build', start: 'cd api && node server.js' })).toBe(false);
  });

  it('follow the folder each command of a script runs in', () => {
    expect(sequentialSteps('cd web && vite build; echo "a && b"')).toEqual(['cd web', 'vite build', 'echo "a && b"']);
    expect(sequentialSteps('(cd web && vite build) && tsc')).toEqual(['(cd web && vite build)', 'tsc']);
    expect(sequentialSteps('cd web && vite build 2>&1 && tsc &> log')).toEqual(['cd web', 'vite build 2>&1', 'tsc &> log']);
    const dirs = (script: string) => scriptChain(script).steps.map((step) => [step.text, step.dir, step.why]);
    expect(dirs('cd web && vite build && cd .. && cd ./a/b && vite')).toEqual([['vite build', 'web', null], ['vite', 'a/b', null]]);
    expect(dirs('pushd web && vite && popd && vite')).toEqual([['vite', 'web', null], ['vite', '.', null]]);
    expect(dirs('(cd web && vite) && vite')).toEqual([['vite', 'web', null], ['vite', '.', null]]);
    expect(scriptChain('cd web && vite build').end).toBe('web');
    expect(scriptChain('cd .. && vite').end).toBe('..');
    for (const script of ['cd $APP && vite', 'cd - && vite', 'cd && vite', 'cd web || exit 1 && vite', 'cd web & vite', 'cd web | vite', 'cd ~/web && vite', 'cd "$(dirname x)" && vite']) {
      const [step] = scriptChain(script).steps.filter((s) => s.text === 'vite');
      expect({ script, dir: step?.dir, why: step?.why }).toEqual({ script, dir: null, why: expect.stringMatching(/^cd/) });
      expect(scriptChain(script).end).toBeNull();
    }
  });
});
