import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildInputMap } from '../../src/map/index.js';
import { detectFramework } from '../../src/map/sources.js';

const dirs: string[] = [];
function app(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-framework-'));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}
const withDependencies = (dependencies: Record<string, string>) => app({ 'package.json': JSON.stringify({ dependencies }) });

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('detectFramework', () => {
  it.each([
    ['express', { express: '^4' }],
    ['hono', { hono: '^4' }],
    ['koa', { koa: '^2', '@koa/router': '^13' }],
    ['koa', { koa: '^2' }],
    ['koa', { '@koa/router': '^13' }],
    ['koa', { 'koa-router': '^12' }],
  ])('labels %s from %j', (label, dependencies) => {
    expect(detectFramework(withDependencies(dependencies))).toBe(label);
  });

  it('is unknown for a server library it has no label for', () => {
    expect(detectFramework(withDependencies({ polka: '^0.5' }))).toBe('unknown');
  });
});

describe('a Koa app', () => {
  it('is labelled koa in its map, with its mounted route', async () => {
    const dir = app({
      'package.json': JSON.stringify({ dependencies: { koa: '2.15.3', '@koa/router': '13.1.0' } }),
      'server.js': [
        "const Koa = require('koa');",
        "const Router = require('@koa/router');",
        'const app = new Koa();',
        'const root = new Router();',
        'const api = new Router();',
        "api.get('/proxy', async (ctx) => { ctx.body = ctx.query.url; });",
        "root.use('/api', api.routes());",
        'app.use(root.routes());',
        'app.listen(3000);',
      ].join('\n'),
    });

    const { map } = await buildInputMap(dir);

    expect(map!.framework).toBe('koa');
    expect(map!.endpoints.map((endpoint) => endpoint.route)).toContain('/api/proxy');
  });
});
