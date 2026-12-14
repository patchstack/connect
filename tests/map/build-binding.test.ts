import { afterEach, describe, expect, it, vi } from 'vitest';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runMapDetailed } from '../../src/map-command.js';
import { postInputMap } from '../../src/client.js';
import { computeManifestChecksum } from '../../src/checksum.js';
import { buildWirePayload } from '../../src/normalize.js';
import { scanLockfile } from '../../src/parsers/index.js';
import type { Config } from '../../src/types.js';

/**
 * A map names the build it was made for: the checksum of the package list `scan` reports for the same
 * project, and when it was made. Both travel as headers, so the map document — whose content is its
 * identity — stays byte-identical across rebuilds of the same source.
 */

const projects: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function app(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-binding-'));
  projects.push(dir);
  cpSync(join(import.meta.dirname, '..', 'fixtures', 'chains', 'npm'), dir, { recursive: true });
  writeFileSync(join(dir, 'server.js'), [
    "const express = require('express');",
    "const debug = require('debug')('app');",
    'const app = express();',
    "app.get('/hello', (req, res) => { debug(req.query.name); res.send('hi'); });",
    'module.exports = app;',
  ].join('\n'));
  return dir;
}

function captureUploads() {
  const sent: Array<{ headers: Record<string, string>; body: unknown }> = [];
  vi.stubEnv('PATCHSTACK_PULSE_AUTH', 'synthetic-key');
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    sent.push({ headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ result: 'stored', revision: 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return sent;
}

const uploadFlags = (dir: string) => new Map<string, string | true>([
  ['dir', dir],
  ['upload', true],
  ['site-uuid', '47acf878-4892-4756-94d3-d7bc5ae4e46d'],
  ['endpoint', 'https://api.test/monitor/pulse/manifest'],
]);

describe('a map upload', () => {
  it('carries the checksum scan reports for the same package list', async () => {
    const dir = app();
    const sent = captureUploads();

    await runMapDetailed(uploadFlags(dir), { log: () => {} });

    const expected = computeManifestChecksum(buildWirePayload(await scanLockfile(dir)).payload.packages);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers['X-Patchstack-Manifest-Checksum']).toBe(expected);
  });

  it('says when the map was made', async () => {
    const dir = app();
    const sent = captureUploads();
    const before = Date.now();

    await runMapDetailed(uploadFlags(dir), { log: () => {} });

    const generatedAt = sent[0]!.headers['X-Patchstack-Map-Generated-At']!;
    expect(generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(generatedAt)).toBeGreaterThanOrEqual(before - 1);
    expect(Date.parse(generatedAt)).toBeLessThanOrEqual(Date.now());
  });

  it('keeps the document and its identity the same across rebuilds made at different times', async () => {
    const dir = app();
    const sent = captureUploads();

    const first = await runMapDetailed(uploadFlags(dir), { log: () => {}, declare: true });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await runMapDetailed(uploadFlags(dir), { log: () => {}, declare: true });

    expect(sent[0]!.headers['X-Patchstack-Map-Generated-At']).not.toBe(sent[1]!.headers['X-Patchstack-Map-Generated-At']);
    expect(first.buildId).toBeTruthy();
    expect(second.buildId).toBe(first.buildId);
    const stable = (body: unknown) => {
      const { coverage, ...rest } = body as { coverage: Record<string, unknown> };
      const { analysisMs: _a, rssBytes: _r, peakRssBytes: _p, ...stableCoverage } = coverage;
      return { ...rest, coverage: stableCoverage };
    };
    expect(stable(sent[1]!.body)).toEqual(stable(sent[0]!.body));
    expect(JSON.stringify(sent[0]!.body)).not.toContain('generatedAt');
    expect(JSON.stringify(sent[0]!.body)).not.toContain(sent[0]!.headers['X-Patchstack-Manifest-Checksum']!);
  });

  it('names a different build once the package list changes', async () => {
    const dir = app();
    const sent = captureUploads();

    await runMapDetailed(uploadFlags(dir), { log: () => {} });
    const lock = join(dir, 'package-lock.json');
    const parsed = JSON.parse((await import('node:fs')).readFileSync(lock, 'utf8'));
    parsed.packages['node_modules/ms'].version = '2.1.2';
    writeFileSync(lock, JSON.stringify(parsed));
    await runMapDetailed(uploadFlags(dir), { log: () => {} });

    expect(sent[1]!.headers['X-Patchstack-Manifest-Checksum']).toMatch(/^[0-9a-f]{12}$/);
    expect(sent[1]!.headers['X-Patchstack-Manifest-Checksum']).not.toBe(sent[0]!.headers['X-Patchstack-Manifest-Checksum']);
  });

  it('sends no checksum for a project without a lockfile', async () => {
    const dir = app();
    rmSync(join(dir, 'package-lock.json'));
    const sent = captureUploads();

    await runMapDetailed(uploadFlags(dir), { log: () => {} });

    expect(sent[0]!.headers).not.toHaveProperty('X-Patchstack-Manifest-Checksum');
    expect(sent[0]!.headers).toHaveProperty('X-Patchstack-Map-Generated-At');
  });
});

describe('postInputMap', () => {
  const config = {
    endpoint: 'https://api.test/monitor/pulse/manifest',
    siteUuid: '11111111-1111-4111-8111-111111111111',
    apiKey: null,
    pulseAuth: 'synthetic-key',
    timeoutMs: 5_000,
    environment: 'production',
  } as Config;

  it('refuses to put a malformed value in a header', async () => {
    const sent = captureUploads();

    await postInputMap(config, { version: 3, endpoints: [] }, null, {
      manifestChecksum: 'abc\r\nX-Evil: 1',
      generatedAt: 'yesterday',
    });

    expect(sent[0]!.headers).not.toHaveProperty('X-Patchstack-Manifest-Checksum');
    expect(sent[0]!.headers).not.toHaveProperty('X-Patchstack-Map-Generated-At');
    expect(sent[0]!.body).toEqual({ version: 3, endpoints: [] });
  });
});
