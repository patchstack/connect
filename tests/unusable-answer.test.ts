import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { fetchClaimPreview, postPackageRemoved } from '../src/client.js';
import type { Config } from '../src/types.js';

const SITE = '556d8930-ae4d-4bf2-bee8-3bc53c096876';
const bin = path.resolve(__dirname, '../dist/cli.js');
const UNUSABLE = 'Patchstack answered, but not in a way this version of Connect understands. Try again later or update Connect.';

const config = { siteUuid: SITE, endpoint: 'https://api.patchstack.com/monitor/pulse/manifest', timeoutMs: 5_000 } as Config;

describe('an answer that cannot be used', () => {
  it('keeps its status on the claim preview, which has none when nothing answered', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html></html>')));
    expect(await fetchClaimPreview(config)).toEqual({ state: 'unknown', summary: null, status: 200 });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    expect((await fetchClaimPreview(config)).status).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it('is not reported as a network failure when the package is removed', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html></html>')));
    expect(await postPackageRemoved(config)).toEqual({ result: 'failed', message: UNUSABLE });
    vi.unstubAllGlobals();
  });
});

describe.skipIf(!existsSync(bin))('commands against a server that answers with a web page', () => {
  let server: Server;
  let endpoint: string;
  let dir: string;

  beforeAll(async () => {
    server = createServer((_request, response) => response.end('<html></html>'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/monitor/pulse/manifest`;
    dir = mkdtempSync(path.join(tmpdir(), 'ps-unusable-'));
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'probe', version: '1.0.0' }));
    writeFileSync(path.join(dir, '.patchstackrc.json'), JSON.stringify({ siteUuid: SITE }));
  });

  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (command: string) =>
    new Promise<string>((resolve) => {
      execFile('node', [bin, command], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, PATCHSTACK_ENDPOINT: endpoint } }, (_error, stdout, stderr) =>
        resolve(`${stdout}${stderr}`),
      );
    });

  it.each(['next', 'vulns', 'status'])('%s says Patchstack answered', async (command) => {
    const output = await run(command);
    expect(output).toContain(UNUSABLE);
    expect(output).not.toMatch(/could not reach|unreachable/i);
  });
});
