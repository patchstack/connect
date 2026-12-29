import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { classifyArchitecture } from '../src/architecture.js';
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
