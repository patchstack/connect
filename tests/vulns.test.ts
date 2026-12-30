import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SITE = '00000000-0000-4000-8000-000000000001';
const FINDINGS = {
  site_uuid: SITE,
  package_summary: {
    total: 12, vulnerable: 1, outdated: 4, vulnerability_check_complete: true,
    priority_totals: { highly_exploitable: 0, exploitable: 2, no_impact: 0, build_tools_only: 0, total: 2 },
  },
  packages: [
    { name: 'axios', version: '0.21.0', priority: 'exploitable', vulnerabilities: 2, fixed_in: '0.30.0', without_fix: 0, mitigated: 0, build_tools_only: false },
  ],
  packages_total: 1,
};

const bin = path.resolve(__dirname, '../dist/cli.js');

type Answer = { status?: number; body?: unknown };
interface Seen {
  url: string;
  authorization: string | undefined;
}

async function vulns(
  answers: { state?: string; summary?: unknown; findings?: Answer } = {},
  apiKey = 'synthetic-secret-1',
): Promise<{ output: string; requests: Seen[] }> {
  const requests: Seen[] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? '';
    requests.push({ url, authorization: request.headers.authorization });
    const { status = 200, body = {} }: Answer = url.startsWith('/monitor/claim/preview')
      ? { body: { state: answers.state ?? 'owned-by-other', package_summary: answers.summary } }
      : url.endsWith('/pulse/token')
        ? { body: { access_token: 'synthetic-token', expires_in: 3600 } }
        : url.includes('/pulse/findings/')
          ? (answers.findings ?? { body: FINDINGS })
          : {};
    request.resume();
    request.on('end', () => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/monitor/pulse/manifest`;
  const project = mkdtempSync(path.join(tmpdir(), 'ps-vulns-'));
  writeFileSync(path.join(project, 'package.json'), '{"name":"app"}');
  writeFileSync(path.join(project, '.patchstackrc.json'), JSON.stringify({ siteUuid: SITE }));
  try {
    const output = await new Promise<string>((resolve) => {
      execFile(
        'node',
        [bin, 'vulns'],
        { cwd: project, env: { PATH: process.env.PATH, HOME: project, PATCHSTACK_ENDPOINT: endpoint, PATCHSTACK_API_KEY: apiKey } },
        (_error, stdout, stderr) => resolve(`${stdout}${stderr}`),
      );
    });
    return { output, requests };
  } finally {
    server.close();
    rmSync(project, { recursive: true, force: true });
  }
}

describe.skipIf(!existsSync(bin))('vulns on a connected project', () => {
  it('lists the counts, the packages and their fixes, read with the site key', async () => {
    const { output, requests } = await vulns();
    expect(output).toContain('⚠ 2 vulnerabilities in 1 package');
    expect(output).toContain('axios 0.21.0  Exploitable  2 vulnerabilities  update to 0.30.0');
    expect(output).toContain('4 packages are outdated');
    expect(output).toContain('Open your Patchstack dashboard');
    expect(requests).toContainEqual({ url: `/monitor/pulse/findings/${SITE}`, authorization: 'Bearer synthetic-token' });
  });

  it('asks for nothing more in a copy without the key, and says how to get one', async () => {
    const { output, requests } = await vulns({}, '');
    expect(output).toContain('This copy has no API key');
    expect(output).toContain('npx @patchstack/connect login');
    expect(requests.some(({ url }) => url.includes('/findings/'))).toBe(false);
  });

  it('still gives the dashboard link when the packages cannot be read', async () => {
    const { output } = await vulns({ findings: { status: 503 } });
    expect(output).toContain('could not handle the request right now');
    expect(output).toContain('Open your Patchstack dashboard');
    expect(output).not.toMatch(/no known vulnerabilities/i);
  });

  it('says the key was refused, not that nothing was found', async () => {
    const { output } = await vulns({ findings: { status: 403 } });
    expect(output).toContain("did not accept this project's API key");
  });

  it('lists the packages without counts when Patchstack sent no totals', async () => {
    const { output } = await vulns({ findings: { body: { ...FINDINGS, package_summary: { ...FINDINGS.package_summary, priority_totals: null } } } });
    expect(output).toContain('axios 0.21.0');
    expect(output).not.toMatch(/no known vulnerabilities|0 vulnerabilities/i);
  });

  it('says a package is vulnerable when it is counted but cannot be listed yet', async () => {
    const { output } = await vulns({
      findings: { body: { ...FINDINGS, package_summary: { ...FINDINGS.package_summary, priority_totals: null }, packages: [], packages_total: 0 } },
    });
    expect(output).toContain('⚠ 1 vulnerable package');
    expect(output).not.toMatch(/no known vulnerabilities|0 vulnerabilities/i);
  });

  it('leaves out a package whose name carries terminal control characters, and counts it', async () => {
    const [entry] = FINDINGS.packages;
    const { output } = await vulns({ findings: { body: { ...FINDINGS, packages: [entry, { ...entry, name: 'evil\u001B[2J' }], packages_total: 2 } } });
    expect(output).toContain('axios 0.21.0');
    expect(output).not.toContain('evil');
    expect(output).toContain('1 more in your dashboard');
  });
});

describe.skipIf(!existsSync(bin))('a fix vulns cannot print', () => {
  it('points at the dashboard instead of saying there is no fix', async () => {
    const [entry] = FINDINGS.packages;
    const { output } = await vulns({ findings: { body: { ...FINDINGS, packages: [{ ...entry, fixed_in: '1.0.0 || 2.0.0', without_fix: 0 }] } } });
    expect(output).toContain('see your dashboard for the fix');
    expect(output).not.toContain('no fix yet');
  });
});

describe.skipIf(!existsSync(bin))('vulns before the project is connected', () => {
  it('shows the dashboard counts and does not ask for package names', async () => {
    const { output, requests } = await vulns({
      state: 'claimable',
      summary: { ...FINDINGS.package_summary, severity: { high: 0, medium: 1, low: 0, unknown: 0 } },
    });
    expect(output).toContain('⚠ 2 vulnerabilities in 1 package');
    expect(output).not.toContain('axios');
    expect(requests.some(({ url }) => url.includes('/findings/'))).toBe(false);
  });
});
