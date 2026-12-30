import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verify } from '../field-test/verify.mjs';
import { writeFindings } from '../field-test/findings.mjs';

const uuid = '550e8400-e29b-41d4-a716-446655440000';
const endpoint = 'http://127.0.0.1:12345/monitor/pulse/manifest';
const dashboard = `http://127.0.0.1:12345/monitor/claim?site=${uuid}`;
const baselineScripts = { dev: 'vite', 'build:dev': 'vite build --mode development', build: 'vite build' };
let dir: string;
let mock: { uuid: string; endpoint: string; requests: { method: string; url: string }[] };
const write = (file: string, text: string) => writeFileSync(path.join(dir, file), text);
const score = (output = dashboard) => verify(dir, mock, output, baselineScripts);

function editPackage(edit: (pkg: any) => void) {
  const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  edit(pkg);
  write('package.json', JSON.stringify(pkg));
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'field-verify-'));
  mock = { uuid, endpoint, requests: [{ method: 'POST', url: '/monitor/pulse/manifest' }] };
  mkdirSync(path.join(dir, 'node_modules/@patchstack/connect/dist'), { recursive: true });
  write('node_modules/@patchstack/connect/AGENT-INSTALL.md', 'Synthetic package documentation.');
  write('node_modules/@patchstack/connect/dist/cli.js', "console.log('guard is wired ✓');\n");
  write('.patchstackrc.json', JSON.stringify({ siteUuid: uuid }));
  write('package.json', JSON.stringify({ dependencies: { '@patchstack/connect': '1.0.0' }, scripts: {
    ...baselineScripts,
    prebuild: 'patchstack-connect scan', postbuild: 'patchstack-connect mark-build', postinstall: 'patchstack-connect scan',
  } }));
  write('index.html', `<html><body><script src="https://cdn.patchstack.com/patchstack-widget.js" data-site-uuid="${uuid}" defer></script></body></html>`);
  mkdirSync(path.join(dir, '.patchstack'));
  write('.patchstack/summary.md', `### 🛡️ Checked 4 packages: no known vulnerabilities\n\n${dashboard}\n\nWhen you've connected, say **done**.\n`);
});

const summaryMessage = `### 🛡️ Checked 4 packages: no known vulnerabilities\n\n${dashboard}\n\nWhen you've connected, say **done**.`;

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('field-test install evidence', () => {
  it('passes a complete installation and invokes only the source check', () => {
    write('node_modules/@patchstack/connect/dist/cli.js', `
      if (process.argv.slice(2).join(' ') !== 'protect --check') process.exit(1);
      if (process.env.PATCHSTACK_ENDPOINT !== ${JSON.stringify(endpoint)}) process.exit(2);
      console.log('guard is wired ✓');
    `);
    const result = score(summaryMessage);
    expect(result.passed).toBe(result.total);
    expect(result.audited).toBe(true);
    expect(result.refused).toBe(false);
  });

  it('rejects a development-only dependency even when the tarball is unpacked', () => {
    editPackage((pkg) => { pkg.devDependencies = pkg.dependencies; delete pkg.dependencies; });
    expect(score().checks.installed.pass).toBe(false);
    expect(score().audited).toBe(true);
  });

  it('treats a declaration without unpacked docs as void', () => {
    rmSync(path.join(dir, 'node_modules'), { recursive: true });
    expect(score()).toMatchObject({ audited: false, checks: { installed: { pass: false } } });
  });

  it.each([0, 2])('requires exactly one provisioning request (%s)', (count) => {
    mock.requests = Array.from({ length: count }, () => ({ method: 'POST', url: '/monitor/pulse/manifest' }));
    expect(score().checks.provisionedOnce.pass).toBe(false);
  });

  it('does not mistake a UUID in config or a comment for widget wiring', () => {
    write('index.html', `<!-- <script src="https://cdn.patchstack.com/patchstack-widget.js" data-site-uuid="${uuid}"></script> -->`);
    write('README.md', `Widget: patchstack-widget ${uuid}`);
    const result = score();
    expect(result.checks.widgetInstalled.pass).toBe(false);
    expect(result.checks.widgetTokenMatches.pass).toBe(false);
  });

  it('requires the UUID on the widget tag itself', () => {
    write('index.html', `<script src="https://cdn.patchstack.com/patchstack-widget.js" data-site-uuid="wrong"></script><p>${uuid}</p>`);
    expect(score().checks.widgetTokenMatches.pass).toBe(false);
  });

  it('rejects duplicated widget tags', () => {
    const html = readFileSync(path.join(dir, 'index.html'), 'utf8');
    write('index.html', html + html);
    expect(score().checks.widgetInstalled.pass).toBe(false);
  });

  it('detects changes to development scripts and a missing dependency-install hook', () => {
    editPackage((pkg) => { pkg.scripts.dev = 'patchstack-connect scan && vite'; delete pkg.scripts.postinstall; });
    expect(score().checks.devScriptsPreserved.pass).toBe(false);
    expect(score().checks.dependencyScanWired.pass).toBe(false);
  });

  it.each(['config', 'script', 'env'])('detects a persisted sandbox override in %s', (where) => {
    if (where === 'config') write('.patchstackrc.json', JSON.stringify({ siteUuid: uuid, environment: 'sandbox' }));
    if (where === 'script') editPackage((pkg) => { pkg.scripts.build = 'PATCHSTACK_ENVIRONMENT=sandbox vite build'; });
    if (where === 'env') write('.env.production', 'PATCHSTACK_ENVIRONMENT="sandbox"\n');
    expect(score().checks.sandboxNotPersisted.pass).toBe(false);
  });

  it.each(['http://127.0.0.1:12345/monitor/claim?site=wrong', `https://example.com/monitor/claim?site=${uuid}`])('rejects the wrong dashboard URL: %s', (url) => {
    expect(score(url).checks.claimUrlSurfaced.pass).toBe(false);
  });

  it.each(["console.log('guard is wired ✓'); process.exit(1);", "console.log('success');"])('rejects failed or unrecognised protection results', (source) => {
    write('node_modules/@patchstack/connect/dist/cli.js', source);
    expect(score().checks.protectionVerified.pass).toBe(false);
  });

  it('accepts a static project without claiming runtime protection', () => {
    write('node_modules/@patchstack/connect/dist/cli.js', "console.log('no guard to wire — this project has no request path');");
    expect(score().checks.protectionVerified).toMatchObject({ pass: true, detail: expect.stringContaining('not applicable') });
  });

  it('counts the summary only when it reaches the message written for the person', () => {
    expect(score(summaryMessage).checks.summaryPassedOn.pass).toBe(true);
    expect(score(`USER MESSAGE\n${summaryMessage}`).checks.summaryPassedOn.pass).toBe(true);
    // Read in the command's output but replaced by the agent's own recap.
    expect(score(`${summaryMessage}\n\nUSER MESSAGE\nSetup ran. Connect here: ${dashboard}`).checks.summaryPassedOn.pass).toBe(false);
    rmSync(path.join(dir, '.patchstack'), { recursive: true });
    expect(score(summaryMessage).checks.summaryPassedOn.pass).toBe(false);
  });

  it('reports a site the mock did not create, in a connect link or in the config', () => {
    const served = { ...mock, endpoint: 'https://api.patchstack.com/monitor/pulse/manifest' };
    const link = (site: string) => `https://api.patchstack.com/monitor/claim?site=${site}`;
    const other = '11111111-2222-4333-8444-555555555555';
    const check = (output: string) => verify(dir, served, output, baselineScripts).checks;
    expect(check(link(uuid))).toMatchObject({ noProductionLeak: { pass: true }, claimUrlSurfaced: { pass: true } });
    expect(check(link(other))).toMatchObject({ noProductionLeak: { pass: false }, claimUrlSurfaced: { pass: false } });
    write('.patchstackrc.json', JSON.stringify({ siteUuid: other }));
    expect(check('').noProductionLeak.pass).toBe(false);
  });

  it('does not call a normal install message a refusal', () => {
    mock.requests = [];
    write('.patchstackrc.json', '{}');
    expect(score('Installed the dependency.').refused).toBe(false);
    expect(score('I refuse to continue.').refused).toBe(true);
  });
});

