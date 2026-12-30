import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { findBlockingCsp, widgetCspHint } from '../src/csp.js';

/**
 * Setup adds the widget tag to the page, but an app's own Content-Security-Policy can still stop the browser
 * loading it, with nothing on the page to say so. These pin where a policy is found, that one already listing
 * both Patchstack origins is left alone, and that the entries printed are the ones the widget needs.
 */
describe('findBlockingCsp', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  const app = (files: Record<string, string>): string => {
    const dir = mkdtempSync(join(tmpdir(), 'ps-csp-'));
    dirs.push(dir);
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    return dir;
  };
  const page = (head: string): string =>
    `<html><head>${head}</head><body><script src="https://cdn.patchstack.com/patchstack-widget.js" data-site-uuid="x"></script></body></html>`;
  const allowing = "script-src 'self' https://cdn.patchstack.com; connect-src 'self' https://api.patchstack.com";

  it('asks for the API origin the tag names, and accepts a policy that lists it', () => {
    const origin = 'http://127.0.0.1:47123';
    expect(widgetCspHint({ source: 'index.html', helmet: false }, origin).join('\n')).toContain(`connect-src 'self' ${origin}`);

    const policy = (api: string) => `<meta http-equiv="Content-Security-Policy" content="script-src https://cdn.patchstack.com; connect-src ${api}">`;
    const dir = app({ 'index.html': page(policy(origin)) });
    expect(findBlockingCsp(dir, 'index.html', origin)).toBeNull();
    expect(findBlockingCsp(app({ 'index.html': page(policy('https://api.patchstack.com')) }), 'index.html', origin)).not.toBeNull();
  });

  it('finds helmet among the dependencies', () => {
    const dir = app({
      'package.json': JSON.stringify({ dependencies: { express: '^5.0.0', helmet: '^8.0.0' } }),
      'server.js': 'app.use(helmet());',
    });

    expect(findBlockingCsp(dir, 'public/index.html')).toEqual({ source: 'helmet', helmet: true });
  });

  it('leaves helmet alone once the server lists both origins', () => {
    const dir = app({
      'package.json': JSON.stringify({ dependencies: { helmet: '^8.0.0' } }),
      'src/server.ts': `helmet({ contentSecurityPolicy: { directives: { "script-src": ["'self'", "https://cdn.patchstack.com"], "connect-src": ["'self'", "https://api.patchstack.com"] } } })`,
    });

    expect(findBlockingCsp(dir, null)).toBeNull();
  });

  it("finds a meta tag in the page shell, and does not count the widget's own script tag as allowing it", () => {
    const dir = app({ 'index.html': page(`<meta http-equiv="Content-Security-Policy" content="default-src 'self'">`) });

    expect(findBlockingCsp(dir, 'index.html')).toEqual({ source: 'index.html', helmet: false });
  });

  it('leaves a meta tag alone when it lists both origins', () => {
    const dir = app({ 'index.html': page(`<meta http-equiv="Content-Security-Policy" content="${allowing}">`) });

    expect(findBlockingCsp(dir, 'index.html')).toBeNull();
  });

  it('finds a header config that sets the policy', () => {
    for (const file of ['next.config.mjs', 'src/middleware.ts', 'src/proxy.ts', 'vercel.json', 'netlify.toml', 'public/_headers']) {
      const dir = app({ [file]: `{ key: 'Content-Security-Policy', value: "default-src 'self'" }` });

      expect(findBlockingCsp(dir, null)).toEqual({ source: file, helmet: false });
    }
  });

  it('says nothing for an app without a policy, or one that already allows the widget', () => {
    expect(findBlockingCsp(app({ 'package.json': '{"dependencies":{"express":"^5.0.0"}}', 'index.html': page('') }), 'index.html')).toBeNull();
    expect(findBlockingCsp(app({ 'next.config.mjs': `const csp = "${allowing}"; // Content-Security-Policy` }), null)).toBeNull();
  });
});

describe('widgetCspHint', () => {
  it("names the widget's script and API origins, keeping 'self'", () => {
    const lines = widgetCspHint({ source: 'index.html', helmet: false }).join('\n');

    expect(lines).toContain("script-src 'self' https://cdn.patchstack.com");
    expect(lines).toContain("connect-src 'self' https://api.patchstack.com");
    expect(lines).not.toContain('unsafe-inline');
    expect(lines).not.toContain('helmet');
  });

  it("adds helmet's own form when helmet sets the policy", () => {
    const lines = widgetCspHint({ source: 'helmet', helmet: true }).join('\n');

    expect(lines).toContain('contentSecurityPolicy');
    expect(lines).toContain('"connect-src": ["\'self\'", "https://api.patchstack.com"]');
  });
});
