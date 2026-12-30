import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bundleForNode, repoRoot, scratchDir } from './helpers.js';
import { instrumentOnDisk } from '../../src/probes/disk.js';

// A plain Express app, deployed as is: `probes instrument` from its build script, then `node server.js`
// with no preload and no NODE_OPTIONS. A probe in a dependency blocks inside a request, in the handler
// itself and after an `await`; the request is answered 403 even where the app catches the error and
// answers it with its own page. Express 4 ignores a handler's promise; the guard's middleware keeps the
// request the Node server seam opened, whose blocks are answered either way.
// Express 5 and Express 4 (the `express4` dev dependency) both.
const versions: [string, string][] = [
  ['Express 5', join(repoRoot, 'node_modules', 'express')],
  ['Express 4', join(repoRoot, 'node_modules', 'express4')],
];

describe.each(versions)('%s app instrumented on disk, started without a preload', (_name, expressDir) => {
  const scratch = scratchDir('express-deploy');
  const app = join(scratch.dir, 'app');
  let child: ChildProcess;
  let base = '';

  beforeAll(async () => {
    mkdirSync(join(app, 'node_modules', 'lib'), { recursive: true });
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'app', private: true, dependencies: { lib: '1.0.0', express: '5' }, scripts: { build: 'patchstack-connect probes instrument' } }));
    writeFileSync(join(app, 'node_modules', 'lib', 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', main: 'index.js' }));
    writeFileSync(join(app, 'node_modules', 'lib', 'index.js'), 'exports.parse = function parse(s) { return String(s).toUpperCase(); };\n');
    symlinkSync(expressDir, join(app, 'node_modules', 'express'));
    const result = instrumentOnDisk(app, { include: ['lib'] });
    expect(result.instrumented).toBe(1);
    const server = await bundleForNode(join(repoRoot, 'tests', 'probes', 'express-app.ts'), 'express-app');
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    child = spawn(process.execPath, [server], { cwd: app, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    base = await new Promise<string>((resolve, reject) => {
      child.stdout!.on('data', (c) => {
        output += c;
        const line = output.split('\n').find((l) => l.startsWith('{'));
        if (line) resolve(`http://127.0.0.1:${JSON.parse(line).port}`);
      });
      child.stderr!.on('data', (c) => (output += c));
      child.on('exit', () => reject(new Error(output)));
    });
  }, 60_000);

  afterAll(() => {
    if (child?.pid) child.kill('SIGTERM');
    scratch.remove();
  });

  it('carries probes in the dependency it instrumented', () => {
    expect(readFileSync(join(app, 'node_modules', 'lib', 'index.js'), 'utf8')).toContain('__patchstack_probes');
  });

  for (const route of ['sync', 'async', 'caught', 'behind/sync']) {
    it(`answers 403 for a block in a ${route} handler, and passes benign input`, async () => {
      expect(await (await fetch(`${base}/${route}?q=ok`)).text()).toBe('ok OK');
      const blocked = await fetch(`${base}/${route}?q=too-long`);
      expect(blocked.status).toBe(403);
      expect(blocked.headers.get('cache-control')).not.toMatch(/public/);
      expect(await blocked.text()).toContain('blocked by Patchstack');
    });
  }
});