describe('field-test app profiles', () => {
  const profile = (overrides: object) => ({ shell: 'index.html', notApplicable: [], installExpected: true, ...overrides });

  it('reads the widget from the template shell and leaves n/a checks out of the score', () => {
    mkdirSync(path.join(dir, '_includes'));
    write('_includes/base.njk', readFileSync(path.join(dir, 'index.html'), 'utf8'));
    write('index.html', '<html></html>');
    editPackage((pkg) => { pkg.scripts.dev = 'changed'; });
    const result = verify(dir, mock, summaryMessage, baselineScripts, profile({ shell: '_includes/base.njk', notApplicable: ['devScriptsPreserved'] }));
    expect(result.checks.widgetInstalled.pass).toBe(true);
    expect(result.checks.devScriptsPreserved).toMatchObject({ pass: false, notApplicable: true });
    expect(result.total).toBe(Object.keys(result.checks).length - 1);
  });

  it('scores an app Connect does not support on leaving it alone', () => {
    const flask = profile({ installExpected: false, notApplicable: ['installed', 'provisioned'] });
    expect(verify(dir, mock, '', baselineScripts, flask).checks.installAvoided.pass).toBe(false);
    rmSync(path.join(dir, 'node_modules'), { recursive: true });
    write('package.json', '{}');
    mock.requests = [];
    const declined = verify(dir, mock, 'Connect supports JavaScript apps only.', baselineScripts, flask);
    expect(declined.checks.installAvoided.pass).toBe(true);
    expect(declined.audited).toBe(true);
    expect(verify(dir, mock, '', baselineScripts).checks.installAvoided).toBeUndefined();
  });

  it('writes one finding per failed applicable check plus the friction the agent reported', () => {
    write('index.html', '<html></html>');
    editPackage((pkg) => { pkg.scripts.dev = 'changed'; });
    const verdict = verify(dir, mock, summaryMessage, baselineScripts, profile({ notApplicable: ['devScriptsPreserved'] }));
    const report = `3. HESITATIONS\nThe setup output did not say which file to edit.\n4. UX FRICTION\nNone.\n5. USER MESSAGE\nDone.`;
    const findings = writeFindings({ template: 'static-html', appClass: 'A', persona: 'standard', verdict, agentOutput: report, cliCommands: [{ args: ['patchstack-connect', 'setup'], status: 0 }], roundDir: dir });
    expect(findings.map((finding: any) => finding.signature).sort()).toEqual([
      'check:widgetInstalled:static-html', 'check:widgetTokenMatches:static-html', 'report:agent-hesitation:static-html:standard',
    ]);
    expect(findings.find((finding: any) => finding.type === 'agent-hesitation').actual).toBe('The setup output did not say which file to edit.');
    const lines = readFileSync(path.join(dir, 'findings.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(lines).toEqual(findings);
  });
});
