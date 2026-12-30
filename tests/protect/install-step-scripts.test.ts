import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { probeChecks, wireInstrumentScript } from '../../src/protect/install/probes.js';

function app(scripts: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ps-probes-step-scripts-'));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: { '@patchstack/connect': '1' }, scripts }, null, 2) + '\n');
  return dir;
}
const scriptsOf = (dir: string) => JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts;

describe('the scripts a probes instrument step counts in', () => {
  it('a step in a script the package manager never runs sets nothing up, for wiring and for --check', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = app({ build: 'tsc', 'probes:manual': 'patchstack-connect probes instrument' });
    try {
      expect(probeChecks(dir, false)[0]!.label).toBe('dormant probes are optional and not set up');
      expect(wireInstrumentScript(dir, null).changed).toEqual(['package.json']);
      expect(scriptsOf(dir).build).toBe('patchstack-connect probes restore --best-effort && tsc && patchstack-connect probes instrument --best-effort');
      expect(scriptsOf(dir)['probes:manual']).toBe('patchstack-connect probes instrument');
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a postinstall step this installer wrote moves to the build once there is a build script; one written by hand stays', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const written = app({ postinstall: 'prisma generate && (patchstack-connect probes instrument --best-effort || echo "patchstack-connect not installed: dependencies not instrumented")', build: 'tsc' });
    const byHand = app({ postinstall: 'patchstack-connect probes instrument --include lib', build: 'tsc' });
    try {
      expect(wireInstrumentScript(written, null).changed).toEqual(['package.json']);
      expect(scriptsOf(written)).toEqual({ postinstall: 'prisma generate', build: 'patchstack-connect probes restore --best-effort && tsc && patchstack-connect probes instrument --best-effort' });
      expect(wireInstrumentScript(written, null).changed).toEqual([]);
      wireInstrumentScript(byHand, null);
      expect(scriptsOf(byHand)).toEqual({ postinstall: 'patchstack-connect probes instrument --include lib', build: 'tsc' });
    } finally {
      log.mockRestore();
      rmSync(written, { recursive: true, force: true });
      rmSync(byHand, { recursive: true, force: true });
    }
  });

  it('the load-time hooks count only in the start script', () => {
    const hooks = 'node --import @patchstack/connect/probes/register server.js';
    const dev = app({ dev: hooks });
    const start = app({ start: hooks });
    try {
      expect(probeChecks(dev, false)[0]!.label).toBe('dormant probes are optional and not set up');
      expect(probeChecks(start, false)[0]!.label).not.toBe('dormant probes are optional and not set up');
    } finally {
      rmSync(dev, { recursive: true, force: true });
      rmSync(start, { recursive: true, force: true });
    }
  });
});
