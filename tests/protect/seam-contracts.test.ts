import { describe, it, expect, afterEach, vi } from 'vitest';
import { existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { genericVerify, scaffoldGeneric, wiringPlan } from '../../src/protect/install/generic.js';
import { runProtect, runVerify } from '../../src/protect/install/index.js';
import { expressAdapter } from '../../src/protect/install/adapters/express.js';
import { createProtection } from '../../src/protect/runtime.js';

/**
 * What the scaffolded seams hand the engine, and what `--check` will call wired.
 *
 * Both were places where the structure was right and the runtime property was not: a response rule scoped
 * to a route cannot apply its scope unless the seam passes the request, and a verification that searched
 * source text for a path turned green on a comment.
 */
// The first check loads the TypeScript compiler: over 5 seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-seam-'));
  dirs.push(dir);
  for (const [rel, contents] of Object.entries(files)) {
    const target = join(dir, rel);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, contents);
  }

  return dir;
}

function template(name: string): string {
  return readFileSync(new URL(`../../src/protect/templates/${name}`, import.meta.url), 'utf8');
}

describe('executable scaffold verification', () => {
  it.each([
    ['@sveltejs/kit', 'src/hooks.server.ts', 'patchstack-sveltekit', 'export const handle = ({event, resolve}) => resolve(event);'],
    ['astro', 'src/middleware.ts', 'patchstack-astro', 'export const onRequest = (ctx, next) => next();'],
    ['nuxt', 'server/middleware/patchstack.ts', 'patchstack-nuxt', 'export default () => {};'],
  ])('does not treat a marker as %s wiring', (dependency, file, marker, source) => {
    const cwd = project({'package.json':JSON.stringify({dependencies:{[dependency]:'*'}})});
    runProtect(cwd);
    expect(runVerify(cwd).wired).toBe(true);
    writeFileSync(join(cwd, file), `// #region ${marker}\n${source}\n// #endregion ${marker}\n`);
    expect(runVerify(cwd).wired).toBe(false);
    const original = readFileSync(join(cwd,file),'utf8');
    expect(runProtect(cwd).status).toBe('scaffolded');
    expect(readFileSync(join(cwd,file),'utf8')).toBe(original);
  });

  it('preserves a Fetch handler receiver and host arguments, and propagates app errors once', async () => {
    const protection = await createProtection({rules:{firewall:[],whitelists:[]},mode:'block',reportDetections:false});
    const context = {label:'app'};
    const options = {context:{tenant:'synthetic'}};
    let calls = 0;
    const handler = protection.fetch(function(this: typeof context, request: Request, opts: typeof options) {
      calls++;
      expect(this).toBe(context);
      expect(opts).toBe(options);
      if (request.url.endsWith('/error')) throw new Error('application failure');
      return new Response('ok');
    });
    try {
      expect(await (await handler.call(context,new Request('https://app.example/'),options)).text()).toBe('ok');
      await expect(handler.call(context,new Request('https://app.example/error'),options)).rejects.toThrow('application failure');
      expect(calls).toBe(2);
    } finally { protection.stop(); }
  });
});

