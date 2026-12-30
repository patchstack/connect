import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CREATED_NEXT_CONFIG, createdNextConfigText, probeChecks, unwireProbes, wireProbes } from '../../src/protect/install/probes.js';
import { probeVerifyOutcome, verifyProbes, formatProbeVerify } from '../../src/probes/verify.js';
import { instrumentOnDisk } from '../../src/probes/disk.js';

// A Next.js app with no next.config: protect writes one that wraps an empty config, so the build adds
// probes to the packages it bundles into the server, as it does where the app has its own config.
function app(files: Record<string, string>, deps: Record<string, string>, scripts: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ps-next-config-'));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: deps, scripts }, null, 2) + '\n');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  return dir;
}
const read = (dir: string, file: string) => readFileSync(path.join(dir, file), 'utf8');
const build = (dir: string) => JSON.parse(read(dir, 'package.json')).scripts.build as string;
const PAGE = { 'app/page.tsx': 'export default function Page() { return null; }\n' };
const CHECK = 'the Next.js build adds probes to the packages it bundles';

describe('a Next.js app with no next.config', () => {
  it('gets next.config.mjs with the wrapper, and the step before the build', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = app(PAGE, { next: '16.0.0' }, { build: 'next build', start: 'next start' });
    try {
      expect(wireProbes(dir, 'nextjs').changed).toContain(CREATED_NEXT_CONFIG);
      expect(read(dir, CREATED_NEXT_CONFIG)).toBe(createdNextConfigText(false));
      expect(build(dir)).toMatch(/^patchstack-connect probes instrument --include "[^"]*" --best-effort && next build$/);
      expect(probeChecks(dir, false).some((c) => c.label === CHECK)).toBe(false);
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('turns on instrumentationHook before Next.js 15', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = app(PAGE, { next: '14.2.0' }, { build: 'next build' });
    try {
      wireProbes(dir, 'nextjs');
      expect(read(dir, CREATED_NEXT_CONFIG)).toContain('withPatchstackProbes({ experimental: { instrumentationHook: true } })');
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('moves over from the step after the build when protect runs again', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const old = 'patchstack-connect probes restore --best-effort && next build && patchstack-connect probes instrument --include "profile:advisories,profile:next-externals" --best-effort';
    const dir = app(PAGE, { next: '16.0.0' }, { build: old });
    try {
      expect(probeChecks(dir, false).find((c) => c.label === CHECK)).toMatchObject({ ok: false, deploy: true });
      wireProbes(dir, 'nextjs');
      expect(existsSync(path.join(dir, CREATED_NEXT_CONFIG))).toBe(true);
      expect(build(dir)).toMatch(/^patchstack-connect probes instrument --include "[^"]*" --best-effort && next build$/);
      expect(probeChecks(dir, false).some((c) => c.label === CHECK)).toBe(false);
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the step after the build under a Turbopack that takes no rules, and says the bundle carries no probes', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = app(PAGE, { next: '15.0.0' }, { build: 'next build --turbopack' });
    try {
      wireProbes(dir, 'nextjs');
      expect(existsSync(path.join(dir, CREATED_NEXT_CONFIG))).toBe(false);
      expect(build(dir)).toMatch(/next build --turbopack && patchstack-connect probes instrument/);
      expect(probeChecks(dir, false).find((c) => c.label === CHECK)).toMatchObject({ ok: false, deploy: true, hint: expect.stringContaining('webpack or Next.js 16') });
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('protect --remove deletes the config it wrote, and keeps one edited since', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = app(PAGE, { next: '16.0.0' }, { build: 'next build' });
    const edited = app(PAGE, { next: '16.0.0' }, { build: 'next build' });
    try {
      wireProbes(dir, 'nextjs');
      expect(unwireProbes(dir).changed).toContain(CREATED_NEXT_CONFIG);
      expect(existsSync(path.join(dir, CREATED_NEXT_CONFIG))).toBe(false);
      expect(build(dir)).toBe('next build');
      wireProbes(edited, 'nextjs');
      writeFileSync(path.join(edited, CREATED_NEXT_CONFIG), read(edited, CREATED_NEXT_CONFIG).replace('({})', '({ output: "standalone" })'));
      unwireProbes(edited);
      expect(read(edited, CREATED_NEXT_CONFIG)).not.toContain('withPatchstackProbes');
      expect(read(edited, CREATED_NEXT_CONFIG)).toContain('export default { output: "standalone" };');
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
      rmSync(edited, { recursive: true, force: true });
    }
  });
});

describe('probes verify on a Next.js app\'s node_modules', () => {
  it('fails where the .next server build carries no probes, its canary minified', async () => {
    const dir = app({
      'node_modules/lodash/package.json': '{"name":"lodash","version":"4.17.21"}\n',
      'node_modules/lodash/index.js': 'module.exports = function merge(a, b) { return Object.assign(a, b); };\n',
      // The server build as a minifier leaves it: the canary inlined under another name, with no probe.
      '.next/server/chunks/869.js': 'exports.id=869;exports.modules={12:(a,b)=>{let y=function(a){let b=String(a);return b.split("").reverse().join("")};b.patchstackProbeCanary=y}};\n',
    }, { next: '16.0.0' }, { build: 'next build' });
    try {
      await instrumentOnDisk(path.join(dir, 'node_modules'), { include: '*' });
      const report = verifyProbes(path.join(dir, 'node_modules'));
      expect(report.packages.has('lodash')).toBe(true);
      expect(report.nextBuildWithoutProbes).toBe(true);
      expect(probeVerifyOutcome(report)).toBe('failed');
      expect(formatProbeVerify(report).join('\n')).toContain('.next server build carries no probes');
      rmSync(path.join(dir, '.next'), { recursive: true });
      expect(verifyProbes(path.join(dir, 'node_modules')).nextBuildWithoutProbes).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
