// The apps the weekly end-to-end run builds, each on the latest release of its framework. Every app has
// `GET /` and `POST /api/merge`, which deep-merges the JSON body with lodash.merge 4.6.1 and answers
// whether the merge reached Object.prototype. The probe rule in run.mjs blocks a body that holds a
// `prototype` key in that merge.
//
// Where `protect` does not wire the guard itself (Koa, Hono: it scaffolds the guard and prints the lines to
// add), the source holds placeholders the run fills in as those printed lines say: `/*GUARD_IMPORT*/`
// becomes the import, `/*GUARD_USE*/` the middleware, and `/*GUARD_FETCH*/` wraps the fetch handler.

const MERGE_JS = `const out = merge({}, body);
  const polluted = ({}).psE2ePolluted === 1;
  delete Object.prototype.psE2ePolluted;`;

export const apps = {
  express: {
    dependencies: ['express', 'lodash.merge@4.6.1'],
    manifest: { type: 'commonjs', scripts: { start: 'node server.js' } },
    files: {
      'server.js': `const express = require('express');
const merge = require('lodash.merge');
const app = express();
app.use(express.json());
app.get('/', (req, res) => res.send('ok'));
app.post('/api/merge', (req, res) => {
  const body = req.body;
  ${MERGE_JS}
  res.json({ polluted, keys: Object.keys(out).length });
});
app.listen(Number(process.env.PORT), '127.0.0.1');
`,
    },
    start: ['node', 'server.js'],
    browser: [],
  },
  fastify: {
    dependencies: ['fastify', 'lodash.merge@4.6.1'],
    manifest: { type: 'commonjs', scripts: { start: 'node server.js' } },
    files: {
      'server.js': `const Fastify = require('fastify');
const merge = require('lodash.merge');
const app = Fastify();
app.get('/', async () => 'ok');
app.post('/api/merge', async (request) => {
  const body = request.body;
  ${MERGE_JS}
  return { polluted, keys: Object.keys(out).length };
});
app.listen({ port: Number(process.env.PORT), host: '127.0.0.1' });
`,
    },
    start: ['node', 'server.js'],
    browser: [],
  },
  koa: {
    dependencies: ['koa', '@koa/bodyparser', 'lodash.merge@4.6.1'],
    manifest: { type: 'module', scripts: { start: 'node server.js' } },
    files: {
      'server.js': `/*GUARD_IMPORT*/
import Koa from 'koa';
import { bodyParser } from '@koa/bodyparser';
import merge from 'lodash.merge';
const app = new Koa();
app.use(bodyParser());
/*GUARD_USE*/
app.use(async (ctx) => {
  if (ctx.method === 'POST' && ctx.path === '/api/merge') {
    const body = ctx.request.body;
    ${MERGE_JS}
    ctx.body = { polluted, keys: Object.keys(out).length };
  } else ctx.body = 'ok';
});
app.listen(Number(process.env.PORT), '127.0.0.1');
`,
    },
    guard: { name: 'patchstackKoa', use: 'app.use(patchstackKoa);' },
    start: ['node', 'server.js'],
    browser: [],
  },
  hono: {
    dependencies: ['hono', '@hono/node-server', 'lodash.merge@4.6.1'],
    manifest: { type: 'module', scripts: { start: 'node server.js' } },
    files: {
      'server.js': `/*GUARD_IMPORT*/
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import merge from 'lodash.merge';
const app = new Hono();
app.get('/', (c) => c.text('ok'));
app.post('/api/merge', async (c) => {
  const body = await c.req.json();
  ${MERGE_JS}
  return c.json({ polluted, keys: Object.keys(out).length });
});
serve({ fetch: /*GUARD_FETCH*/((request, env) => app.fetch(request, env)), port: Number(process.env.PORT), hostname: '127.0.0.1' });
`,
    },
    guard: { name: 'protectFetch', fetch: 'protectFetch' },
    start: ['node', 'server.js'],
    browser: [],
  },
  next: {
    dependencies: ['next', 'react', 'react-dom', 'lodash.merge@4.6.1'],
    manifest: { scripts: { build: 'next build', start: 'next start' } },
    files: {
      'next.config.mjs': 'export default {};\n',
      'app/layout.js': `export default function RootLayout({ children }) {
  return <html lang="en"><body>{children}</body></html>;
}
`,
      'app/page.js': `import Merged from './merged';
export default function Page() {
  return <main><Merged /></main>;
}
`,
      // A client component on lodash.merge: its browser bundle must carry the original file, not the instrumented one.
      'app/merged.js': `'use client';
import merge from 'lodash.merge';
export default function Merged() {
  return <p>{JSON.stringify(merge({ a: 1 }, { b: 2 }))}</p>;
}
`,
      'app/api/merge/route.js': `import merge from 'lodash.merge';
export async function GET() {
  return Response.json({ ok: true });
}
export async function POST(request) {
  const body = await request.json();
  ${MERGE_JS}
  return Response.json({ polluted, keys: Object.keys(out).length });
}
`,
    },
    start: ['node_modules/.bin/next', 'start', '-H', '127.0.0.1', '-p', '$PORT'],
    browser: ['.next/static'],
  },
  'vite-express': {
    dependencies: ['express', 'vite', 'lodash.merge@4.6.1'],
    manifest: { type: 'module', scripts: { build: 'vite build', start: 'node server/index.js' } },
    files: {
      'vite.config.js': "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n",
      'index.html': '<!doctype html><html><body><div id="app"></div><script type="module" src="/src/main.js"></script></body></html>\n',
      'src/main.js': "import merge from 'lodash.merge';\ndocument.getElementById('app').textContent = JSON.stringify(merge({ a: 1 }, { b: 2 }));\n",
      'server/index.js': `import express from 'express';
import merge from 'lodash.merge';
const app = express();
app.use(express.json());
app.post('/api/merge', (req, res) => {
  const body = req.body;
  ${MERGE_JS}
  res.json({ polluted, keys: Object.keys(out).length });
});
app.use(express.static('dist'));
app.get('/', (req, res) => res.send('ok'));
app.listen(Number(process.env.PORT), '127.0.0.1');
`,
    },
    start: ['node', 'server/index.js'],
    browser: ['dist'],
  },
  astro: {
    dependencies: ['astro', '@astrojs/node', 'lodash.merge@4.6.1'],
    manifest: { type: 'module', scripts: { build: 'astro build', start: 'node dist/server/entry.mjs' } },
    files: {
      'astro.config.mjs': "import { defineConfig } from 'astro/config';\nimport node from '@astrojs/node';\n\nexport default defineConfig({ output: 'server', adapter: node({ mode: 'standalone' }) });\n",
      'src/pages/index.astro': "<html><body><p id=\"x\">ok</p><script>import merge from 'lodash.merge'; document.getElementById('x').textContent = JSON.stringify(merge({ a: 1 }, { b: 2 }));</script></body></html>\n",
      'src/pages/api/merge.js': `import merge from 'lodash.merge';
export const prerender = false;
export async function POST({ request }) {
  const body = await request.json();
  ${MERGE_JS}
  return Response.json({ polluted, keys: Object.keys(out).length });
}
`,
    },
    start: ['node', 'dist/server/entry.mjs'],
    browser: ['dist/client'],
  },
  nuxt: {
    dependencies: ['nuxt', 'vue', 'lodash.merge@4.6.1'],
    manifest: { type: 'module', scripts: { build: 'nuxt build', start: 'node .output/server/index.mjs' } },
    files: {
      'nuxt.config.ts': 'export default defineNuxtConfig({});\n',
      'app.vue': "<script setup>\nimport merge from 'lodash.merge';\nconst merged = JSON.stringify(merge({ a: 1 }, { b: 2 }));\n</script>\n<template><p>{{ merged }}</p></template>\n",
      'server/api/merge.post.js': `import merge from 'lodash.merge';
export default defineEventHandler(async (event) => {
  const body = await readBody(event);
  ${MERGE_JS}
  return { polluted, keys: Object.keys(out).length };
});
`,
    },
    start: ['node', '.output/server/index.mjs'],
    browser: ['.output/public'],
  },
};
