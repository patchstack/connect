import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const register = resolve('dist/register.js');
const siteUuid = '11111111-1111-4111-8111-111111111111';

describe.skipIf(!existsSync(register))('built Node preload', () => {
  function start(apiKey?: string, app = `
    const status = protection.synchronization;
    console.log(JSON.stringify({ siteUuid: status.siteUuid, rules: status.rules.request, origin: status.source.origin }));
  `) {
    const cwd = mkdtempSync(join(tmpdir(), 'ps-register-'));
    try {
      const mockService = `data:text/javascript,${encodeURIComponent(`
        const fetch = globalThis.fetch;
        globalThis.fetch = async (url, init) => {
          if (new URL(url).hostname === '127.0.0.1') return fetch(url, init);
          if (new URL(url).pathname.endsWith('/token')) {
            return Response.json({ access_token: 'synthetic-token' });
          }
          if (new URL(url).pathname === '/monitor/pulse/rules/${siteUuid}'
              && new Headers(init?.headers).get('authorization') === 'Bearer synthetic-token') {
            globalThis.fixtureRulesLoaded = true;
            return Response.json({ firewall: [{
              id: 'fixture-rule',
              rule_v2: [{ parameter: 'post.label', match: { type: 'equals', value: 'fixture-block' } }]
            }, {
              id: 'fixture-mask',
              phase: 'response',
              action: 'redact',
              rule_v2: [{ parameter: 'response.header.x-fixture', match: { type: 'regex', value: '/fixture-value/' } }]
            }], whitelists: [], whitelist_keys: {} });
          }
          throw new Error('Unexpected service request');
        };
      `)}`;
      const entry = pathToFileURL(register).href;
      return spawnSync(process.execPath, ['--input-type=module', '--eval', `
        if (!globalThis.fixtureRulesLoaded && ${apiKey !== undefined}) throw new Error('Rules were not loaded before the app started');
        const { protection, expressProtection } = await import(${JSON.stringify(entry)});
        ${app}
      `], {
        cwd,
        env: {
          ...process.env,
          NODE_OPTIONS: `--import=${mockService} --import=${entry}`,
          PATCHSTACK_SITE_UUID: siteUuid,
          PATCHSTACK_API_KEY: apiKey,
          PATCHSTACK_PULSE_RULES_URL: 'https://rules.example.test/monitor/pulse',
          PATCHSTACK_MODE: 'block',
          PATCHSTACK_EGRESS: '0',
          PATCHSTACK_DEPLOYMENT_FILE: undefined,
        },
        encoding: 'utf8',
        timeout: 10_000,
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  it('fetches the configured site policy before the app starts', () => {
    const child = start('synthetic-key-1');
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ siteUuid, rules: 1, origin: 'api' });
  });

  it('screens parsed requests and responses through an Express middleware mount', () => {
    const child = start('synthetic-key-1', `
      const { default: express } = await import(${JSON.stringify(pathToFileURL(require.resolve('express')).href)});
      const app = express();
      app.use(express.json());
      app.use(expressProtection);
      app.post('/', (req, res) => res.set('X-Fixture', 'fixture-value').json({ label: req.body.label }));
      const server = app.listen(0, '127.0.0.1');
      await new Promise((resolve, reject) => {
        server.once('listening', resolve).once('error', reject);
      });
      try {
        const post = (label) => fetch('http://127.0.0.1:' + server.address().port, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }),
        });
        const blocked = await post('fixture-block');
        const allowed = await post('fixture-allow');
        console.log(JSON.stringify([blocked.status, allowed.status, await allowed.json(), allowed.headers.get('X-Fixture')]));
      } finally {
        server.close();
        await protection.stop();
      }
    `);
    expect(child.status, child.stderr).toBe(0);
    const result = JSON.parse(child.stdout.trim().split('\n').at(-1)!);
    expect(result.slice(0, 3)).toEqual([403, 200, { label: 'fixture-allow' }]);
    expect(result[3]).toEqual(expect.any(String));
    expect(result[3]).not.toContain('fixture-value');
  });

  it('screens no request through the preload alone: only a mounted adapter does', () => {
    const child = start('synthetic-key-1', `
      const { default: express } = await import(${JSON.stringify(pathToFileURL(require.resolve('express')).href)});
      const app = express();
      app.use(express.json());
      app.post('/', (req, res) => res.json({ label: req.body.label }));
      const server = app.listen(0, '127.0.0.1');
      await new Promise((resolve, reject) => {
        server.once('listening', resolve).once('error', reject);
      });
      try {
        const sent = await fetch('http://127.0.0.1:' + server.address().port, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label: 'fixture-block' }),
        });
        console.log(JSON.stringify([sent.status, protection.synchronization.rules.request]));
      } finally {
        server.close();
        await protection.stop();
      }
    `);
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout.trim().split('\n').at(-1)!)).toEqual([200, 1]);
  });

  // AGENT-INSTALL.md's file-only route for a Node server: the start script and the mount, as written there.
  it('screens requests through the documented file-only route for a Node server', () => {
    const doc = readFileSync(resolve('AGENT-INSTALL.md'), 'utf8').split('### File edits only: a Node server started with the preload')[1]!.split('\n## ')[0]!;
    const version = (JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version: string }).version;
    expect(doc).toContain(`\`"@patchstack/connect": "^${version}"\``);
    expect(doc).toContain('`"start": "node --import @patchstack/connect/register server.js"`');
    const snippet = /```js\n([\s\S]*?)```/.exec(doc)![1]!.replace(/^ {3}/gm, '');
    const imported = snippet.split('\n').find((line) => line.startsWith('import '))!;
    expect(imported).toBe("import { expressProtection } from '@patchstack/connect/register';");
    const mount = snippet.split('\n').find((line) => line.startsWith('app.use('))!;
    const child = start('synthetic-key-1', `
      const { default: express } = await import(${JSON.stringify(pathToFileURL(require.resolve('express')).href)});
      const app = express();
      app.use(express.json());
      ${mount}
      app.post('/', (req, res) => res.json({ label: req.body.label }));
      const server = app.listen(0, '127.0.0.1');
      await new Promise((resolve, reject) => {
        server.once('listening', resolve).once('error', reject);
      });
      try {
        const post = (label) => fetch('http://127.0.0.1:' + server.address().port, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }),
        });
        console.log(JSON.stringify([(await post('fixture-block')).status, (await post('fixture-allow')).status]));
      } finally {
        server.close();
        await protection.stop();
      }
    `);
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout.trim().split('\n').at(-1)!)).toEqual([403, 200]);
  });

  it('starts the app unguarded, with one line in the log, where a secret is missing', () => {
    const child = start(undefined, `
      const { default: express } = await import(${JSON.stringify(pathToFileURL(require.resolve('express')).href)});
      const app = express();
      app.use(express.json());
      app.use(expressProtection);
      app.post('/', (req, res) => res.json({ label: req.body.label }));
      const server = app.listen(0, '127.0.0.1');
      await new Promise((resolve, reject) => {
        server.once('listening', resolve).once('error', reject);
      });
      try {
        const sent = await fetch('http://127.0.0.1:' + server.address().port, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label: 'fixture-block' }),
        });
        console.log(JSON.stringify([sent.status, await sent.json(), globalThis.fixtureRulesLoaded === true]));
      } finally {
        server.close();
        await protection.stop();
      }
    `);
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout.trim().split('\n').at(-1)!)).toEqual([200, { label: 'fixture-block' }, false]);
    expect(child.stderr).toContain('[patchstack] the preload needs a valid PATCHSTACK_API_KEY in the environment: the app starts without Patchstack protection.');
  });
});
