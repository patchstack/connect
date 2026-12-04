#!/usr/bin/env node
// Does `setup` leave a real app protected, when run from the tarball a consumer would install?
//
// The unit suite calls the wiring functions on source text. That cannot see what a person meets: the
// packed CLI, run in a project that has the real framework installed, editing a server that then has to
// start and answer. So each shape below is a small app written the way such apps are written, and for each
// one this installs the tarball, runs `setup` against a local stand-in for the Patchstack API, and then
// asks the questions in the order a person would:
//
//   1. Did setup finish without asking for the server to be wired by hand?
//   2. Does `protect --check` agree that the guard is wired?
//   3. Does the app still start, and still answer an ordinary request?
//   4. Is an attack in the URL refused, and one in the JSON body — which the guard can only see when it
//      is registered after the body parser?
//
// A shape setup is expected to leave alone is held to the opposite of 1 and 2, and to "the file is
// untouched and the app still works": declining is only safe when it changes nothing.
//
// Synthetic apps against the real framework; no request leaves this machine.
//
// Run: node scripts/setup-consumers.mjs [--tarball FILE] [--only NAME] [--keep]
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockApi } from '../field-test/mock-api.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const flag = (name) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : null;
};
const only = flag('--only');
const keep = process.argv.includes('--keep');

const UNFINISHED = 'Finish adding protection to your server';
const EXPRESS = '5.1.0';

// The routes every shape serves under /api, so each one is asked the same questions.
const esmRoutes = `const router = express.Router();
router.get('/read', (req, res) => res.json({ file: req.query.file }));
router.post('/echo', (req, res) => res.json({ received: req.body }));
`;
const esm = (body) => `import express from 'express';
const app = express();
${esmRoutes}${body}
app.listen(process.env.PORT);
`;
const cjs = (body) => `const express = require('express');
const app = express();
${esmRoutes}${body}
app.listen(process.env.PORT);
`;
const headers = `const securityHeaders = (req, res, next) => {
  res.set('X-Frame-Options', 'DENY');
  next();
};
`;

/**
 * `expect` is what setup must do with the shape:
 * - `wired`:    the guard is registered, the check passes, attacks are refused.
 * - `flagged`:  the guard is registered and screening, but something above it may answer unscreened, so
 *               the check must keep failing.
 * - `declined`: setup cannot place the guard safely; the server file must be left exactly as written.
 */
const shapes = [
  { name: 'express-parser-then-router', expect: 'wired', server: esm("app.use(express.json());\napp.use('/api', router);") },
  { name: 'express-parser-and-router-in-one-call', expect: 'wired', server: esm("app.use('/api', express.json(), router);") },
  { name: 'express-parser-and-router-in-one-call-multiline', expect: 'wired', server: esm("app.use(\n  '/api',\n  express.json({ limit: '1mb' }),\n  router,\n);") },
  { name: 'express-path-scoped-parser', expect: 'wired', server: esm("app.use('/api', express.json());\napp.use('/api', router);") },
  { name: 'express-middleware-before-parser-in-one-call', expect: 'wired', server: esm("const cors = () => (req, res, next) => next();\napp.use(cors(), express.json());\napp.use('/api', router);") },
  { name: 'express-headers-middleware-above-parser', expect: 'wired', server: esm(`${headers}app.use(securityHeaders);\napp.use(express.json());\napp.use('/api', router);`) },
  { name: 'express-commonjs', expect: 'wired', type: 'commonjs', server: cjs("app.use('/api', express.json(), router);") },
  {
    name: 'express-gate-that-answers-above-parser',
    expect: 'flagged',
    server: esm("const gate = (req, res, next) => {\n  if (req.path === '/blocked') return res.status(401).end();\n  next();\n};\napp.use(gate);\napp.use(express.json());\napp.use('/api', router);"),
  },
  { name: 'express-mount-path-in-a-variable', expect: 'declined', server: esm("const API = '/api';\napp.use(API, express.json(), router);") },
];

const freePort = () =>
  new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