describe('the request a response seam passes on', () => {
  it.each(['ts', 'js', 'cjs'])('goes to the screen with the host arguments that carry waitUntil (generic-guard.%s)', (ext) => {
    expect(template(`generic-guard.${ext}`)).toContain('.fetchGuard()(request, ...rest)');
  });

  it('is threaded through every generated seam', () => {
    // Asserted per template because each is scaffolded independently: the one an app receives is the one
    // that has to carry it, and fixing three of four leaves a stack silently unscoped.
    const seams: Array<[string, RegExp]> = [
      ['astro-middleware.ts', /screenResponse\(await protection\.probeRequest\(context\.request, \(\) => next\(\)\), context\.request\)/],
      ['sveltekit-hooks.ts', /screenResponse\(await protection\.probeRequest\(event\.request, \(\) => resolve\(event\)\), event\.request\)/],
      ['react-router-guard.server.ts', /screenResponse\(await protection\.probeRequest\(request, next\), request\)/],
      ['generic-guard.ts', /screenResponse\(await protection\.probeRequest\(request, \(\) => handler\(request, \.\.\.rest\)\) as Response, request\)/],
      ['generic-guard.js', /screenResponse\(await active\.probeRequest\(request, \(\) => handler\(request, \.\.\.rest\)\), request\)/],
      ['generic-guard.cjs', /screenResponse\(await active\.probeRequest\(request, \(\) => handler\(request, \.\.\.rest\)\), request\)/],
    ];

    for (const [name, pattern] of seams) {
      expect(template(name), name).toMatch(pattern);
    }
  });

  it('is accepted by the guard the seams call', async () => {
    // The other half: a seam passing an argument the runtime ignores would look fixed and change nothing.
    // A response rule scoped to one route, and a response from another, is the observable difference.
    const protection = await createProtection({
      mode: 'block',
      rules: {
        firewall: [
          {
            id: 'rm-seam-scope',
            title: 'test rule',
            phase: 'response',
            action: 'block',
            when: { path: '/api/reports' },
            rule_v2: [{ parameter: 'response.body', match: { type: 'contains', value: 'SENTINEL' } }],
          },
        ],
        whitelists: [],
      } as never,
    });

    // A withheld response, not a 403: the request was fine and the response is what must not leave, so the
    // status describes a server-side refusal to serve it.
    const onScope = await protection.screenResponse(
      new Response('SENTINEL', { headers: { 'content-type': 'text/plain' } }),
      new Request('http://app.test/api/reports'),
    );
    expect(onScope.status).toBe(500);
    expect(await onScope.text()).not.toContain('SENTINEL');

    // Off-scope: the same body on a route the rule does not name, served untouched.
    const offScope = await protection.screenResponse(
      new Response('SENTINEL', { headers: { 'content-type': 'text/plain' } }),
      new Request('http://app.test/api/other'),
    );
    expect(offScope.status).toBe(200);
    expect(await offScope.text()).toContain('SENTINEL');

    protection.stop();
  });

  it('is what makes a scoped rule apply at all', async () => {
    // The control that names the defect: with no request, the scope cannot be evaluated, and this is what
    // every generated seam was doing.
    const protection = await createProtection({
      mode: 'block',
      rules: {
        firewall: [
          {
            id: 'rm-seam-scope',
            title: 'test rule',
            phase: 'response',
            action: 'block',
            when: { path: '/api/reports' },
            rule_v2: [{ parameter: 'response.body', match: { type: 'contains', value: 'SENTINEL' } }],
          },
        ],
        whitelists: [],
      } as never,
    });

    const unscoped = await protection.screenResponse(
      new Response('SENTINEL', { headers: { 'content-type': 'text/plain' } }),
    );

    expect(unscoped.status).toBe(200);
    expect(await unscoped.text()).toContain('SENTINEL');

    protection.stop();
  });
});

