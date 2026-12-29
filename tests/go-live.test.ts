import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { inferEnvironment } from '../src/environment.js';
import { detectHost, HOST_NAMES, inHostedBuilder, liveWidgetLines, parseHost, renderGoLive, stepsReadKeyFile, type Host } from '../src/go-live.js';

describe('detectHost', () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(path.join(tmpdir(), 'ps-go-live-'));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  const write = (file: string, content = ''): void => writeFileSync(path.join(cwd, file), content);

  it.each([
    ['vercel.json', 'vercel'],
    ['netlify.toml', 'netlify'],
    ['fly.toml', 'fly'],
    ['render.yaml', 'render'],
    ['railway.json', 'railway'],
    ['amplify.yml', 'amplify'],
    ['Procfile', 'heroku'],
    ['.replit', 'replit'],
    ['.bolt', 'bolt'],
  ] as const)('reads %s as %s', (file, host) => {
    write(file);
    expect(detectHost(cwd, {})).toBe(host);
  });

  it('tells Cloudflare Pages from a Worker by the build output setting', () => {
    write('wrangler.toml', 'pages_build_output_dir = "dist"');
    expect(detectHost(cwd, {})).toBe('cloudflare-pages');
    write('wrangler.toml', 'main = "src/index.ts"');
    expect(detectHost(cwd, {})).toBe('cloudflare-workers');
  });

  it('reads a .vercel folder the Vercel CLI leaves behind', () => {
    mkdirSync(path.join(cwd, '.vercel'));
    expect(detectHost(cwd, {})).toBe('vercel');
  });

  it('recognises a Lovable project from its packages', () => {
    write('package.json', JSON.stringify({ devDependencies: { 'lovable-tagger': '1.0.0' } }));
    expect(detectHost(cwd, {})).toBe('lovable');
  });

  it('falls back to the environment of a build already running on a host', () => {
    expect(detectHost(cwd, { VERCEL: '1' })).toBe('vercel');
    expect(detectHost(cwd, { FLY_APP_NAME: 'x' })).toBe('fly');
  });

  it('returns null when nothing says', () => {
    expect(detectHost(cwd, {})).toBeNull();
  });
});

describe('parseHost', () => {
  it('accepts the names people use', () => {
    expect(parseHost('Vercel')).toBe('vercel');
    expect(parseHost('cloudflare')).toBe('cloudflare-pages');
    expect(parseHost('workers')).toBe('cloudflare-workers');
    expect(parseHost('fly.io')).toBe('fly');
    expect(parseHost('aws')).toBe('amplify');
    expect(parseHost('nowhere')).toBeNull();
  });

  it('accepts every host by the name it is shown with', () => {
    for (const [host, name] of Object.entries(HOST_NAMES)) expect(parseHost(name), name).toBe(host);
  });
});