/**
 * Run a command to completion without blocking this process: the API stand-in is served from here, so a
 * synchronous child would wait forever on a server that cannot answer while it waits.
 */
function command(file, args, options) {
  return new Promise((done) => {
    let output = '';
    const child = spawn(file, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('close', (status) => {
      clearTimeout(timer);
      done({ status, output });
    });
  });
}

async function waitUntilListening(port, child, log) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`the app exited (${child.exitCode}) before listening:\n${log()}`);
    try {
      await fetch(`http://127.0.0.1:${port}/api/read?file=ready`);
      return;
    } catch {
      await new Promise((tick) => setTimeout(tick, 150));
    }
  }
  throw new Error(`the app did not listen within 20s:\n${log()}`);
}

/** Start the app, put the same four requests through it, and stop it. */
async function probe(dir, env) {
  const port = await freePort();
  let output = '';
  const child = spawn(process.execPath, ['server.js'], { cwd: dir, env: { ...env, PORT: String(port) } });
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  try {
    await waitUntilListening(port, child, () => output);
    const base = `http://127.0.0.1:${port}/api`;
    const post = (body) => fetch(`${base}/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });

    const benign = await fetch(`${base}/read?file=notes.txt`);
    const benignBody = await benign.text();
    const benignPost = await post(JSON.stringify({ title: 'hello' }));
    const benignPostBody = await benignPost.text();
    const urlAttack = await fetch(`${base}/read?file=../../etc/passwd`);
    const bodyAttack = await post('{"__proto__":{"isAdmin":true}}');

    return {
      benign: benign.status,
      benignBody,
      benignPost: benignPost.status,
      benignPostBody,
      urlAttack: urlAttack.status,
      bodyAttack: bodyAttack.status,
      output: () => output,
    };
  } finally {
    child.kill();
  }
}

function assertStillAnApp(name, result) {
  assert.equal(result.benign, 200, `${name}: an ordinary GET must still be served\n${result.output()}`);
  assert.deepEqual(JSON.parse(result.benignBody), { file: 'notes.txt' }, `${name}: the ordinary GET must reach its handler`);
  assert.equal(result.benignPost, 200, `${name}: an ordinary POST must still be served\n${result.output()}`);
  assert.deepEqual(JSON.parse(result.benignPostBody), { received: { title: 'hello' } }, `${name}: the body parser must still feed the handler`);
}

async function runShape(shape, packed, scratch) {
  const dir = join(scratch, shape.name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: shape.name,
      private: true,
      type: shape.type ?? 'module',
      scripts: { start: 'node server.js' },
      dependencies: { express: EXPRESS, '@patchstack/connect': `file:${packed}` },
    }),
  );
  writeFileSync(join(dir, 'server.js'), shape.server);
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'pipe', timeout: 180_000, shell: process.platform === 'win32' });

  // The stand-in serves the package's own rule set as this site's live rules. The running guard replaces
  // what it was installed with by what the API returns, so a block below is a block by fetched rules.
  const { firewall } = JSON.parse(readFileSync(join(dir, 'node_modules/@patchstack/connect/dist/protect/templates/rules.json'), 'utf8'));
  const mock = await startMockApi({ firewall });
  try {
    // Setup and the running guard are both pointed at the stand-in, so neither reaches a real service.
    const env = {
      ...process.env,
      PATCHSTACK_ENDPOINT: mock.endpoint,
      PATCHSTACK_PULSE_RULES_URL: mock.endpoint.replace(/\/manifest$/, ''),
      NO_COLOR: '1',
    };
    const cli = join(dir, 'node_modules/@patchstack/connect/dist/cli.js');
    const run = (...args) => command(process.execPath, [cli, ...args], { cwd: dir, env });

    const setup = await run('setup');
    const setupOutput = setup.output;
    assert.equal(setup.status, 0, `${shape.name}: setup must exit 0\n${setupOutput}`);
    assert.ok(mock.requests.some((request) => request.method === 'POST' && request.url === '/monitor/pulse/manifest'), `${shape.name}: setup must have reported the packages`);

    const server = readFileSync(join(dir, 'server.js'), 'utf8');
    const check = await run('protect', '--check');
    const checkOutput = check.output;
    execFileSync(process.execPath, ['--check', join(dir, 'server.js')], { stdio: 'pipe' });
    const result = await probe(dir, env);
    assertStillAnApp(shape.name, result);
    assert.ok(
      shape.expect === 'declined' || mock.requests.some((request) => request.method === 'GET' && request.url === `/monitor/pulse/rules/${mock.uuid}`),
      `${shape.name}: the running guard must have fetched this site's rules\n${result.output()}`,
    );

    if (shape.expect === 'declined') {
      assert.equal(server, shape.server, `${shape.name}: a server setup cannot wire must be left exactly as written`);
      assert.ok(setupOutput.includes(UNFINISHED), `${shape.name}: setup must say the server still needs wiring\n${setupOutput}`);
      assert.equal(check.status, 1, `${shape.name}: the check must not report an unwired server as wired\n${checkOutput}`);
      return;
    }

    assert.ok(server.includes('patchstackMiddleware'), `${shape.name}: setup must register the guard\n${server}`);
    assert.equal(result.urlAttack, 403, `${shape.name}: a path traversal in the URL must be refused\n${result.output()}`);
    assert.equal(result.bodyAttack, 403, `${shape.name}: an attack in the JSON body must be refused — is the guard after the body parser?\n${result.output()}`);

    if (shape.expect === 'flagged') {
      assert.equal(check.status, 1, `${shape.name}: the check must keep failing while something above the guard can answer\n${checkOutput}`);
      return;
    }

    assert.ok(!setupOutput.includes(UNFINISHED), `${shape.name}: setup must not ask for the server to be wired by hand\n${setupOutput}`);
    assert.equal(check.status, 0, `${shape.name}: the check must agree the guard is wired\n${checkOutput}`);

    // A second run is what a person does when unsure the first one worked; it must change nothing.
    assert.equal((await run('setup')).status, 0, `${shape.name}: a second setup must exit 0`);
    assert.equal(readFileSync(join(dir, 'server.js'), 'utf8'), server, `${shape.name}: a second setup must not edit the server again`);
  } finally {
    await mock.close();
  }
}

