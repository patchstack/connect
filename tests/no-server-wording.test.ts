import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { renderGoLive } from '../src/go-live.js';
import { collectGuideState, guideNextStepContext, guideProgress, renderGuideChecklist } from '../src/guide.js';
import { runMapDetailed } from '../src/map-command.js';
import { renderHookSummary } from '../src/report.js';

const projects: string[] = [];
afterEach(() => {
  for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ps-no-server-'));
  projects.push(dir);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  }
  return dir;
}

const manifest = ({ devDependencies, ...fields }: { devDependencies?: object; scripts?: object }): string =>
  JSON.stringify({ name: 'app', ...fields, devDependencies: { '@patchstack/connect': '^0.6.0', ...devDependencies } });
const eleventy = { 'package.json': manifest({ scripts: { build: 'eleventy' }, devDependencies: { '@11ty/eleventy': '^3.0.0' } }) };
const html = { 'index.html': '<html><body><h1>Todo</h1></body></html>', 'package.json': manifest({}) };
const vite = {
  'package.json': manifest({ scripts: { build: 'vite build' }, devDependencies: { vite: '^6.0.0' } }),
  'index.html': '<html><body><script type="module" src="/main.js"></script></body></html>',
  'main.js': 'document.body.append("hello");',
};
const handler = 'export default async () => new Response("ok");';

const noServer = [
  ['a Vite single-page app', vite],
  ['an Eleventy site', eleventy],
  ['a plain HTML folder', html],
] as const;

const mayHaveServer = [
  ['an Eleventy site with Netlify functions', { ...eleventy, 'netlify/functions/hello.js': handler }],
  ['an Eleventy site with Netlify edge functions', { ...eleventy, 'netlify/edge-functions/hello.js': handler }],
  ['an Eleventy site with a functions directory', { ...eleventy, 'functions/hello.js': handler }],
  ['a plain HTML folder with an API directory', { ...html, 'api/hello.js': handler }],
] as const;

async function said(dir: string): Promise<string> {
  const state = await collectGuideState(dir);
  const context = guideNextStepContext(state);
  const report = { done: [], missing: [] };
  const connected = { ...guideProgress(state), installed: true, connected: true, synced: true };
  return [
    renderGuideChecklist(state, false, { connected: false }),
    renderGuideChecklist(state, false, { connected: false }, { verbose: true }),
    ...renderHookSummary(report, { ...connected, connected: false }, context),
    ...renderHookSummary(report, connected, context),
  ].join('\n');
}

describe('an app with no server', () => {
  it.each(noServer)('is promised no protection: %s', async (_name, files) => {
    const text = await said(project(files));

    expect(text).toContain('connect your Patchstack account to see the details');
    expect(text).toContain('Publish your app');
    expect(text).not.toMatch(/turn on protection|protect your live app|protect the live app|Blocking attacks/);
  });

  it.each(noServer)('is not told its map is unbound: %s', async (_name, files) => {
    const lines: string[] = [];

    await runMapDetailed(new Map([['dir', project(files)], ['upload', true], ['site-uuid', '47acf878-4892-4756-94d3-d7bc5ae4e46d'], ['endpoint', 'http://127.0.0.1:1/monitor/pulse/manifest']]), {
      log: (line: string) => lines.push(line),
    });

    expect(lines.join('\n')).not.toMatch(/detect only|runtime binding/);
  });
});

describe('an app where a server cannot be ruled out', () => {
  it.each(mayHaveServer)('keeps the protection wording: %s', async (_name, files) => {
    const text = await said(project(files));

    expect(text).toContain('connect your Patchstack account to turn on protection');
    expect(text).toContain('Deploy to protect your live app');
    expect(text).not.toContain('Publish your app');
  });

  it.each(mayHaveServer)('is still told its map is unbound: %s', async (_name, files) => {
    const lines: string[] = [];

    await runMapDetailed(new Map([['dir', project(files)], ['upload', true], ['site-uuid', '47acf878-4892-4756-94d3-d7bc5ae4e46d'], ['endpoint', 'http://127.0.0.1:1/monitor/pulse/manifest']]), {
      log: (line: string) => lines.push(line),
    });

    expect(lines.join('\n')).toMatch(/detect only/);
  });
});

describe('go-live steps', () => {
  it.each(['vercel', 'netlify', 'lovable'] as const)('name no protection rules for an app with no server on %s', (host) => {
    expect(renderGoLive(host, { useColor: false, noServer: true }).join('\n')).not.toContain('protection');
    expect(renderGoLive(host, { useColor: false }).join('\n')).toContain('protection rules');
  });
});