describe('renderGoLive', () => {
  const hosts: Host[] = ['vercel', 'netlify', 'cloudflare-pages', 'cloudflare-workers', 'render', 'railway', 'fly', 'heroku', 'amplify', 'replit', 'bolt', 'lovable'];

  it('gives every host its steps, and never asks to print the key', () => {
    for (const host of hosts) {
      const text = renderGoLive(host, { useColor: false }).join('\n');
      expect(text, host).toMatch(/^Go live on /);
      expect(text, host).not.toMatch(/cat .*patchstackrc\.local\.json|echo .*apiKey/);
    }
  });

  it('tells the owner how to open the widget on the live site, only when the project has it', () => {
    for (const host of hosts) {
      const text = renderGoLive(host, { useColor: false, widget: { url: 'https://example.com/' } }).join('\n');
      expect(text, host).toContain('open https://example.com/#patchstack to see the Patchstack panel.');
      expect(text, host).toContain("Visitors don't see it.");
      expect(renderGoLive(host, { useColor: false }).join('\n'), host).not.toContain('#patchstack');
    }
  });

  it("falls back to describing the address when the live address is not known", () => {
    expect(liveWidgetLines(null)[0]).toBe("On your live site, open your live site's address followed by #patchstack to see the Patchstack panel.");
  });

  it('adds the key, commits and deploys, in that order', () => {
    const lines = renderGoLive('vercel', { useColor: false });
    expect(lines).toEqual([
      'Go live on Vercel',
      '',
      ' 1. Add your Patchstack key to Vercel',
      '    Optional. Your live app gets protection rules without it; with the key, what it reports is verified.',
      `    node -p "require('./.patchstackrc.local.json').apiKey" | npx vercel env add PATCHSTACK_API_KEY --environment production --sensitive`,
      '',
      ' 2. Commit your changes',
      '    Never commit .patchstackrc.local.json. It holds the key.',
      '',
      ' 3. Deploy',
      '    Push to your production branch, or run: npx vercel --prod',
      '    Before running npx vercel, add .patchstackrc.local.json to .vercelignore. The Vercel CLI does not read .gitignore.',
    ]);
  });

  it('says .vercelignore covers the key file once go-live has made sure of it', () => {
    const lines = renderGoLive('vercel', { useColor: false, vercelIgnore: { ignored: true } });
    expect(lines.at(-1)).toBe('    .vercelignore lists .patchstackrc.local.json, so npx vercel does not upload your key.');
  });

  it('asks for the .vercelignore line, with the reason, when go-live could not add it', () => {
    const lines = renderGoLive('vercel', { useColor: false, vercelIgnore: { ignored: false, reason: '.vercelignore could not be written (EACCES)' } });
    expect(lines.at(-1)).toBe(
      '    Before running npx vercel, add .patchstackrc.local.json to .vercelignore (.vercelignore could not be written (EACCES)). The Vercel CLI does not read .gitignore.',
    );
  });

  it('mentions .vercelignore only for Vercel', () => {
    for (const host of hosts.filter((h) => h !== 'vercel')) {
      expect(renderGoLive(host, { useColor: false }).join('\n'), host).not.toContain('.vercelignore');
    }
  });

  it('points a dashboard host at the value instead of printing it', () => {
    const text = renderGoLive('render', { useColor: false }).join('\n');
    expect(text).toContain('Environment, and add PATCHSTACK_API_KEY');
    expect(text).toContain('Use the apiKey value from .patchstackrc.local.json.');
  });

  it.each(['lovable', 'replit', 'bolt'] as const)('asks for no key in %s, only the publish button', (host) => {
    const text = renderGoLive(host, { useColor: false }).join('\n');

    expect(text).toContain('There is no key to add.');
    expect(text).not.toContain('PATCHSTACK_API_KEY');
    expect(text).not.toMatch(/Secrets|environment variables|apiKey/);
  });

  it('needs the credential file only for steps that read the key from it', () => {
    expect(stepsReadKeyFile('vercel')).toBe(true);
    expect(stepsReadKeyFile('render')).toBe(true);
    for (const host of ['lovable', 'replit', 'bolt'] as const) expect(stepsReadKeyFile(host), host).toBe(false);
    expect(stepsReadKeyFile(null)).toBe(false);
  });

  it('does not tell an unnamed host to add a key', () => {
    const text = renderGoLive(null, { useColor: false }).join('\n');

    expect(text).toContain('No key is needed.');
    expect(text).toContain('is optional');
  });

  it.each(['heroku', 'fly', 'cloudflare-workers'] as const)('marks the live build as production on %s, before the deploy step', (host) => {
    const text = renderGoLive(host, { useColor: false }).join('\n');

    expect(text).toContain(' 2. Mark the live build as production');
    expect(text).toContain(' 3. Commit your changes');
    expect(text).toContain(' 4. Deploy');
    expect(text).toContain('PATCHSTACK_ENVIRONMENT');
  });

  it('passes the label to a Fly.io build as a build argument, which secrets do not reach', () => {
    const text = renderGoLive('fly', { useColor: false }).join('\n');
    expect(text).toContain('ARG PATCHSTACK_ENVIRONMENT');
    expect(text).toContain('fly deploy --build-arg PATCHSTACK_ENVIRONMENT=production');
  });

  it.each([
    ['heroku', { DYNO: 'run.1', HEROKU_APP_NAME: 'demo' }],
    ['fly', { FLY_APP_NAME: 'demo' }],
  ] as const)('asks for the label on %s because its build environment names no tier', (_host, env) => {
    expect(inferEnvironment(env).environment).toBe('local');
  });

  it.each(['vercel', 'netlify', 'render', 'railway'] as const)('asks for no label on %s, which names the tier itself', (host) => {
    expect(renderGoLive(host, { useColor: false }).join('\n')).not.toContain('PATCHSTACK_ENVIRONMENT');
  });

  it.each(['cloudflare-pages', 'amplify'] as const)('asks for the label on %s only for an unusual branch name', (host) => {
    const text = renderGoLive(host, { useColor: false }).join('\n');
    expect(text).not.toContain('Mark the live build');
    expect(text).toContain('Is your live branch called something other than main');
  });

  it('names both variables for a server the person manages', () => {
    const text = renderGoLive(null, { useColor: false }).join('\n');
    expect(text).toContain('set PATCHSTACK_ENVIRONMENT=production where the live build runs');
    expect(text).toContain('PATCHSTACK_API_KEY');
  });

  it('lists the hosts to choose from when none was found', () => {
    const lines = renderGoLive(null, { useColor: false });
    expect(lines[0]).toBe('Where is your app hosted?');
    expect(lines).toContain('  npx @patchstack/connect go-live --host vercel      Vercel');
    expect(lines.some((line) => line.includes('--host cloudflare '))).toBe(true);
  });
});

describe('inHostedBuilder', () => {
  let cwd: string;
  const write = (name: string, text = '') => writeFileSync(path.join(cwd, name), text);
  beforeEach(() => { cwd = mkdtempSync(path.join(tmpdir(), 'ps-builder-')); });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  it("is true in a builder's workspace and publish, with or without a builder dependency", () => {
    expect(inHostedBuilder(cwd, { REPL_ID: 'r' }, {})).toBe(true);
    expect(inHostedBuilder(cwd, { REPL_ID: 'r', REPLIT_DEPLOYMENT: '1' }, {})).toBe(true);
    mkdirSync(path.join(cwd, '.bolt'));
    expect(inHostedBuilder(cwd, {}, {})).toBe(true);
    expect(inHostedBuilder(cwd, {}, { webcontainer: '1.0' })).toBe(true);
    rmSync(path.join(cwd, '.bolt'), { recursive: true });
    write('package.json', JSON.stringify({ devDependencies: { '@lovable.dev/vite-tanstack-config': '^2' } }));
    expect(inHostedBuilder(cwd, {}, {})).toBe(true);
  });

  it('is false for any other project, and for a builder project another platform deploys', () => {
    // The control: those are the places where PATCHSTACK_API_KEY is the right answer.
    expect(inHostedBuilder(cwd, {}, {})).toBe(false);
    expect(inHostedBuilder(cwd, {}, { webcontainer: '1.0' })).toBe(false);
    write('package.json', JSON.stringify({ devDependencies: { 'lovable-tagger': '^1' } }));
    mkdirSync(path.join(cwd, '.bolt'));
    expect(inHostedBuilder(cwd, { VERCEL: '1', VERCEL_ENV: 'production' }, {})).toBe(false);
    expect(inHostedBuilder(cwd, { NETLIFY: 'true', CONTEXT: 'production' }, {})).toBe(false);
  });
});