describe('what counts as the generic guard being wired', () => {
  /**
   * A project with the generic guard scaffolded the way `protect` would scaffold it.
   *
   * `tsconfig.json` by default, because most of these fixtures are `.ts` entries importing the guard with a
   * bare specifier — which is what a compiler resolves, and only a compiler. A fixture that needs a
   * different module format says so, and gets the guard file that format can load.
   */
  function scaffolded(files: Record<string, string> = {}, config: Record<string, string> = { 'tsconfig.json': '{}' }): string {
    const cwd = project({ 'package.json': JSON.stringify({ name: 'fixture' }), ...config, ...files });
    scaffoldGeneric(cwd, { cwd, force: false } as never);

    return cwd;
  }

  it('is not satisfied by a comment mentioning the path', () => {
    // Reported, and reproduced with one line: the check searched every source file for the guard's path,
    // and a note about it is not an import.
    const cwd = scaffolded({ 'src/server.ts': '// TODO import from src/patchstack/guard\nexport {};\n' });

    expect(genericVerify(cwd).wired).toBe(false);
  });

  it('is not satisfied by an import nothing calls', () => {
    // It type-checks, it ships, and it wraps no request. An import on its own is not a request path.
    const cwd = scaffolded({
      'src/server.ts': 'import { protectFetch } from "./patchstack/guard";\nexport default {};\n',
    });

    expect(genericVerify(cwd).wired).toBe(false);
  });

  it('is not satisfied by a file that is not the running app', () => {
    // A guard wired in a test protects the test. Build output is the same: it is regenerated, and what is
    // in it says nothing about the source the next build compiles.
    const cwd = scaffolded({
      'src/__tests__/server.test.ts': 'import { protectFetch } from "../patchstack/guard";\nprotectFetch(() => new Response("ok"));\n',
      'dist/server.js': 'const { protectFetch } = require("./patchstack/guard");\nprotectFetch(handler);\n',
    });

    expect(genericVerify(cwd).wired).toBe(false);
  });

  it('is satisfied by an import that is called', () => {
    // The control. Without it every refusal above would also be satisfied by a check that never passes,
    // which would make `--check` unusable rather than merely optimistic.
    const cwd = scaffolded({
      'src/server.ts': [
        'import { protectFetch } from "./patchstack/guard";',
        '',
        'export default { fetch: protectFetch(async () => new Response("ok")) };',
        '',
      ].join('\n'),
    });

    expect(genericVerify(cwd).wired).toBe(true);
  });

  it('is satisfied by the Node http snippet the wiring plan prints, which leaves the body to the app, and prints the Koa one', () => {
    const cwd = scaffolded({
      'src/server.ts': [
        'import http from "node:http";',
        'import { patchstackHeadersMiddleware } from "./patchstack/guard";',
        '',
        'const handler = (req: http.IncomingMessage, res: http.ServerResponse) => res.end("ok");',
        'http.createServer((req, res) => patchstackHeadersMiddleware(req, res, () => handler(req, res))).listen(3000);',
        '',
      ].join('\n'),
    });

    const plan = wiringPlan(cwd, 'src/patchstack');
    expect(plan).toContain('http.createServer((req, res) => patchstackHeadersMiddleware(req, res, () => handler(req, res)))');
    expect(plan).toContain('app.use(bodyParser()); app.use(patchstackKoa);');
    expect(plan).toContain('rule conditions on the request body do not apply there');
    expect(genericVerify(cwd).wired).toBe(true);
    // Building the policy alone screens nothing.
    const startupOnly = scaffolded({
      'src/server.ts': ['import http from "node:http";', 'import { getProtection } from "./patchstack/guard";', 'getProtection();', 'http.createServer((req, res) => res.end("ok")).listen(3000);', ''].join('\n'),
    });
    expect(genericVerify(startupOnly).wired).toBe(false);
    // The printed import paths are relative paths, which an import resolves; a bare one names a package.
    expect(plan).toMatch(/import from "\.\/src\/patchstack\/guard/);
    expect(genericVerify(startupOnly).checks.find((check) => check.label === 'guard imported and called in a server entry')?.hint).toContain('from "./src/patchstack/guard');
  });

  it('gives a Deno project the ES module guard, and is satisfied by the Deno.serve snippet the plan prints', () => {
    // Deno imports JSON only with an import attribute, which the TypeScript guard's rules import lacks.
    const cwd = scaffolded(
      {
        'main.ts': [
          'import { protectFetch } from "./patchstack/guard.js";',
          '',
          'Deno.serve(protectFetch((req: Request) => new Response("ok")));',
          '',
        ].join('\n'),
      },
      { 'deno.json': '{ "imports": { "@patchstack/connect": "npm:@patchstack/connect@^0.5.0" } }' },
    );

    expect(existsSync(join(cwd, 'patchstack', 'guard.js'))).toBe(true);
    expect(existsSync(join(cwd, 'patchstack', 'guard.ts'))).toBe(false);
    const plan = wiringPlan(cwd, 'patchstack');
    expect(plan).toContain('Deno.serve(protectFetch(yourHandler))');
    expect(plan).toContain('Likely server entry: main.ts');
    expect(genericVerify(cwd).wired).toBe(true);
  });

  it('warns where a Worker\'s process.env stays empty, as it does before the 2025-04-01 compatibility date', () => {
    const plan = (wrangler: string) => wiringPlan(project({ 'wrangler.toml': wrangler, 'src/index.js': '' }), 'src/patchstack');
    const empty = /process\.env stays empty under wrangler\.toml/;
    expect(plan('compatibility_date = "2024-11-01"\ncompatibility_flags = ["nodejs_compat"]\n')).toMatch(empty);
    expect(plan('compatibility_date = "2025-09-01"\n')).toMatch(empty);
    expect(plan('compatibility_date = "2025-09-01"\ncompatibility_flags = ["nodejs_compat", "nodejs_compat_do_not_populate_process_env"]\n')).toMatch(empty);
    expect(plan('compatibility_date = "2025-09-01"\ncompatibility_flags = ["nodejs_compat"]\n')).not.toMatch(empty);
    expect(plan('compatibility_date = "2024-11-01"\ncompatibility_flags = ["nodejs_compat", "nodejs_compat_populate_process_env"]\n')).not.toMatch(empty);
    expect(wiringPlan(project({ 'wrangler.jsonc': '{ "compatibility_date": "2025-04-01", "compatibility_flags": ["nodejs_compat"] }' }), 'src/patchstack')).not.toMatch(/process\.env/);
    expect(wiringPlan(project({ 'server.js': '' }), 'src/patchstack')).not.toMatch(/process\.env/);
    // `protect --check` says it again, without failing the wiring verdict.
    const envLine = (wrangler: string) => genericVerify(project({ 'wrangler.toml': wrangler, 'src/index.js': '' })).checks.find((check) => /process\.env/.test(check.label));
    expect(envLine('compatibility_date = "2024-11-01"\ncompatibility_flags = ["nodejs_compat"]\n')).toMatchObject({ ok: false, optional: true, hint: expect.stringMatching(/stays empty under wrangler\.toml/) });
    expect(envLine('compatibility_date = "2025-09-01"\ncompatibility_flags = ["nodejs_compat"]\n')).toBeUndefined();
  });

  it('is satisfied through a require, too', () => {
    // A CommonJS project, so the scaffold is `guard.cjs` and the specifier says `.cjs` — `require()` guesses
    // `.js`, `.json` and `.node`, never `.cjs`, so the bare form would not load.
    const cwd = scaffolded(
      {
        'server.cjs': [
          'const { patchstackMiddleware } = require("./patchstack/guard.cjs");',
          'app.use(patchstackMiddleware);',
          '',
        ].join('\n'),
      },
      {},
    );

    expect(genericVerify(cwd).wired).toBe(true);
  });

  it('is not satisfied by a specifier a CommonJS project cannot load', () => {
    // The other half of the scaffold matching the project: the guard is `guard.cjs` here, and the bare
    // specifier resolves to nothing. It used to verify green, which is a wired report on an app that throws
    // at boot.
    const cwd = scaffolded(
      {
        'server.cjs': [
          'const { patchstackMiddleware } = require("./patchstack/guard");',
          'app.use(patchstackMiddleware);',
          '',
        ].join('\n'),
      },
      {},
    );

    expect(genericVerify(cwd).wired).toBe(false);
  });

  it('is not satisfied by two names in one import clause', () => {
    // Reported. Inside an import clause a name is followed by a comma, and the use test accepted a comma
    // as use — so importing two exports counted as using them both while calling neither.
    const cwd = scaffolded({
      'src/server.ts': [
        'import { protectFetch, screenResponse } from "./patchstack/guard";',
        'export default {};',
        '',
      ].join('\n'),
    });

    expect(genericVerify(cwd).wired).toBe(false);
  });

  it('accepts a guard imported under another name and called', () => {
    // The alias control. The exported name is not necessarily the name the code calls, and refusing an
    // aliased binding would fail a correctly wired app — which is the other half of this check being usable.
    const cwd = scaffolded({
      'src/server.ts': [
        'import { protectFetch as shield } from "./patchstack/guard";',
        '',
        'export default { fetch: shield(async () => new Response("ok")) };',
        '',
      ].join('\n'),
    });

    expect(genericVerify(cwd).wired).toBe(true);
  });

  it('accepts a namespace import whose member is called', () => {
    const cwd = scaffolded({
      'src/server.ts': [
        'import * as guard from "./patchstack/guard";',
        '',
        'export default { fetch: guard.protectFetch(async () => new Response("ok")) };',
        '',
      ].join('\n'),
    });

    expect(genericVerify(cwd).wired).toBe(true);
  });

  it('accepts a renamed destructured require', () => {
    const cwd = scaffolded(
      {
        'server.cjs': [
          'const { patchstackMiddleware: shield } = require("./patchstack/guard.cjs");',
          'app.use(shield);',
          '',
        ].join('\n'),
      },
      {},
    );

    expect(genericVerify(cwd).wired).toBe(true);
  });

  it('is not satisfied by a guard export name that came from somewhere else', () => {
    // The binding has to be the imported one. A local function that happens to share a name with a guard
    // export is not the guard, and counting it would make the check satisfiable without the guard at all.
    const cwd = scaffolded({
      'src/server.ts': [
        'import { patchstackMiddleware } from "./patchstack/guard";',
        '',
        'function protectFetch(handler) { return handler; }',
        'export default { fetch: protectFetch(async () => new Response("ok")) };',
        '',
      ].join('\n'),
    });

    expect(genericVerify(cwd).wired).toBe(false);
  });

  it('is not satisfied by an export this scaffold does not have', () => {
    // Reported. `screenResponse` is exported by the OTHER guard templates; the generic one calls it on the
    // protection object inside `protectFetch`. Importing it from this module fails at load — worse than
    // unwired — and it verified green.
    const cwd = scaffolded({
      'src/server.ts': [
        'import { screenResponse } from "./patchstack/guard";',
        '',
        'export default { fetch: async (r: Request) => screenResponse(new Response("ok"), r) };',
        '',
      ].join('\n'),
    });

    expect(genericVerify(cwd).wired).toBe(false);
  });

  it('is not satisfied by a sibling module whose path merely contains the guard\'s', () => {
    // Reported. The specifier was tested for the substring `patchstack/guard`, so a neighbour with a longer
    // name passed — and it can export a no-op `protectFetch`, which is a green check with no guard in it.
    const cwd = scaffolded({
      'src/patchstack/guard-helper.ts': 'export const protectFetch = (h: unknown) => h;\n',
      'src/server.ts': [
        'import { protectFetch } from "./patchstack/guard-helper";',
        '',
        'export default { fetch: protectFetch(async () => new Response("ok")) };',
        '',
      ].join('\n'),
    });

    expect(genericVerify(cwd).wired).toBe(false);
  });

  it('is not satisfied by strings that look like an import and a call', () => {
    // Reported. Comments were handled and string literals were deliberately kept, so a string became the
    // remaining place to put code-shaped text that never runs.
    const cwd = scaffolded({
      'src/server.ts': [
        'const docs = "import { protectFetch } from \'./patchstack/guard\'";',
        'const example = "protectFetch(handler)";',
        'export default { docs, example };',
        '',
      ].join('\n'),
    });

    expect(genericVerify(cwd).wired).toBe(false);
  });

  it('is not satisfied by a real import whose only use is inside a string', () => {
    // The half that matters most: the import is real, so the module is loaded — and nothing calls it, which
    // is an app that ships the guard and screens nothing.
    const cwd = scaffolded({
      'src/server.ts': [
        'import { protectFetch } from "./patchstack/guard";',
        'const hint = "wrap your handler with protectFetch(handler)";',
        'export default { hint };',
        '',
      ].join('\n'),
    });

    expect(genericVerify(cwd).wired).toBe(false);
  });

  it('still reads the specifier of a real import, which is itself a string', () => {
    // The control for the masking. Blanking string contents must not blind the check to the one string it
    // has to read — the module the declaration imports from.
    const cwd = scaffolded({
      'src/server.ts': [
        'const banner = "see https://example.test/docs for ./patchstack/guard";',
        'import { protectFetch } from "./patchstack/guard";',
        '',
        'export default { banner, fetch: protectFetch(async () => new Response("ok")) };',
        '',
      ].join('\n'),
    });

    expect(genericVerify(cwd).wired).toBe(true);
  });

  it('is not satisfied by an import from a different module with the same names', () => {
    // The name is not the module. A local file exporting something called `protectFetch` is not the guard,
    // and accepting it would make the check satisfiable without the guard being installed at all.
    const cwd = scaffolded({
      'src/unrelated.ts': 'export function protectFetch(h: unknown) { return h; }\n',
      'src/server.ts': [
        'import { protectFetch } from "./unrelated";',
        '',
        'export default { fetch: protectFetch(async () => new Response("ok")) };',
        '',
      ].join('\n'),
    });

    expect(genericVerify(cwd).wired).toBe(false);
  });

  it('is not satisfied by a guard export that screens nothing', () => {
    // Reported. `getProtection` builds the policy; it is not a request path. A file that imports and calls
    // it has done the setup and wrapped no handler, and accepting any exported name counted that as wired.
    const cwd = scaffolded({
      'src/server.ts': [
        'import { getProtection } from "./patchstack/guard";',
        '',
        'void getProtection();',
        '',
      ].join('\n'),
    });

    expect(genericVerify(cwd).wired).toBe(false);
  });

  it('is not satisfied by a non-screening export renamed to look like one', () => {
    // The alias has to be resolved in the right direction: the EXPORTED name decides whether it screens,
    // the LOCAL name is only what to search for.
    const cwd = scaffolded({
      'src/server.ts': [
        'import { getProtection as protectFetch } from "./patchstack/guard";',
        '',
        'export default { fetch: protectFetch() };',
        '',
      ].join('\n'),
    });

    expect(genericVerify(cwd).wired).toBe(false);
  });

  it('is not satisfied by a namespace import used for something else', () => {
    // A namespace binding says nothing about which member the app went on to use, so the member has to be
    // named — and this one is not a screening export.
    const cwd = scaffolded({
      'src/server.ts': [
        'import * as guard from "./patchstack/guard";',
        '',
        'void guard.getProtection();',
        '',
      ].join('\n'),
    });

    expect(genericVerify(cwd).wired).toBe(false);
  });

  it('is not fooled by a commented-out import beside a real mention', () => {
    // Comment stripping has to be string-aware: a `//` inside a URL is not a comment, and blanking the rest
    // of that line could hide a real import — or reveal a commented one.
    const cwd = scaffolded({
      'src/server.ts': [
        'const docs = "https://example.test//guide";',
        '// import { protectFetch } from "./patchstack/guard";',
        'export default { docs };',
        '',
      ].join('\n'),
    });

    expect(genericVerify(cwd).wired).toBe(false);
  });
});

describe('routes registered before the guard', () => {
  function expressProject(serverLines: string[]): string {
    return project({
      'package.json': JSON.stringify({ name: 'fixture', dependencies: { express: '^4.19.2' } }),
      'src/server.js': serverLines.join('\n'),
    });
  }

  it('are reported, not counted as wired', () => {
    // "After the body parser" was the only ordering checked, and it is half the question: a route above the
    // guard is served without it, and the guard cannot move above the parser because it reads the parsed
    // body. Reporting the app fully wired would name protection this route does not have.
    const cwd = expressProject([
      "const express = require('express');",
      'const app = express();',
      "app.get('/early', (req, res) => res.send('early'));",
      'app.use(express.json());',
      'app.listen(3000);',
      '',
    ]);

    expressAdapter.wire(cwd, { cwd, force: false } as never);
    const report = expressAdapter.verify(cwd);

    expect(report.wired).toBe(false);
    const check = report.checks.find((c) => c.label.includes('every route registered after the guard'));
    expect(check?.ok).toBe(false);
    // Line 4 after patching: the guard's own import shifted the file down by one.
    expect(check?.hint).toMatch(/line 4/);
  });

  it('include a mounted router, which registers everything in it', () => {
    const cwd = expressProject([
      "const express = require('express');",
      'const app = express();',
      "app.use('/api', require('./routes'));",
      'app.use(express.json());',
      'app.listen(3000);',
      '',
    ]);

    expressAdapter.wire(cwd, { cwd, force: false } as never);

    expect(expressAdapter.verify(cwd).wired).toBe(false);
  });

  it('do not include plain middleware, which the parser anchor already orders', () => {
    // The control. `app.use(fn)` is middleware, not a route, and treating it as one would report every
    // ordinary app as having unprotected routes — which makes the check noise.
    const cwd = expressProject([
      "const express = require('express');",
      'const app = express();',
      'app.use(cors());',
      'app.use(express.json());',
      "app.get('/late', (req, res) => res.send('late'));",
      'app.listen(3000);',
      '',
    ]);

    expressAdapter.wire(cwd, { cwd, force: false } as never);

    expect(expressAdapter.verify(cwd).wired).toBe(true);
  });
});

describe('a check this machine cannot answer', () => {
  it('is reported as neither passing nor failing', () => {
    // The runtimes that cannot read a config file need the credential as a deployment environment variable,
    // and the CLI cannot see a hosting platform's environment. Reported as a tick it would claim something
    // nobody established; as a cross it would fail a correctly configured app and train people to ignore
    // the output.
    const cwd = project({
      'package.json': JSON.stringify({ name: 'fixture' }),
      'src/server.ts':
        'import { protectFetch } from "./patchstack/guard";\nexport default { fetch: protectFetch(async () => new Response("ok")) };\n',
    });
    scaffoldGeneric(cwd, { cwd, force: false } as never);

    const report = runVerify(cwd);
    const note = report.checks.find((c) => c.unverifiable && c.group !== 'reporting');

    expect(note).toBeDefined();
    expect(note?.label).toMatch(/PATCHSTACK_API_KEY/);
    // And it does not decide the verdict either way.
    expect(report.wired).toBe(true);
  });

  it('is absent for a runtime that reads the file itself', () => {
    // The control: a Node app reads its own config, so there is no unanswerable question to raise about
    // the CREDENTIAL, and a note printed everywhere would be a note nobody reads. Scoped to the wiring
    // group, because reporting raises unanswerable questions on every stack — delivery health lives in
    // the running guard, and no runtime makes it readable from here.
    const cwd = project({
      'package.json': JSON.stringify({ name: 'fixture', dependencies: { express: '^4.19.2' } }),
      'src/server.js': [
        "const express = require('express');",
        'const app = express();',
        'app.use(express.json());',
        'app.listen(3000);',
        '',
      ].join('\n'),
    });
    expressAdapter.wire(cwd, { cwd, force: false } as never);

    const checks = runVerify(cwd).checks;
    expect(checks.some((c) => c.unverifiable && c.group !== 'reporting')).toBe(false);
    // And the reporting group still raises its own, on every stack, so this control cannot be read as
    // "nothing here is unanswerable".
    expect(checks.some((c) => c.unverifiable && c.group === 'reporting')).toBe(true);
  });
});