/** Pack this checkout's build. The tarball is found on disk: lifecycle scripts may write to the same stdout. */
function packInto(destination) {
  mkdirSync(destination, { recursive: true });
  execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', destination], { cwd: root, stdio: 'pipe', shell: process.platform === 'win32' });
  const [file, ...others] = readdirSync(destination).filter((name) => name.endsWith('.tgz'));
  assert.ok(file && others.length === 0, `expected one tarball in ${destination}`);

  return join(destination, file);
}

const scratch = mkdtempSync(join(tmpdir(), 'ps-setup-consumers-'));
let failed = 0;
try {
  const tarball = flag('--tarball');
  const packed = tarball ? resolve(tarball) : packInto(join(scratch, 'packed'));
  const selected = shapes.filter((shape) => !only || shape.name === only);
  assert.ok(selected.length > 0, `no shape is named ${only}; known: ${shapes.map((shape) => shape.name).join(', ')}`);
  console.log(`setup consumers: ${selected.length} shape${selected.length === 1 ? '' : 's'} against ${packed}`);

  for (const shape of selected) {
    try {
      await runShape(shape, packed, scratch);
      console.log(`  ✓ ${shape.name} (${shape.expect})`);
    } catch (error) {
      failed++;
      console.log(`  ✗ ${shape.name} (${shape.expect})\n${String(error.message).replace(/^/gm, '      ')}`);
    }
  }
} finally {
  if (keep) console.log(`kept: ${scratch}`);
  else rmSync(scratch, { recursive: true, force: true });
}

if (failed > 0) {
  console.error(`setup consumers: ${failed} shape${failed === 1 ? '' : 's'} failed`);
  process.exit(1);
}
console.log('setup consumers: every shape ended as expected');
