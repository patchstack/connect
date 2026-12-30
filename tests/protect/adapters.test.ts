import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProtect, runVerify } from '../../src/protect/install/index.js';

const read = (dir: string, rel: string) => readFileSync(path.join(dir, rel), 'utf8');
const count = (hay: string, needle: string) => hay.split(needle).length - 1;
const tmp = (p: string) => mkdtempSync(path.join(tmpdir(), p));

describe('Express adapter', () => {
  function expressApp(): string {
    const dir = tmp('ps-express-');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { express: '^4.19.0' } }));
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    writeFileSync(
      path.join(dir, 'src/server.ts'),
      "import express from 'express';\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n",
    );
    return dir;
  }

  it('scaffolds the guard and wires app.use(patchstackMiddleware) after body parsing', () => {
    const dir = expressApp();
    try {
      const res: any = runProtect(dir);
      expect(res.status).toBe('wired');
      expect(res.adapter).toBe('express');
      expect(existsSync(path.join(dir, 'src/patchstack/guard.ts'))).toBe(true);
      const server = read(dir, 'src/server.ts');
      expect(server).toContain('import { patchstackMiddleware } from "./patchstack/guard";');
      expect(server).toContain('app.use(patchstackMiddleware);');
      expect(server.indexOf('app.use(express.json())')).toBeLessThan(server.indexOf('app.use(patchstackMiddleware)'));
      expect(runVerify(dir).wired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recognises an app whose variable has a type: const app: Express = express()', () => {
    const dir = expressApp();
    try {
      writeFileSync(path.join(dir, 'src/server.ts'), "import express, { type Express } from 'express';\nconst app: Express = express();\napp.use(express.json());\napp.listen(3000);\n");
      const res: any = runProtect(dir);
      expect(res.status).toBe('wired');
      expect(res.adapter).toBe('express');
      expect(read(dir, 'src/server.ts')).toContain('app.use(patchstackMiddleware);');
      expect(runVerify(dir).wired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('finds the app in a .tsx entry, as Qwik City writes it: src/entry.express.tsx', () => {
    const dir = tmp('ps-express-tsx-');
    try {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', type: 'module', dependencies: { express: '^4.19.0' } }));
      mkdirSync(path.join(dir, 'src'), { recursive: true });
      writeFileSync(path.join(dir, 'src/entry.express.tsx'), "import express from 'express';\nconst app = express();\napp.use(router);\napp.listen(3000);\n");
      expect(runProtect(dir)).toMatchObject({ status: 'wired', adapter: 'express' });
      expect(read(dir, 'src/entry.express.tsx')).toContain('app.use(patchstackMiddleware);');
      expect(runVerify(dir).wired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is idempotent (re-run does not duplicate the middleware)', () => {
    const dir = expressApp();
    try {
      runProtect(dir);
      runProtect(dir);
      expect(count(read(dir, 'src/server.ts'), 'app.use(patchstackMiddleware)')).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])('wires a root ESM server.js (frontend src directory: %s)', (withFrontend) => {
    const dir = tmp('ps-express-esm-');
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'minimal-todo-app', type: 'module', main: 'server.js', dependencies: { express: '^4.21.2' } }),
    );
    writeFileSync(
      path.join(dir, 'server.js'),
      "import express from 'express';\nconst app = express();\napp.use(express.json());\napp.post('/api/tasks', (req, res) => res.status(201).json(req.body));\napp.listen(3000);\n",
    );
    if (withFrontend) {
      mkdirSync(path.join(dir, 'src'));
      writeFileSync(path.join(dir, 'src', 'App.tsx'), 'export default function App() { return <h1>Example</h1>; }\n');
    }
    const uuid = '3f1a9c2e-1b4d-4c8a-9e2f-7a6b5c4d3e2f';
    const guard = `${withFrontend ? 'src/' : ''}patchstack/guard.js`;
    writeFileSync(path.join(dir, '.patchstackrc.json'), JSON.stringify({ siteUuid: uuid }));
    try {
      runProtect(dir);
      const server = read(dir, 'server.js');
      expect(server).toContain(`import { patchstackMiddleware } from "./${guard}";`);
      expect(server.indexOf('app.use(express.json())')).toBeLessThan(server.indexOf('app.use(patchstackMiddleware)'));
      expect(server.indexOf('app.use(patchstackMiddleware)')).toBeLessThan(server.indexOf("app.post('/api/tasks'"));
      expect(existsSync(path.join(dir, guard))).toBe(true);
      expect(existsSync(path.join(dir, guard.replace(/\.js$/, '.ts')))).toBe(false);
      expect(read(dir, guard)).toContain('active.express({ screenResponses: true })');
      expect(read(dir, guard)).toContain(uuid);
      expect(runVerify(dir).wired).toBe(true);
      execFileSync(process.execPath, ['--check', path.join(dir, 'server.js')]);
      execFileSync(process.execPath, ['--check', path.join(dir, guard)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('wires CommonJS server.js without adding ESM syntax', () => {
    const dir = tmp('ps-express-cjs-');
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'express-cjs', main: 'server.js', dependencies: { express: '^4.21.2' } }),
    );
    writeFileSync(
      path.join(dir, 'server.js'),
      "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.post('/api/tasks', (req, res) => res.status(201).json(req.body));\n",
    );
    try {
      runProtect(dir);
      const server = read(dir, 'server.js');
      expect(server).toContain('const { patchstackMiddleware } = require("./patchstack/guard.cjs");');
      expect(existsSync(path.join(dir, 'patchstack/guard.cjs'))).toBe(true);
      expect(read(dir, 'patchstack/guard.cjs')).toContain('active.express({ screenResponses: true })');
      expect(runVerify(dir).wired).toBe(true);
      execFileSync(process.execPath, ['--check', path.join(dir, 'server.js')]);
      execFileSync(process.execPath, ['--check', path.join(dir, 'patchstack/guard.cjs')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const parserVariants: Array<{ label: string; imports: string; parser: string }> = [
    { label: 'express.urlencoded()', imports: "import express from 'express';", parser: 'app.use(express.urlencoded({ extended: true }));' },
    { label: 'body-parser', imports: "import express from 'express';\nimport bodyParser from 'body-parser';", parser: 'app.use(bodyParser.json());' },
    { label: 'a destructured json()', imports: "import express, { json } from 'express';", parser: 'app.use(json());' },
    { label: 'express.text() alone', imports: "import express from 'express';", parser: "app.use(express.text({ type: 'text/*' }));" },
    { label: 'express.raw() alone', imports: "import express from 'express';", parser: "app.use(express.raw({ type: 'application/octet-stream' }));" },
    { label: "body-parser's text()", imports: "import express from 'express';\nimport bodyParser from 'body-parser';", parser: 'app.use(bodyParser.text());' },
    { label: "body-parser's raw()", imports: "import express from 'express';\nimport bodyParser from 'body-parser';", parser: 'app.use(bodyParser.raw());' },
    { label: 'a destructured raw()', imports: "import express, { raw } from 'express';", parser: 'app.use(raw());' },
    { label: 'a path-scoped parser', imports: "import express from 'express';", parser: "app.use('/api', express.json());" },
    { label: 'a parser after other middleware', imports: "import express from 'express';\nimport cors from 'cors';", parser: 'app.use(cors(), express.json());' },
    { label: 'a parser followed by other middleware', imports: "import express from 'express';\nimport cors from 'cors';", parser: 'app.use(express.json(), cors());' },
    {
      label: 'a multi-line call',
      imports: "import express from 'express';",
      parser: "app.use(\n  '/api',\n  express.json({ limit: '1mb', verify: (req, res, buf) => { req.raw = buf.toString(); } }),\n);",
    },
  ];
  for (const { label, imports, parser } of parserVariants) {
    it(`wires after ${label} (not just express.json)`, () => {
      const dir = tmp('ps-express-parser-');
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', dependencies: { express: '^4.21.2' } }));
      writeFileSync(
        path.join(dir, 'server.js'),
        `${imports}\nconst app = express();\n${parser}\napp.get('/', (req, res) => res.end());\n`,
      );
      try {
        runProtect(dir);
        const server = read(dir, 'server.js');
        expect(server).toContain('app.use(patchstackMiddleware);');
        expect(server.indexOf('app.use(patchstackMiddleware)')).toBeLessThan(server.indexOf("app.get('/'"));
        expect(runVerify(dir).wired).toBe(true); // verify requires the guard to sit after the parser
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  const esmApp = (prefix: string, server: string): string => {
    const dir = tmp(prefix);
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', dependencies: { express: '^4.21.2' } }));
    writeFileSync(path.join(dir, 'server.js'), server);
    return dir;
  };
  const head = "import express from 'express';\nimport router from './routes.js';\nconst app = express();\n";
  const region =
    '// #region patchstack (managed by patchstack-connect protect — do not edit)\napp.use(patchstackMiddleware);\n// #endregion patchstack\n';

  const sharedCalls: Array<{ label: string; call: string; parser: string; handlers: string }> = [
    {
      label: 'a mount path, the parser and a router',
      call: "app.use('/api', express.json(), router);",
      parser: "app.use('/api', express.json());",
      handlers: "app.use('/api', router);",
    },
    {
      label: 'the parser and a router with no mount path',
      call: 'app.use(express.json(), router);',
      parser: 'app.use(express.json());',
      handlers: 'app.use(router);',
    },
    {
      label: 'middleware between the mount path and the parser, and an inline handler after it',
      call: "app.use('/api', cors(), express.json({ limit: '1mb' }), auth, (req, res) => res.json(req.body))",
      parser: "app.use('/api', cors(), express.json({ limit: '1mb' }));",
      handlers: "app.use('/api', auth, (req, res) => res.json(req.body))",
    },
    {
      label: 'a call that spans several lines',
      call: "app.use(\n  '/api',\n  express.json(),\n  router,\n);",
      parser: "app.use(\n  '/api',\n  express.json());",
      handlers: "app.use('/api', router);",
    },
  ];
  for (const { label, call, parser, handlers } of sharedCalls) {
    it(`gives the parser its own call and registers the guard before the handlers it shared one with: ${label}`, () => {
      const dir = esmApp('ps-express-shared-call-', `${head}${call}\napp.listen(3000);\n`);
      try {
        runProtect(dir);
        const server = read(dir, 'server.js');
        expect(server).toContain(`${parser}\n${region}\n${handlers}\napp.listen(3000);\n`);
        expect(runVerify(dir).wired).toBe(true);
        execFileSync(process.execPath, ['--check', path.join(dir, 'server.js')]);

        runProtect(dir);
        expect(read(dir, 'server.js')).toBe(server);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it('splits a mounted call where a call after the parser is the handler (Apollo), and puts the guard between', () => {
    const apollo = "app.use('/graphql', cors(), express.json(), expressMiddleware(server));";
    const dir = esmApp(
      'ps-express-apollo-',
      `import express from 'express';\nimport cors from 'cors';\nimport { expressMiddleware } from '@as-integrations/express5';\nconst app = express();\nconst server = {};\n${apollo}\napp.listen(3000);\n`,
    );
    try {
      runProtect(dir);
      const server = read(dir, 'server.js');
      expect(server).toContain("app.use('/graphql', cors(), express.json());\n");
      expect(server).toContain("app.use('/graphql', expressMiddleware(server));");
      expect(server.indexOf('app.use(patchstackMiddleware)')).toBeGreaterThan(server.indexOf('express.json()'));
      expect(server.indexOf('app.use(patchstackMiddleware)')).toBeLessThan(server.indexOf('expressMiddleware(server))'));
      expect(runVerify(dir).wired).toBe(true);
      // A guard an earlier version registered after the whole call leaves /graphql unscreened: not ticked.
      writeFileSync(path.join(dir, 'server.js'), server.replace("app.use('/graphql', cors(), express.json());\n", '').replace(/(\n)(\/\/ #region patchstack)/, `$1${apollo}\n$2`).replace("app.use('/graphql', expressMiddleware(server));\n", ''));
      const verdict = runVerify(dir);
      expect(verdict.checks.find((c) => c.label.includes('every route registered after the guard'))?.ok).toBe(false);
      expect(verdict.wired).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps an unmounted parser call with middleware after it as the anchor', () => {
    const dir = esmApp('ps-express-unmounted-', "import express from 'express';\nimport cors from 'cors';\nconst app = express();\napp.use(express.json(), cors());\napp.get('/', (req, res) => res.end());\napp.listen(3000);\n");
    try {
      runProtect(dir);
      const server = read(dir, 'server.js');
      expect(server).toContain('app.use(express.json(), cors());\n');
      expect(server.indexOf('app.use(patchstackMiddleware)')).toBeGreaterThan(server.indexOf('app.use(express.json(), cors())'));
      expect(runVerify(dir).wired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the indentation of a shared call inside a bootstrap function', () => {
    const dir = esmApp(
      'ps-express-shared-call-nested-',
      "import express from 'express';\nimport router from './routes.js';\nfunction start() {\n  const app = express();\n  app.use('/api', express.json(), router);\n  app.listen(3000);\n}\nstart();\n",
    );
    try {
      runProtect(dir);
      const server = read(dir, 'server.js');
      expect(server).toContain("  app.use('/api', express.json());\n");
      expect(server).toContain("\n  app.use('/api', router);\n  app.listen(3000);\n");
      expect(server.indexOf('app.use(patchstackMiddleware)')).toBeLessThan(server.indexOf("app.use('/api', router)"));
      expect(runVerify(dir).wired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const unsplittable: Array<{ label: string; calls: string }> = [
    { label: 'the first argument is a name that may be a mount path', calls: "const API = '/api';\napp.use(API, express.json(), router);" },
    { label: 'the first argument is a call that may return a mount path', calls: 'app.use(mount(), express.json(), router);' },
    { label: 'two calls each share a parser with a router', calls: "app.use('/api', express.json(), router);\napp.use('/admin', express.json(), router);" },
    { label: 'the handlers are spread into the call', calls: "app.use('/api', express.json(), ...handlers);" },
  ];
  for (const { label, calls } of unsplittable) {
    it(`leaves a parser that shares its call with a router unwired when ${label}`, () => {
      const original = `${head}${calls}\n`;
      const dir = esmApp('ps-express-parser-router-', original);
      try {
        runProtect(dir);
        expect(read(dir, 'server.js')).toBe(original);
        expect(runVerify(dir).wired).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  const passThrough: Array<{ label: string; declaration: string }> = [
    {
      label: 'a const arrow function that sets headers',
      declaration: "const securityHeaders = (req, res, next) => {\n  res.set('X-Frame-Options', 'DENY');\n  res.locals.startedAt = Date.now();\n  next();\n};",
    },
    {
      label: 'a function declaration that listens for the response to finish',
      declaration: "function securityHeaders(req, res, next) {\n  res.on('finish', () => console.log(req.method));\n  res.setHeader('X-Content-Type-Options', 'nosniff');\n  next();\n}",
    },
  ];
  for (const { label, declaration } of passThrough) {
    it(`accepts middleware above the guard that only passes the request on: ${label}`, () => {
      const dir = esmApp(
        'ps-express-pass-through-',
        `import express from 'express';\nconst app = express();\n${declaration}\napp.use(securityHeaders);\napp.use(express.json());\napp.get('/', (req, res) => res.end());\n`,
      );
      try {
        runProtect(dir);
        const verdict = runVerify(dir);
        expect(verdict.checks.find((c) => c.label.includes('every route registered after the guard'))?.ok).toBe(true);
        expect(verdict.wired).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  for (const use of ['app.use(limiter);', "app.use('/api', limiter);"]) {
    it(`accepts a rate limiter from express-rate-limit above the body parser: ${use}`, () => {
      const dir = esmApp(
        'ps-express-rate-limit-',
        `import express from 'express';\nimport rateLimit from 'express-rate-limit';\nconst app = express();\nconst limiter = rateLimit({ windowMs: 60000, limit: 100 });\n${use}\napp.use(express.json());\napp.get('/', (req, res) => res.end());\n`,
      );
      try {
        expect(runProtect(dir)).toMatchObject({ status: 'wired', adapter: 'express' });
        const verdict = runVerify(dir);
        expect(verdict.checks.find((c) => c.label.includes('every route registered after the guard'))?.ok).toBe(true);
        expect(verdict.wired).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  const mayAnswer: Array<{ label: string; declaration: string }> = [
    { label: 'answers some requests itself', declaration: "const gate = (req, res, next) => {\n  if (!req.headers.authorization) return res.status(401).end();\n  next();\n};" },
    { label: 'chains a send from a header call', declaration: "const gate = (req, res, next) => {\n  if (req.path === '/ping') res.set('X-Ping', '1').send('pong');\n  else next();\n};" },
    { label: 'hands the response to other code', declaration: "const gate = (req, res, next) => {\n  serve(req, res);\n  next();\n};" },
    { label: 'reaches the response through the request', declaration: "const gate = (req, res, next) => {\n  if (req.path === '/ping') req.res.send('pong');\n  else next();\n};" },
    { label: 'never calls next', declaration: "const gate = (req, res, handler) => {\n  res.set('X-Gate', '1');\n};" },
    { label: 'can be reassigned', declaration: "let gate = (req, res, next) => next();" },
    { label: 'is reassigned after its declaration', declaration: "function gate(req, res, next) {\n  next();\n}\ngate = express.Router();" },
    { label: 'shares its name with another binding', declaration: "const gate = (req, res, next) => next();\nfunction mount(gate) {\n  app.use(gate);\n}" },
    { label: 'takes an error as a fourth parameter', declaration: "const gate = (err, req, res, next) => next(err);" },
  ];
  for (const { label, declaration } of mayAnswer) {
    it(`still counts middleware above the guard as a route when it ${label}`, () => {
      const dir = esmApp(
        'ps-express-may-answer-',
        `import express from 'express';\nconst app = express();\n${declaration}\napp.use(gate);\napp.use(express.json());\napp.get('/', (req, res) => res.end());\n`,
      );
      try {
        runProtect(dir);
        const verdict = runVerify(dir);
        expect(verdict.checks.find((c) => c.label.includes('every route registered after the guard'))?.ok).toBe(false);
        expect(verdict.wired).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it('asks for the guard to go before middleware registered above it, not for the middleware to move only', () => {
    const dir = tmp('ps-express-early-middleware-');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', dependencies: { express: '^4.21.2' } }));
    writeFileSync(
      path.join(dir, 'server.js'),
      "import express from 'express';\nimport { securityHeaders } from './headers.js';\nconst app = express();\napp.use(securityHeaders);\napp.use(express.json());\napp.get('/', (req, res) => res.end());\n",
    );
    try {
      runProtect(dir);
      const check = runVerify(dir).checks.find((c) => c.label.includes('every route registered after the guard'));
      expect(check?.ok).toBe(false);
      expect(check?.hint).toBe(
        'the guard must be registered before line 5: move `app.use(patchstackMiddleware);` and your body parser above it, or move it below the guard',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registers the guard straight after express() when the app has no body parser, before every route', () => {
    const dir = tmp('ps-express-no-parser-');
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ type: 'module', dependencies: { express: '^4.21.2' } }),
    );
    const original = "import express from 'express';\nconst app = express();\napp.post('/api/tasks', handler);\n";
    writeFileSync(path.join(dir, 'server.js'), original);
    try {
      runProtect(dir);
      const lines = read(dir, 'server.js').split('\n');
      expect(lines.indexOf('app.use(patchstackMiddleware);')).toBeGreaterThan(lines.indexOf('const app = express();'));
      expect(lines.indexOf('app.use(patchstackMiddleware);')).toBeLessThan(lines.indexOf("app.post('/api/tasks', handler);"));
      expect(existsSync(path.join(dir, 'patchstack/guard.js'))).toBe(true);
      expect(runVerify(dir).wired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Next.js adapter', () => {
  it('scaffolds middleware.ts + co-located rules when none exists', () => {
    const dir = tmp('ps-next-');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { next: '^14.0.0' } }));
    try {
      const res: any = runProtect(dir);
      expect(res.status).toBe('wired');
      expect(res.adapter).toBe('nextjs');
      const mw = read(dir, 'middleware.ts');
      expect(mw).toContain('patchstack-next');
      expect(mw).toContain('config = { matcher:');
      expect(existsSync(path.join(dir, 'patchstack.rules.json'))).toBe(true);
      expect(runVerify(dir).wired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves an unsupported middleware untouched and reports the wiring gap', () => {
    const dir = tmp('ps-next2-');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { next: '^14.0.0' } }));
    const ownMiddleware = 'export { middleware } from "./authentication";\n';
    writeFileSync(path.join(dir, 'middleware.ts'), ownMiddleware);
    try {
      runProtect(dir);
      expect(read(dir, 'middleware.ts')).toBe(ownMiddleware); // untouched
      expect(existsSync(path.join(dir, 'patchstack.rules.json'))).toBe(true); // rules still scaffolded
      expect(runVerify(dir).wired).toBe(false); // guard not in their middleware
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('SvelteKit adapter', () => {
  it('scaffolds src/hooks.server.ts + co-located rules when none exists', () => {
    const dir = tmp('ps-svelte-');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', devDependencies: { '@sveltejs/kit': '^2.0.0' } }));
    try {
      const res: any = runProtect(dir);
      expect(res.status).toBe('wired');
      expect(res.adapter).toBe('sveltekit');
      const hooks = read(dir, 'src/hooks.server.ts');
      expect(hooks).toContain('patchstack-sveltekit');
      expect(hooks).toContain('export const handle');
      expect(existsSync(path.join(dir, 'src/patchstack.rules.json'))).toBe(true);
      expect(runVerify(dir).wired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does NOT overwrite an existing hooks.server.ts (verify not wired)', () => {
    const dir = tmp('ps-svelte2-');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', devDependencies: { '@sveltejs/kit': '^2.0.0' } }));
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    const own = 'export const handle = async ({ event, resolve }) => resolve(event);\n';
    writeFileSync(path.join(dir, 'src/hooks.server.ts'), own);
    try {
      runProtect(dir);
      expect(read(dir, 'src/hooks.server.ts')).toBe(own); // untouched
      expect(existsSync(path.join(dir, 'src/patchstack.rules.json'))).toBe(true);
      expect(runVerify(dir).wired).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Astro adapter', () => {
  it('scaffolds src/middleware.ts + co-located rules when none exists', () => {
    const dir = tmp('ps-astro-');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { astro: '^4.0.0' } }));
    try {
      const res: any = runProtect(dir);
      expect(res.status).toBe('wired');
      expect(res.adapter).toBe('astro');
      const mw = read(dir, 'src/middleware.ts');
      expect(mw).toContain('patchstack-astro');
      expect(mw).toContain('export const onRequest');
      expect(existsSync(path.join(dir, 'src/patchstack.rules.json'))).toBe(true);
      expect(runVerify(dir).wired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Fastify adapter', () => {
  function fastifyApp(): string {
    const dir = tmp('ps-fastify-');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { fastify: '^4.26.0' } }));
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    writeFileSync(path.join(dir, 'src/server.ts'), "import Fastify from 'fastify';\nconst app = fastify();\napp.listen({ port: 3000 });\n");
    return dir;
  }

  it('recognises an app whose variable has a type: const app: FastifyInstance = Fastify()', () => {
    const dir = fastifyApp();
    try {
      writeFileSync(path.join(dir, 'src/server.ts'), "import Fastify, { type FastifyInstance } from 'fastify';\nconst app: FastifyInstance = Fastify();\napp.listen({ port: 3000 });\n");
      expect(runProtect(dir)).toMatchObject({ status: 'wired', adapter: 'fastify' });
      expect(read(dir, 'src/server.ts')).toContain('app.register(patchstackFastify);');
      expect(runVerify(dir).wired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recognises an app made by calling the required module: require(\'fastify\')()', () => {
    const dir = tmp('ps-fastify-require-');
    try {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { fastify: '^5.0.0' } }));
      writeFileSync(path.join(dir, 'server.js'), "const fastify = require('fastify')({ logger: true });\nfastify.get('/', async () => 'ok');\nfastify.listen({ port: 3000 });\n");
      const res: any = runProtect(dir);
      expect(res).toMatchObject({ status: 'wired', adapter: 'fastify' });
      const server = read(dir, 'server.js');
      expect(server).toContain('fastify.register(patchstackFastify);');
      expect(server.indexOf("require('fastify')")).toBeLessThan(server.indexOf('fastify.register(patchstackFastify)'));
      expect(runVerify(dir).wired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scaffolds the plugin and registers app.register(patchstackFastify) after the fastify() app', () => {
    const dir = fastifyApp();
    try {
      const res: any = runProtect(dir);
      expect(res.status).toBe('wired');
      expect(res.adapter).toBe('fastify');
      expect(read(dir, 'src/patchstack/guard.ts')).toContain('patchstackFastify');
      const server = read(dir, 'src/server.ts');
      expect(server).toContain('import { patchstackFastify } from "./patchstack/guard";');
      expect(server).toContain('app.register(patchstackFastify);');
      expect(server.indexOf('const app = fastify()')).toBeLessThan(server.indexOf('app.register(patchstackFastify)'));
      expect(runVerify(dir).wired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is idempotent (re-run does not duplicate the registration)', () => {
    const dir = fastifyApp();
    try {
      runProtect(dir);
      runProtect(dir);
      expect(count(read(dir, 'src/server.ts'), 'app.register(patchstackFastify)')).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Fastify adapter, an app fastify-cli starts (the create-fastify layout)', () => {
  // Its entry creates no fastify() instance: it exports a plugin, which `fastify start` registers.
  function cliApp(type: 'commonjs' | 'module'): string {
    const dir = tmp('ps-fastify-cli-');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', type, scripts: { start: 'fastify start -l info app.js', dev: 'fastify start -w -l info -P app.js' }, dependencies: { fastify: '^5.0.0', 'fastify-cli': '^7.0.0' } }));
    const head = type === 'module' ? "import path from 'node:path'\n\nexport default async function (fastify, opts) {" : "'use strict'\n\nconst path = require('node:path')\n\nmodule.exports = async function (fastify, opts) {";
    writeFileSync(path.join(dir, 'app.js'), `${head}\n  // Place here your custom code!\n  fastify.get('/', async () => ({ root: true }))\n}\n`);
    // A route plugin of the same shape, which the entry loads: never the one wired.
    mkdirSync(path.join(dir, 'routes'), { recursive: true });
    writeFileSync(path.join(dir, 'routes/root.js'), `${type === 'module' ? 'export default' : 'module.exports ='} async function (fastify, opts) {\n  fastify.get('/x', async () => 1)\n}\n`);
    return dir;
  }

  for (const type of ['commonjs', 'module'] as const) {
    it(`registers the guard first inside the exported plugin (${type})`, () => {
      const dir = cliApp(type);
      try {
        const res: any = runProtect(dir);
        expect(res.status).toBe('wired');
        expect(res.adapter).toBe('fastify');
        const app = read(dir, 'app.js');
        expect(app).toContain(type === 'module' ? 'import { patchstackFastify } from "./patchstack/guard.js";' : 'const { patchstackFastify } = require("./patchstack/guard.cjs");');
        expect(app).toMatch(/async function \(fastify, opts\) \{\n {2}\/\/ #region patchstack [^\n]*\n {2}fastify\.register\(patchstackFastify\);\n {2}\/\/ #endregion patchstack\n/);
        expect(read(dir, 'routes/root.js')).not.toContain('patchstack');
        expect(runVerify(dir).wired).toBe(true);
        runProtect(dir);
        expect(count(read(dir, 'app.js'), 'fastify.register(patchstackFastify)')).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it('leaves an app whose scripts start no plugin file to the generic guard', () => {
    const dir = cliApp('commonjs');
    try {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { start: 'node app.js' }, dependencies: { fastify: '^5.0.0' } }));
      const res: any = runProtect(dir);
      expect(res.adapter).not.toBe('fastify');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('NestJS adapter', () => {
  function nestApp(): string {
    const dir = tmp('ps-nest-');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { '@nestjs/core': '^10.0.0' } }));
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    writeFileSync(
      path.join(dir, 'src/main.ts'),
      "import { NestFactory } from '@nestjs/core';\nimport { AppModule } from './app.module';\nasync function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  await app.listen(3000);\n}\nbootstrap();\n",
    );
    return dir;
  }

  it('scaffolds the guard and wires app.use(patchstackMiddleware) after NestFactory.create', () => {
    const dir = nestApp();
    try {
      const res: any = runProtect(dir);
      expect(res.status).toBe('wired');
      expect(res.adapter).toBe('nestjs');
      expect(existsSync(path.join(dir, 'src/patchstack/guard.ts'))).toBe(true);
      const main = read(dir, 'src/main.ts');
      expect(main).toContain('import { patchstackMiddleware } from "./patchstack/guard";');
      expect(main).toContain('app.use(patchstackMiddleware);');
      expect(main.indexOf('NestFactory.create')).toBeLessThan(main.indexOf('app.use(patchstackMiddleware)'));
      expect(runVerify(dir).wired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registers the Fastify guard plugin on the Fastify platform, not middleware that reads the body stream', () => {
    const dir = nestApp();
    try {
      writeFileSync(
        path.join(dir, 'src/main.ts'),
        "import { NestFactory } from '@nestjs/core';\nimport { FastifyAdapter } from '@nestjs/platform-fastify';\nimport type { NestFastifyApplication } from '@nestjs/platform-fastify';\nimport { AppModule } from './app.module';\nasync function bootstrap() {\n  const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter());\n  await app.listen(3000);\n}\nbootstrap();\n",
      );
      const res: any = runProtect(dir);
      expect(res.status).toBe('wired');
      const main = read(dir, 'src/main.ts');
      expect(main).toContain('import { patchstackFastify } from "./patchstack/guard";');
      expect(main).toContain('await app.register(patchstackFastify);');
      expect(main).not.toContain('patchstackMiddleware');
      expect(read(dir, 'src/patchstack/guard.ts')).toContain('export async function patchstackFastify');
      expect(runVerify(dir).wired).toBe(true);
      runProtect(dir);
      expect(count(read(dir, 'src/main.ts'), 'app.register(patchstackFastify)')).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is idempotent (re-run does not duplicate the middleware)', () => {
    const dir = nestApp();
    try {
      runProtect(dir);
      runProtect(dir);
      expect(count(read(dir, 'src/main.ts'), 'app.use(patchstackMiddleware)')).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('React Router adapter', () => {
  function rrApp(root = 'app/root.tsx', rootSource?: string): string {
    const dir = tmp('ps-rr-');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'x', type: 'module',
      dependencies: { 'react-router': '^7.3.0', '@react-router/node': '^7.3.0', '@react-router/serve': '^7.3.0' },
      devDependencies: { '@react-router/dev': '^7.3.0' },
    }));
    writeFileSync(path.join(dir, '.patchstackrc.json'), JSON.stringify({ siteUuid: '550e8400-e29b-41d4-a716-446655440000' }));
    writeFileSync(path.join(dir, 'react-router.config.ts'),
      'import type { Config } from "@react-router/dev/config";\nexport default { ssr: true } satisfies Config;\n');
    mkdirSync(path.join(dir, path.dirname(root)), { recursive: true });
    writeFileSync(path.join(dir, root), rootSource ?? [
      "import { Outlet } from 'react-router';",
      "export function Layout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }",
      "export default function Root() { return <Outlet />; }",
    ].join('\n') + '\n');
    return dir;
  }

  it('scaffolds a server guard and wires the root middleware export, idempotently', () => {
    const dir = rrApp();
    try {
      const res: any = runProtect(dir);
      expect(res.status).toBe('wired');
      expect(res.adapter).toBe('react-router');
      expect(existsSync(path.join(dir, 'app/patchstack/guard.server.ts'))).toBe(true);
      expect(existsSync(path.join(dir, 'app/patchstack/patchstack.rules.json'))).toBe(true);
      const root = read(dir, 'app/root.tsx');
      expect(root).toContain('import { patchstackRootMiddleware } from "./patchstack/guard.server"');
      expect(root).toContain('export const middleware = [patchstackRootMiddleware]');
      // React Router 7.3 gates middleware on the future flag; the adapter turns it on or the guard is inert.
      expect(read(dir, 'react-router.config.ts')).toContain('unstable_middleware: true');
      expect(runVerify(dir).wired).toBe(true);
      // the UUID is baked into the server guard, not left as the placeholder
      expect(read(dir, 'app/patchstack/guard.server.ts')).toContain('550e8400-e29b-41d4-a716-446655440000');

      const before = read(dir, 'app/root.tsx');
      runProtect(dir);
      expect(read(dir, 'app/root.tsx')).toBe(before);
      expect(count(read(dir, 'app/root.tsx'), 'export const middleware')).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('works with a src/ root too', () => {
    const dir = rrApp('src/root.tsx');
    try {
      expect((runProtect(dir) as any).adapter).toBe('react-router');
      expect(read(dir, 'src/root.tsx')).toContain('import { patchstackRootMiddleware } from "./patchstack/guard.server"');
      expect(runVerify(dir).wired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a root that already defines its own middleware untouched, and reports it unwired', () => {
    const dir = rrApp('app/root.tsx', [
      "import { Outlet } from 'react-router';",
      "export const middleware = [async (_: any, next: any) => next()];",
      "export default function Root() { return <Outlet />; }",
    ].join('\n') + '\n');
    try {
      const res: any = runProtect(dir);
      expect(res.status).not.toBe('wired');
      // the guard + rules are still scaffolded, but the root is not rewritten
      expect(existsSync(path.join(dir, 'app/patchstack/guard.server.ts'))).toBe(true);
      expect(count(read(dir, 'app/root.tsx'), 'export const middleware')).toBe(1);
      expect(read(dir, 'app/root.tsx')).not.toContain('patchstackRootMiddleware');
      expect(runVerify(dir).wired).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Encore apps', () => {
  // An Encore backend serves requests from Encore's own runtime, beside a browser-only front end.
  function encoreWorkspace(): string {
    const dir = tmp('ps-encore-');
    const put = (rel: string, text: string) => {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      writeFileSync(path.join(dir, rel), text);
    };
    put('package.json', JSON.stringify({ name: 'app', private: true, workspaces: ['backend', 'frontend'] }));
    put('backend/package.json', JSON.stringify({ name: 'backend', type: 'module', dependencies: { 'encore.dev': '^1.57.0' } }));
    put('backend/encore.app', '{"id":"sample","lang":"typescript"}');
    put('backend/hello/encore.service.ts', 'import { Service } from "encore.dev/service";\nexport default new Service("hello");\n');
    put('backend/hello/hello.ts', 'import { api } from "encore.dev/api";\nexport const get = api({ expose: true, method: "GET", path: "/hello" }, async () => ({ message: "hi" }));\n');
    put('frontend/package.json', JSON.stringify({ name: 'frontend', type: 'module', scripts: { build: 'vite build' }, devDependencies: { vite: '^6.0.0' } }));
    put('frontend/index.html', '<script type="module" src="/src/main.ts"></script>\n');
    put('frontend/vite.config.ts', 'export default {};\n');
    put('frontend/src/main.ts', 'document.title = "x";\n');
    return dir;
  }

  it.each(['.', 'backend'])('says it is unsupported and adds nothing, run from %s', (from) => {
    const dir = encoreWorkspace();
    try {
      const before = execFileSync('find', ['.', '-type', 'f'], { cwd: dir, encoding: 'utf8' });
      const res: any = runProtect(path.join(dir, from), { probes: true });
      expect(res.status).toBe('unsupported');
      expect(res.reason).toContain('Encore');
      expect(execFileSync('find', ['.', '-type', 'f'], { cwd: dir, encoding: 'utf8' })).toBe(before);
      expect(read(dir, 'package.json')).not.toContain('probes instrument');
      expect(read(dir, 'frontend/vite.config.ts')).toBe('export default {};\n');
      const report = runVerify(path.join(dir, from));
      expect(report).toMatchObject({ stack: 'encore', applicable: false, wired: false });
      expect(report.verdict).toContain('not supported');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
