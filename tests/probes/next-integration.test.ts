import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { bundleForNode, repoRoot, scratchDir } from './helpers.js';
import { unavailable } from './environments.js';

// `next start` with the Next.js preload, on a built Next.js app named by PS_TEST_NEXT_APP (its own
// `node_modules/next` and `.next`); skipped without one. A test rule on the internal-header filter, which
// every request passes through, blocks requests carrying a test header: the block happens inside
// Next.js, which would answer 500, and the seam answers 403 instead.
const app = process.env.PS_TEST_NEXT_APP;
const why = !app
  ? 'set PS_TEST_NEXT_APP to a built Next.js app'
  : !existsSync(join(app, '.next')) || !existsSync(join(app, 'node_modules', 'next'))
    ? 'PS_TEST_NEXT_APP has no .next build or node_modules/next'
    : unavailable('node-hook');

// `#2`: Next.js's CommonJS output first defines an export getter of the same name.
const rules = [
  {
    id: 'TEST-HEADER',
    kind: 'probe',
    probe: { package: 'next', versions: '>= 13.0.0', file: 'dist/server/lib/server-ipc/utils.js', function: 'filterInternalHeaders#2' },
    check: { on: 'arg:0.x-patchstack-test', type: 'present' },
    action: 'block',
    mode: 'block',
  },
];

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });

describe.skipIf(why !== null)(why ? `next start with the Next.js preload (skipped: ${why})` : 'next start with the Next.js preload', () => {
  let child: ChildProcess;
  let port: number;
  let status: string;
  let output = '';
  const scratch = scratchDir('next-start');

  beforeAll(async () => {
    const preload = await bundleForNode(join(repoRoot, 'tests', 'probes', 'next-preload.ts'), 'next-preload');
    port = await freePort();
    status = join(scratch.dir, 'status.json');
    child = spawn(process.execPath, ['--import', preload, join(app!, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-p', String(port), '-H', '127.0.0.1'], {
      cwd: app,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', PS_TEST_RULES: JSON.stringify(rules), PS_TEST_STATUS: status },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout!.on('data', (c) => (output += c));
    child.stderr!.on('data', (c) => (output += c));
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      try {
        await fetch(`http://127.0.0.1:${port}/`);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    throw new Error(`next start did not answer: ${output.slice(-2000)}`);
  }, 90_000);

  afterAll(() => {
    // By PID: only the server this test started.
    if (child?.pid) child.kill('SIGTERM');
    scratch.remove();
  });

  it('serves pages and routes, and answers 403 where a probe blocks', async () => {
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
    const blocked = await fetch(`http://127.0.0.1:${port}/`, { headers: { 'x-patchstack-test': '1' } });
    expect(blocked.status).toBe(403);
    expect(await blocked.text()).toContain('blocked by Patchstack');
    // The server goes on serving.
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    const seen = JSON.parse(readFileSync(status, 'utf8'));
    expect(seen.events.at(-1)).toMatchObject({ ruleId: 'TEST-HEADER', blocked: true, request: { method: 'GET', path: '/' } });
    expect(seen.status.rules[0].probes).toBeGreaterThan(0);
    // The profile instruments the server, not all of Next.js.
    expect(seen.status.probes).toBeGreaterThan(1000);
    expect(seen.status.probes).toBeLessThan(40_000);
  }, 60_000);
});
