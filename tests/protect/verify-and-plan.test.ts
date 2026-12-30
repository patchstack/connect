import { describe, expect, it, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProtect, runVerify } from '../../src/protect/install/index.js';

// For a stack no adapter matches, `protect` scaffolds a generic guard + prints a wiring plan
// (never silently skips), and `protect --check` (runVerify) drives the wire-then-verify loop.

function genericApp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ps-generic-'));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { express: '^4.19.0' } }));
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src/server.ts'), 'export const app = {};\n');
  return dir;
}

describe('generic scaffold + wiring plan (unmatched stack)', () => {
  let dir: string;
  beforeEach(() => {
    dir = genericApp();
    return () => rmSync(dir, { recursive: true, force: true });
  });

  it('scaffolds a generic guard + returns a plan instead of silently skipping', () => {
    const res: any = runProtect(dir);
    expect(res.status).toBe('scaffolded');
    expect(res.adapter).toBe('generic');
    expect(res.changed).toContain('src/patchstack/guard.ts');
    expect(existsSync(path.join(dir, 'src/patchstack/guard.ts'))).toBe(true);
    expect(res.plan).toContain('protectFetch'); // wiring instructions
    expect(res.plan).toContain('src/server.ts'); // detected entry
    expect(res.plan).toContain('Express detected');
    expect(res.plan).toContain('--check');
  });

  it('reports NOT wired until the guard is imported into a server entry, then wired', () => {
    runProtect(dir);
    let report: any = runVerify(dir);
    expect(report.stack).toBe('generic');
    expect(report.wired).toBe(false);
    expect(report.checks.find((c: any) => c.label.includes('scaffolded')).ok).toBe(true);
    expect(report.checks.find((c: any) => c.label.includes('imported')).ok).toBe(false);

    // Simulate the agent wiring it into the entry point.
    writeFileSync(
      path.join(dir, 'src/server.ts'),
      'import { protectFetch } from "./patchstack/guard";\nexport default { fetch: protectFetch(() => new Response("ok")) };\n',
    );
    report = runVerify(dir);
    expect(report.wired).toBe(true);
  });
});

// A queue worker takes no HTTP requests: there is no request path for the guard, so the check says so and
// passes, rather than asking for wiring that has nowhere to go.
describe('a project with no HTTP server', () => {
  function worker(source: string, extra: Record<string, string> = {}): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'ps-worker-'));
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'jobs', type: 'module', scripts: { start: 'node worker.js' }, dependencies: { bullmq: '^5.0.0', lodash: '^4.17.21' } }));
    writeFileSync(path.join(dir, 'worker.js'), source);
    for (const [file, text] of Object.entries(extra)) writeFileSync(path.join(dir, file), text);
    return dir;
  }
  const JOB = "import { Worker } from 'bullmq';\nimport _ from 'lodash';\nnew Worker('names', async (job) => _.capitalize(job.data.q));\n";

  it('says there is no server to guard, and passes the check with the guard lines', () => {
    const dir = worker(JOB);
    try {
      const res: any = runProtect(dir);
      expect(res.status).toBe('scaffolded');
      expect(res.plan).toMatch(/no HTTP server was found.*outside a request a probe rule reports and cannot block/s);
      const report: any = runVerify(dir);
      expect(report.wired).toBe(true);
      expect(report.verdict).toBe('no HTTP server to guard — nothing to wire');
      expect(report.checks.find((c: any) => c.label === 'no HTTP server found')).toMatchObject({ ok: true, info: true });
      expect(report.checks.some((c: any) => c.label.includes('imported and called'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still asks for the guard where a file serves or exports a request handler', () => {
    for (const extra of [
      { 'api.js': "import http from 'node:http';\nhttp.createServer(() => {}).listen(3000);\n" },
      { 'handler.js': 'export const handler = async (event) => ({ statusCode: 200 });\n' },
    ]) {
      const dir = worker(JOB, extra);
      try {
        runProtect(dir);
        const report: any = runVerify(dir);
        expect(report.wired).toBe(false);
        expect(report.checks.find((c: any) => c.label.includes('imported and called')).ok).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
