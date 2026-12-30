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
  const report = `
    const status = protection.synchronization;
    console.log(JSON.stringify({ siteUuid: status.siteUuid, rules: status.rules.request, origin: status.source.origin }));
  `;
  function start(apiKey?: string, app = report, site: string | undefined = siteUuid) {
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
        if (!globalThis.fixtureRulesLoaded && ${Boolean(apiKey?.trim())}) throw new Error('Rules were not loaded before the app started');
        const { protection, expressProtection } = await import(${JSON.stringify(entry)});
        ${app}
      `], {
        cwd,
        env: {
          ...process.env,
          NODE_OPTIONS: `--import=${mockService} --import=${entry}`,
          PATCHSTACK_SITE_UUID: site,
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
    expect(doc).toContain('`"@patchstack/connect": "latest"`');
    expect(doc).not.toMatch(/"@patchstack\/connect": "\^?\d/);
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
    expect(child.stderr).toContain('[patchstack] the preload needs PATCHSTACK_API_KEY in the environment: the app starts without Patchstack protection.');
  });

  // Whitespace around a value (a newline pasted with a secret) is not part of it.
  it('reads a site ID and key with whitespace around them', () => {
    const child = start('synthetic-key-1\n', report, ` ${siteUuid}\n`);
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ siteUuid, rules: 1, origin: 'api' });
  });

  // Only a value that is not there starts the app unguarded; one that is there and wrong stops it, as before.
  it.each([
    ['a quoted key', '"synthetic-key-1"', siteUuid, 'PATCHSTACK_API_KEY is set but is not a valid API key'],
    ['a site ID with a stray character', 'synthetic-key-1', `${siteUuid}'`, 'PATCHSTACK_SITE_UUID is set but is not a valid site ID'],
  ])('stops the app on %s', (_label, key, site, message) => {
    const child = start(key, report, site);
    expect(child.status).not.toBe(0);
    expect(child.stderr).toContain(message);
  });

  it('starts the app unguarded where a secret is set empty', () => {
    const child = start('  ', `
      console.log(JSON.stringify(protection.synchronization.rules.request));
      await protection.stop();
    `);
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout.trim().split('\n').at(-1)!)).toBe(0);
    expect(child.stderr).toContain('[patchstack] the preload needs PATCHSTACK_API_KEY in the environment: the app starts without Patchstack protection.');
  });
});
