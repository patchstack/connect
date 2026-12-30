import { spawnSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agentEnv, makeAgentHome } from '../field-test/agent.mjs';
import { assertGatewayReached, goesDirect, startGateway } from '../field-test/gateway.mjs';
import { startMockApi } from '../field-test/mock-api.mjs';

const nodeUsesProxy = process.allowedNodeEnvironmentFlags.has('--use-env-proxy');

describe('the mock at the service address', () => {
  let mock: Awaited<ReturnType<typeof startMockApi>>;
  let gateway: Awaited<ReturnType<typeof startGateway>>;
  beforeEach(async () => { mock = await startMockApi(); gateway = await startGateway(mock, {}); });
  afterEach(async () => { await gateway.close(); await mock.close(); });

  it.runIf(nodeUsesProxy)('answers a Node process that uses the service address', async () => {
    const env = agentEnv(gateway.env);
    await assertGatewayReached(env, mock);
    expect(mock.requests).toEqual([]);

    const child = spawn('node', ['-e', `fetch(${JSON.stringify(gateway.endpoint)}, { method: 'POST', body: '{}' }).then((r) => r.json()).then((b) => console.log(b.uuid))`], { env });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    await new Promise((done) => child.on('close', done));
    expect(out.trim()).toBe(mock.uuid);
    expect(mock.requests).toMatchObject([{ method: 'POST', url: '/monitor/pulse/manifest' }]);
  });

  it('stops the run when the agent would not reach the mock', async () => {
    // A dead proxy stands in for any environment that does not lead to the mock; nothing leaves the machine.
    const env = agentEnv({ ...gateway.env, HTTPS_PROXY: 'http://127.0.0.1:1', https_proxy: 'http://127.0.0.1:1' });
    await expect(assertGatewayReached(env, mock)).rejects.toThrow(nodeUsesProxy ? /do not reach the mock/ : /needs Node/);
  });
});

it('sends the hosts NO_PROXY names direct', () => {
  expect(goesDirect('registry.npmjs.org', 'localhost, registry.npmjs.org')).toBe(true);
  expect(goesDirect('a.example.com', '.example.com')).toBe(true);
  expect(goesDirect('a.example.com', '*.example.com')).toBe(true);
  expect(goesDirect('badexample.com', 'example.com')).toBe(false);
  expect(goesDirect('example.com', '')).toBe(false);
});

describe("the agent's environment", () => {
  const added = { HOST_TOOL_USER: 'someone', HOST_USER_EMAIL: 'someone@example.com', ANTHROPIC_API_KEY: 'synthetic', WRAPPER_TOKEN: 'synthetic' };
  beforeEach(() => { Object.assign(process.env, added); });
  afterEach(() => { for (const name of Object.keys(added)) delete process.env[name]; });

  it('carries the sign-in and the variables asked for, and nothing else about the host', () => {
    const env = agentEnv({ HOME: '/home/agent' }, ['WRAPPER_TOKEN']);
    expect(env).toMatchObject({ PATH: process.env.PATH, HOME: '/home/agent', ANTHROPIC_API_KEY: 'synthetic', WRAPPER_TOKEN: 'synthetic' });
    expect(env).not.toHaveProperty('HOST_TOOL_USER');
    expect(env).not.toHaveProperty('HOST_USER_EMAIL');
  });

  it('has a home without shell startup files, and removing it leaves the real one alone', () => {
    const real = mkdtempSync(path.join(tmpdir(), 'real-home-'));
    let home = '';
    try {
      for (const file of ['.bashrc', '.zshenv', '.zshrc', '.profile', '.gitconfig']) writeFileSync(path.join(real, file), 'export HOST_USER_EMAIL=someone@example.com\n');
      mkdirSync(path.join(real, '.npm/_npx'), { recursive: true });
      mkdirSync(path.join(real, '.agent'));
      writeFileSync(path.join(real, '.agent/session'), 'signed in');

      home = makeAgentHome(real);
      expect(readFileSync(path.join(home, '.agent/session'), 'utf8')).toBe('signed in');
      for (const file of ['.bashrc', '.zshenv', '.zshrc', '.profile', '.gitconfig', '.npm']) expect(existsSync(path.join(home, file))).toBe(false);
      const shell = spawnSync('bash', ['-lic', 'echo "[$HOST_USER_EMAIL]"'], { env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8' });
      expect(shell.stdout).toContain('[]');

      rmSync(home, { recursive: true, force: true });
      expect(lstatSync(path.join(real, '.agent/session')).isFile()).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(real, { recursive: true, force: true });
    }
  });
});
