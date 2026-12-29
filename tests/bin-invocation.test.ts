import { describe, expect, it } from 'vitest';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readBuildStamp } from '../src/build-id.js';
import { activationResponse } from '../src/protect/activation.js';
import { BUILDER_SAVED_CHECK, SUMMARY_INTRO, WIDGET_OFFER } from '../src/report.js';

/**
 * The published `bin` has to actually run, invoked the way npm invokes it.
 *
 * npm installs a bin as a SYMLINK into `node_modules/.bin`, so `process.argv[1]` is the link while
 * `import.meta.url` is the real file. Anything in the entry point that compares the two — an
 * is-this-the-program guard, for instance — is satisfied when run directly and not when installed, and
 * the failure is silent: no output, exit 0. A build that typechecks and answers `node dist/cli.js` can
 * still ship a binary that does nothing.
 *
 * So this drives `dist/cli.js` through a symlink and requires meaningful output, not just a zero exit.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.join(root, 'dist', 'cli.js');

// `dist/` is gitignored and built on publish, so a plain checkout has nothing to drive and skipping is
// the honest answer there. In CI it is the opposite: the run that is SUPPOSED to cover the shipped bin
// must not quietly cover nothing, and `npm test` runs before `npm run build`, so a step that forgot to
// build would skip and look green. `PS_REQUIRE_BIN_CHECK` is set by the post-build CI step and turns the
// skip into a failure.
const built = existsSync(bin);
const required = process.env.PS_REQUIRE_BIN_CHECK === '1';

if (required && !built) {
  throw new Error(
    `PS_REQUIRE_BIN_CHECK=1 but ${bin} does not exist — this check is supposed to run after the build. ` +
      'Refusing to skip, because a skipped bin check reads exactly like a passing one.',
  );
}

describe.skipIf(!built)('the packaged bin, invoked as npm invokes it', () => {
  function runThroughSymlink(args: string[]): { stdout: string; status: number } {
    const dir = mkdtempSync(path.join(tmpdir(), 'ps-bin-'));
    try {
      const link = path.join(dir, 'patchstack-connect');
      symlinkSync(bin, link);
      const stdout = execFileSync('node', [link, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { stdout, status: 0 };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.each([
    ['Netlify', { NETLIFY: 'true', URL: 'https://qa-shop.netlify.app/' }, 'https://qa-shop.netlify.app/#patchstack'],
    [
      'a Vercel preview',
      { VERCEL_ENV: 'preview', VERCEL_URL: 'qa-shop-abc123.vercel.app', VERCEL_PROJECT_PRODUCTION_URL: 'qa-shop.vercel.app' },
      'https://qa-shop.vercel.app/#patchstack',
    ],
    ['no host', {}, "your live site's address followed by #patchstack"],
  ])('names the live site in go-live when %s gives its address', (_host, env, address) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ps-live-address-'));
    try {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'probe', version: '1.0.0' }));
      writeFileSync(
        path.join(dir, 'index.html'),
        '<body><script src="https://cdn.patchstack.com/patchstack-widget.js" data-site-uuid="00000000-0000-4000-8000-000000000000"></script></body>',
      );
      const stdout = execFileSync('node', [bin, 'go-live', '--host', 'lovable'], {
        cwd: dir,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, ...env },
      });

      expect(stdout).toContain(`open ${address} to see the Patchstack panel.`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says a Next.js server build has no pages to mark, rather than that no build was found', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ps-next-mark-'));
    try {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'probe', version: '1.0.0', dependencies: { next: '16.0.0' } }));
      writeFileSync(
        path.join(dir, 'package-lock.json'),
        JSON.stringify({
          name: 'probe',
          version: '1.0.0',
          lockfileVersion: 3,
          packages: { '': { name: 'probe', version: '1.0.0', dependencies: { next: '16.0.0' } }, 'node_modules/next': { version: '16.0.0' } },
        }),
      );
      mkdirSync(path.join(dir, '.next'));

      const result = spawnSync(process.execPath, [bin, 'mark-build'], { cwd: dir, encoding: 'utf8' });

      expect(result.status).toBe(0);
      expect(result.stderr).toContain('found .next/, a server-rendered Next.js build');
      expect(result.stderr).not.toContain('no build output directory found');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prints its help through a symlinked path', () => {
    const { stdout } = runThroughSymlink(['--help']);

    // Exit 0 alone would pass for a binary that ran nothing at all, which is the failure this exists for.
    expect(stdout.length).toBeGreaterThan(200);
    expect(stdout).toContain('@patchstack/connect');
    expect(stdout).toContain('Usage:');
  });

  it.each([
    ['--runtime-url','https://preview.example.test'],
    ['protect','--check','--runtime-url'],
    ['setup','--runtime-url='],
    ['scan','--runtime-url','https://preview.example.test'],
    ['protect','--runtime-url','https://preview.example.test'],
    ['protect','--check','--runtime','--runtime-url','https://preview.example.test'],
    ['scan','--dev-sync'],
  ])('refuses invalid activation/development flag combinations before doing work: %s', (...args) => {
    const result=spawnSync(process.execPath,[bin,...args],{encoding:'utf8'});
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/--runtime-url|--dev-sync/);
  });

  it('protect adds dormant probes by default, and leaves them out with --no-probes', () => {
    for (const [flags, expected] of [[[], true], [['--probes'], true], [['--no-probes'], false]] as const) {
      const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-probes-'));
      try {
        writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'app', dependencies: { express: '5.0.0' }, scripts: { build: 'tsc' } }));
        writeFileSync(path.join(project, 'server.js'), "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.get('/', (req, res) => res.send('ok'));\napp.listen(3000);\n");
        spawnSync(process.execPath, [bin, 'protect', ...flags], { cwd: project, encoding: 'utf8' });
        const build = JSON.parse(readFileSync(path.join(project, 'package.json'), 'utf8')).scripts.build;
        expect(build.includes('probes instrument --include "*,profile:advisories,profile:express"'), flags.join(' ') || 'no flag').toBe(expected);
      } finally {
        rmSync(project, { recursive: true, force: true });
      }
    }
  });

  it('probes instrument with no flags gives nodemailer and node-forge their return probes', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-return-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'app', dependencies: { nodemailer: '6.9.0', 'node-forge': '1.3.0', qs: '6.10.2' } }));
      const lib = 'exports.parse = function parse(s) { return { s: String(s) }; };\n';
      for (const [name, version] of [['nodemailer', '6.9.0'], ['node-forge', '1.3.0'], ['qs', '6.10.2']]) {
        mkdirSync(path.join(project, 'node_modules', name), { recursive: true });
        writeFileSync(path.join(project, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));
        writeFileSync(path.join(project, 'node_modules', name, 'index.js'), lib);
      }
      const run = spawnSync(process.execPath, [bin, 'probes', 'instrument'], { cwd: project, encoding: 'utf8' });
      expect(run.status, run.stderr).toBe(0);
      const read = (name: string) => readFileSync(path.join(project, 'node_modules', name, 'index.js'), 'utf8');
      expect(read('nodemailer')).toContain('__psf.r(');
      expect(read('node-forge')).toContain('__psf.r(');
      expect(read('qs')).not.toContain('__psf.r(');
      // --no-return-probes turns them off, the default ones included.
      expect(spawnSync(process.execPath, [bin, 'protect', '--remove-probes'], { cwd: project, encoding: 'utf8' }).status).toBe(0);
      const off = spawnSync(process.execPath, [bin, 'probes', 'instrument', '--no-return-probes'], { cwd: project, encoding: 'utf8' });
      expect(off.status, off.stderr).toBe(0);
      expect(read('nodemailer')).not.toContain('__psf.r(');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('protect says what is still to happen for probes, and --remove-probes puts node_modules back', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-remove-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'app', dependencies: { express: '5.0.0', qs: '6.10.2' }, scripts: { build: 'tsc' } }));
      writeFileSync(path.join(project, 'server.js'), "const express = require('express');\nconst app = express();\napp.get('/', (req, res) => res.send('ok'));\napp.listen(3000);\n");
      const lib = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
      mkdirSync(path.join(project, 'node_modules', 'qs'), { recursive: true });
      writeFileSync(path.join(project, 'node_modules', 'qs', 'package.json'), JSON.stringify({ name: 'qs', version: '6.10.2' }));
      writeFileSync(path.join(project, 'node_modules', 'qs', 'index.js'), lib);
      const wired = spawnSync(process.execPath, [bin, 'protect'], { cwd: project, encoding: 'utf8' });
      // Set up, and said plainly: the build script it extended adds them, and how to add them now.
      expect(wired.stdout).toContain('dormant probes: set up. They are added to your dependencies on the next build (the build script runs `probes instrument`). Run `npx @patchstack/connect probes instrument` to add them now.');
      expect(wired.stdout).not.toContain('not yet');
      expect(spawnSync(process.execPath, [bin, 'probes', 'instrument', '--include', 'qs'], { cwd: project, encoding: 'utf8' }).status).toBe(0);
      expect(readFileSync(path.join(project, 'node_modules', 'qs', 'index.js'), 'utf8')).not.toBe(lib);
      const again = spawnSync(process.execPath, [bin, 'protect'], { cwd: project, encoding: 'utf8' }).stdout;
      expect(again).toContain('dormant probes: ready.');
      expect(again).not.toContain('dormant probes: set up');
      // Another run holds the lock: said, with exit 1, and no stack trace.
      const lockFile = path.join(project, 'node_modules', '.patchstack-probes.lock');
      writeFileSync(lockFile, String(process.pid));
      const held = spawnSync(process.execPath, [bin, 'protect', '--remove-probes'], { cwd: project, encoding: 'utf8' });
      expect(held.status).toBe(1);
      expect(held.stderr).toContain('node_modules not put back');
      expect(held.stderr).not.toMatch(/\n\s+at /);
      rmSync(lockFile);
      const removed = spawnSync(process.execPath, [bin, 'protect', '--remove-probes'], { cwd: project, encoding: 'utf8' });
      expect(removed.stdout).toContain('Put back 1 file');
      expect(readFileSync(path.join(project, 'node_modules', 'qs', 'index.js'), 'utf8')).toBe(lib);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('probes instrument names the browser-bundle step only when run by hand with no Connect build plugin', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-bundler-note-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'app', scripts: { build: 'vite build' }, dependencies: { lib: '1.0.0' } }));
      const lib = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
      mkdirSync(path.join(project, 'node_modules', 'lib'), { recursive: true });
      writeFileSync(path.join(project, 'node_modules', 'lib', 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
      const note = 'this project\'s bundler config has no Connect build plugin';
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.npm_lifecycle_event;
      const run = (extra: NodeJS.ProcessEnv = {}) => {
        writeFileSync(path.join(project, 'node_modules', 'lib', 'index.js'), lib);
        rmSync(path.join(project, 'node_modules', '.patchstack-probes'), { recursive: true, force: true });
        const result = spawnSync(process.execPath, [bin, 'probes', 'instrument', '--include', 'lib'], { cwd: project, encoding: 'utf8', env: { ...env, ...extra } });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toMatch(/Instrumented [1-9]/);
        return result.stdout;
      };
      expect(run()).toContain(note);
      // From the build script `protect` wrote around the build.
      expect(run({ npm_lifecycle_event: 'build' })).not.toContain(note);
      writeFileSync(path.join(project, 'vite.config.ts'), "import { patchstackProbeOriginals } from '@patchstack/connect/probes';\nexport default { plugins: [patchstackProbeOriginals()] };\n");
      expect(run()).not.toContain(note);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('probes instrument does nothing with PATCHSTACK_PROBES off, and leaves out what the project excludes', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-settings-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'app', dependencies: { qs: '6.10.2', lib: '1.0.0' } }));
      const lib = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
      for (const name of ['qs', 'lib']) {
        mkdirSync(path.join(project, 'node_modules', name), { recursive: true });
        writeFileSync(path.join(project, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: name === 'qs' ? '6.10.2' : '1.0.0' }));
        writeFileSync(path.join(project, 'node_modules', name, 'index.js'), lib);
      }
      const run = (env: Record<string, string>) => spawnSync(process.execPath, [bin, 'probes', 'instrument', '--include', 'qs,lib'], { cwd: project, encoding: 'utf8', env: { ...process.env, ...env } });
      const off = run({ PATCHSTACK_PROBES: 'Off' });
      expect(off.status).toBe(0);
      expect(off.stdout).toContain('PATCHSTACK_PROBES is off; nothing instrumented');
      expect(readFileSync(path.join(project, 'node_modules', 'qs', 'index.js'), 'utf8')).toBe(lib);
      writeFileSync(path.join(project, '.patchstackrc.json'), JSON.stringify({ probes: { exclude: ['lib'] } }));
      expect(run({ PATCHSTACK_PROBES_EXCLUDE: 'qs' }).status).toBe(0);
      // The environment's list wins over the file's, as for the load-time hooks.
      expect(readFileSync(path.join(project, 'node_modules', 'qs', 'index.js'), 'utf8')).toBe(lib);
      expect(readFileSync(path.join(project, 'node_modules', 'lib', 'index.js'), 'utf8')).not.toBe(lib);
      expect(spawnSync(process.execPath, [bin, 'probes', 'restore'], { cwd: project, encoding: 'utf8' }).status).toBe(0);
      expect(run({}).status).toBe(0);
      expect(readFileSync(path.join(project, 'node_modules', 'lib', 'index.js'), 'utf8')).toBe(lib);
      expect(readFileSync(path.join(project, 'node_modules', 'qs', 'index.js'), 'utf8')).not.toBe(lib);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('probes instrument says, and --check exits 1, where no usable TypeScript compiler is found', () => {
    // A copy of the package with no typescript beside it, in a project whose own is TypeScript 7 (no
    // JavaScript compiler API): neither copy is usable.
    const where = mkdtempSync(path.join(tmpdir(), 'ps-bin-nots-'));
    try {
      const pkg = path.join(where, 'connect');
      mkdirSync(path.join(pkg, 'dist'), { recursive: true });
      copyFileSync(path.join(root, 'package.json'), path.join(pkg, 'package.json'));
      for (const name of readdirSync(path.join(root, 'dist'))) {
        if (name.endsWith('.js')) copyFileSync(path.join(root, 'dist', name), path.join(pkg, 'dist', name));
      }
      const project = path.join(where, 'app');
      mkdirSync(path.join(project, 'node_modules', 'typescript'), { recursive: true });
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'app' }));
      writeFileSync(path.join(project, 'node_modules', 'typescript', 'package.json'), JSON.stringify({ name: 'typescript', version: '7.0.2', main: 'index.js' }));
      writeFileSync(path.join(project, 'node_modules', 'typescript', 'index.js'), 'module.exports = { version: "7.0.2" };\n');
      const run = (...args: string[]) => spawnSync(process.execPath, [path.join(pkg, 'dist', 'cli.js'), 'probes', 'instrument', ...args], { cwd: project, encoding: 'utf8' });
      const check = run('--check');
      expect(check.status).toBe(1);
      expect(check.stderr).toContain('dormant probes are off: no usable TypeScript compiler was found');
      expect(run().status).toBe(1);
      const best = run('--best-effort');
      expect(best.status).toBe(0);
      expect(best.stderr).toContain('no usable TypeScript compiler was found');
      // With Connect's own copy resolvable, the check passes.
      const ok = spawnSync(process.execPath, [bin, 'probes', 'instrument', '--check'], { cwd: project, encoding: 'utf8' });
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain('probes can be added (TypeScript 5.');
    } finally {
      rmSync(where, { recursive: true, force: true });
    }
  });

  it('probes instrument --best-effort never fails the script it runs in, and finds a workspace root\'s node_modules', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-best-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'app' }));
      expect(spawnSync(process.execPath, [bin, 'probes', 'instrument'], { cwd: project, encoding: 'utf8' }).status).toBe(1);
      const best = spawnSync(process.execPath, [bin, 'probes', 'instrument', '--best-effort'], { cwd: project, encoding: 'utf8' });
      expect(best.status).toBe(0);
      expect(best.stderr).toContain('No probes were added here: the app runs without them until a run succeeds. The script goes on (--best-effort).');
      // A workspace package without node_modules of its own instruments the root's.
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      mkdirSync(path.join(project, 'apps', 'web'), { recursive: true });
      writeFileSync(path.join(project, 'apps', 'web', 'package.json'), JSON.stringify({ name: 'web', dependencies: { qs: '6.10.2' } }));
      mkdirSync(path.join(project, 'node_modules', 'qs'), { recursive: true });
      writeFileSync(path.join(project, 'node_modules', 'qs', 'package.json'), JSON.stringify({ name: 'qs', version: '6.10.2' }));
      writeFileSync(path.join(project, 'node_modules', 'qs', 'index.js'), 'exports.parse = function parse(s) { return String(s).split("&"); };\n');
      // A profile this version does not know (a step a newer installer wrote) is left out, the rest instrumented.
      const hoisted = spawnSync(process.execPath, [bin, 'probes', 'instrument', '--include', 'profile:from-the-future,qs', '--best-effort'], { cwd: path.join(project, 'apps', 'web'), encoding: 'utf8' });
      expect(hoisted.status).toBe(0);
      expect(hoisted.stderr).toContain('unknown profile "from-the-future"');
      expect(spawnSync(process.execPath, [bin, 'probes', 'instrument', '--include', 'profile:from-the-future'], { cwd: project, encoding: 'utf8' }).status).toBe(1);
      expect(hoisted.stdout).toContain("instrumenting the root's node_modules too");
      expect(readFileSync(path.join(project, 'node_modules', 'qs', 'index.js'), 'utf8')).toContain('__patchstack_probes');
      // `*` at the root is the workspace package's production dependencies, which the root does not declare.
      writeFileSync(path.join(project, 'apps', 'web', 'package.json'), JSON.stringify({ name: 'web', dependencies: { qs: '6.10.2', 'web-lib': '1.0.0' } }));
      mkdirSync(path.join(project, 'node_modules', 'web-lib'), { recursive: true });
      writeFileSync(path.join(project, 'node_modules', 'web-lib', 'package.json'), JSON.stringify({ name: 'web-lib', version: '1.0.0' }));
      writeFileSync(path.join(project, 'node_modules', 'web-lib', 'index.js'), 'exports.parse = function parse(s) { return String(s).split("&"); };\n');
      expect(spawnSync(process.execPath, [bin, 'probes', 'instrument', '--include', '*', '--best-effort'], { cwd: path.join(project, 'apps', 'web'), encoding: 'utf8' }).status).toBe(0);
      expect(readFileSync(path.join(project, 'node_modules', 'web-lib', 'index.js'), 'utf8')).toContain('__patchstack_probes');
      // Removal from the workspace package puts back the root's node_modules, where its dependencies were
      // all hoisted; a root another run holds is said, with exit 1.
      const web = path.join(project, 'apps', 'web');
      const rootLock = path.join(project, 'node_modules', '.patchstack-probes.lock');
      writeFileSync(rootLock, String(process.pid));
      const held = spawnSync(process.execPath, [bin, 'protect', '--remove-probes'], { cwd: web, encoding: 'utf8' });
      expect(held.status).toBe(1);
      expect(held.stderr).toContain('node_modules not put back');
      expect(spawnSync(process.execPath, [bin, 'probes', 'restore'], { cwd: web, encoding: 'utf8' }).status).toBe(1);
      rmSync(rootLock);
      const removed = spawnSync(process.execPath, [bin, 'protect', '--remove-probes'], { cwd: web, encoding: 'utf8' });
      expect(removed.status).toBe(0);
      expect(removed.stdout).toContain('Put back 2 files');
      for (const name of ['qs', 'web-lib']) expect(readFileSync(path.join(project, 'node_modules', name, 'index.js'), 'utf8')).not.toContain('__patchstack_probes');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('protect --check --strict exits 1 where the build no longer adds the probes node_modules carries', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-strict-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'api', version: '1.0.0', main: 'server.js', scripts: { build: 'tsc' }, dependencies: { express: '^5.0.0', lib: '1.0.0' } }));
      mkdirSync(path.join(project, 'node_modules', 'lib'), { recursive: true });
      writeFileSync(path.join(project, 'node_modules', 'lib', 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
      writeFileSync(path.join(project, 'node_modules', 'lib', 'index.js'), 'exports.get = function get(o, k) { return o[k]; };\n');
      writeFileSync(path.join(project, 'server.js'), "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n");
      const env = { PATH: process.env.PATH, HOME: process.env.HOME, PATCHSTACK_TELEMETRY: 'off' };
      const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd: project, encoding: 'utf8', env });
      expect(run('protect').status).toBe(0);
      expect(run('probes', 'instrument', '--include', '*').status).toBe(0);
      expect(run('protect', '--check', '--strict').status).toBe(0);
      // The build script loses its probe steps: node_modules still carries the probes, the next install will not.
      const pkg = JSON.parse(readFileSync(path.join(project, 'package.json'), 'utf8'));
      pkg.scripts.build = 'tsc';
      writeFileSync(path.join(project, 'package.json'), JSON.stringify(pkg));
      const strict = run('protect', '--check', '--strict');
      expect(strict.stdout).toContain('✗ the build or install adds dormant probes');
      expect(strict.stdout).toContain('dormant probes are not fully set up ✗');
      expect(strict.status).toBe(1);
      expect(run('protect', '--check').status).toBe(0);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('probes restore --best-effort never fails the build it runs before', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-restore-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'app' }));
      // Another run holds the lock: this process, which is alive.
      mkdirSync(path.join(project, 'node_modules', '.patchstack-probes'), { recursive: true });
      writeFileSync(path.join(project, 'node_modules', '.patchstack-probes.lock'), String(process.pid));
      const plain = spawnSync(process.execPath, [bin, 'probes', 'restore'], { cwd: project, encoding: 'utf8' });
      expect(plain.status).toBe(1);
      expect(plain.stderr).toContain('another `probes instrument` or `probes restore` is working on');
      const best = spawnSync(process.execPath, [bin, 'probes', 'restore', '--best-effort'], { cwd: project, encoding: 'utf8' });
      expect(best.status, best.stderr).toBe(0);
      expect(best.stderr).toContain('the script goes on (--best-effort)');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("sequential builds of two workspace apps keep each other's dependencies instrumented at the root", () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-two-apps-'));
    try {
      const lib = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
      const file = (name: string) => path.join(project, 'node_modules', name, 'index.js');
      for (const name of ['api-lib', 'worker-lib', 'shared-lib', 'site-lib']) {
        mkdirSync(path.join(project, 'node_modules', name), { recursive: true });
        writeFileSync(path.join(project, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
        writeFileSync(file(name), lib);
      }
      const build = 'patchstack-connect probes restore --best-effort && node build.js && patchstack-connect probes instrument --best-effort';
      const app = (name: string, deps: string[], scripts: Record<string, string>) => {
        mkdirSync(path.join(project, 'apps', name), { recursive: true });
        writeFileSync(path.join(project, 'apps', name, 'package.json'), JSON.stringify({ name, dependencies: Object.fromEntries(deps.map((d) => [d, '1.0.0'])), scripts }));
      };
      app('api', ['api-lib', 'shared-lib'], { build });
      app('worker', ['worker-lib', 'shared-lib'], { build });
      // A browser-only app with no step: its dependencies are never instrumented for it.
      app('site', ['site-lib'], { build: 'vite build' });
      const probes = (name: string, ...args: string[]) => {
        const run = spawnSync(process.execPath, [bin, 'probes', ...args, '--best-effort'], { cwd: path.join(project, 'apps', name), encoding: 'utf8' });
        expect(run.status).toBe(0);
      };
      const sequence = () => {
        for (const name of ['api', 'worker']) {
          probes(name, 'restore');
          // What the build reads: every original, whichever app built before.
          for (const one of ['api-lib', 'worker-lib', 'shared-lib', 'site-lib']) expect(readFileSync(file(one), 'utf8')).toBe(lib);
          probes(name, 'instrument');
        }
        for (const one of ['api-lib', 'worker-lib', 'shared-lib']) expect(readFileSync(file(one), 'utf8'), one).toContain('__patchstack_probes');
        expect(readFileSync(file('site-lib'), 'utf8')).toBe(lib);
      };
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      sequence();
      // The same where pnpm-workspace.yaml declares the workspace.
      probes('api', 'restore');
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'root', private: true }));
      writeFileSync(path.join(project, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
      sequence();
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("the workspace root's own app is instrumented for, and removing a package keeps the others' files", () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-root-app-'));
    try {
      const lib = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
      const file = (name: string) => path.join(project, 'node_modules', name, 'index.js');
      for (const name of ['root-lib', 'api-lib', 'shared-lib']) {
        mkdirSync(path.join(project, 'node_modules', name), { recursive: true });
        writeFileSync(path.join(project, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
        writeFileSync(file(name), lib);
      }
      const step = 'patchstack-connect probes instrument --include "*,profile:advisories" --best-effort';
      const build = `patchstack-connect probes restore --best-effort && node build.js && ${step}`;
      // The root is itself a server application whose build runs the step, beside a workspace package.
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'], dependencies: { 'root-lib': '1.0.0', 'shared-lib': '1.0.0' }, scripts: { build } }));
      mkdirSync(path.join(project, 'apps', 'api'), { recursive: true });
      writeFileSync(path.join(project, 'apps', 'api', 'package.json'), JSON.stringify({ name: 'api', dependencies: { 'api-lib': '1.0.0', 'shared-lib': '1.0.0' }, scripts: { build } }));
      const run = (cwd: string, ...args: string[]) => {
        const done = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8' });
        expect(done.status, done.stderr).toBe(0);
        return done;
      };
      // The package's build: the root application's dependency is instrumented too.
      run(path.join(project, 'apps', 'api'), 'probes', 'restore', '--best-effort');
      run(path.join(project, 'apps', 'api'), 'probes', 'instrument', '--include', '*,profile:advisories', '--best-effort');
      for (const name of ['root-lib', 'api-lib', 'shared-lib']) expect(readFileSync(file(name), 'utf8'), name).toContain('__patchstack_probes');
      // Removing the package's probes: its own dependency goes back, the root application keeps its files.
      const removed = run(path.join(project, 'apps', 'api'), 'protect', '--remove-probes');
      expect(removed.stdout).toContain('Instrumented again');
      expect(readFileSync(file('api-lib'), 'utf8')).toBe(lib);
      for (const name of ['root-lib', 'shared-lib']) expect(readFileSync(file(name), 'utf8'), name).toContain('__patchstack_probes');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("a build of one workspace app instruments the root for every other, with the project's defaults where their steps differ, in either order", () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-recorded-'));
    try {
      const lib = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
      // A Next.js server file (framework internals: only its profile names it), Express's `qs` (a package
      // only its profile adds), and each app's own dependency.
      const files: Record<string, string> = { next: 'next/dist/server/base-server.js', qs: 'qs/index.js', 'web-lib': 'web-lib/index.js', 'api-lib': 'api-lib/index.js', express: 'express/index.js' };
      const file = (name: string) => path.join(project, 'node_modules', ...files[name]!.split('/'));
      for (const name of Object.keys(files)) {
        mkdirSync(path.dirname(file(name)), { recursive: true });
        writeFileSync(path.join(project, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
        writeFileSync(file(name), lib);
      }
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      const step = (include: string) => `patchstack-connect probes restore --best-effort && node build.js && patchstack-connect probes instrument --include "${include}" --best-effort`;
      const apps: Record<string, { deps: string[]; include: string }> = {
        web: { deps: ['next', 'web-lib'], include: '*,profile:nextjs' },
        api: { deps: ['express', 'api-lib'], include: '*,profile:express' },
      };
      for (const [name, { deps, include }] of Object.entries(apps)) {
        mkdirSync(path.join(project, 'apps', name), { recursive: true });
        writeFileSync(path.join(project, 'apps', name, 'package.json'), JSON.stringify({ name, dependencies: Object.fromEntries(deps.map((d) => [d, '1.0.0'])), scripts: { build: step(include) } }));
      }
      const probes = (name: string, ...args: string[]) => {
        const run = spawnSync(process.execPath, [bin, 'probes', ...args, '--best-effort'], { cwd: path.join(project, 'apps', name), encoding: 'utf8' });
        expect(run.status, run.stderr).toBe(0);
      };
      for (const order of [['web', 'api', 'web'], ['api', 'web', 'api']]) {
        for (const name of order) {
          probes(name, 'restore');
          for (const one of Object.keys(files)) expect(readFileSync(file(one), 'utf8'), one).toBe(lib);
          probes(name, 'instrument', '--include', apps[name]!.include);
        }
        // Every app's dependencies, whichever app built last; the profiles' own files (Next.js's server, `qs`)
        // are not among the defaults.
        for (const one of ['web-lib', 'api-lib', 'express']) expect(readFileSync(file(one), 'utf8'), `${order.join(',')} ${one}`).toContain('__patchstack_probes');
        for (const one of ['next', 'qs']) expect(readFileSync(file(one), 'utf8'), `${order.join(',')} ${one}`).toBe(lib);
      }
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("--remove-probes at a workspace root puts back each workspace package's own node_modules, and fails while any is not back", () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-remove-ws-'));
    try {
      const lib = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      const web = path.join(project, 'apps', 'web');
      mkdirSync(web, { recursive: true });
      writeFileSync(path.join(web, 'package.json'), JSON.stringify({ name: 'web', dependencies: { 'root-lib': '1.0.0', 'own-lib': '1.0.0' } }));
      // One dependency hoisted to the root, one the package keeps in its own node_modules (a version clash).
      const files = [path.join(project, 'node_modules', 'root-lib'), path.join(web, 'node_modules', 'own-lib')].map((at) => {
        mkdirSync(at, { recursive: true });
        writeFileSync(path.join(at, 'package.json'), JSON.stringify({ name: path.basename(at), version: '1.0.0' }));
        writeFileSync(path.join(at, 'index.js'), lib);
        return path.join(at, 'index.js');
      });
      const instrument = () => {
        expect(spawnSync(process.execPath, [bin, 'probes', 'instrument'], { cwd: web, encoding: 'utf8' }).status).toBe(0);
        for (const one of files) expect(readFileSync(one, 'utf8')).toContain('__patchstack_probes');
      };
      instrument();
      // An original that no longer matches its hash: that file stays as it is, said, with exit 1.
      const originals = path.join(web, 'node_modules', '.patchstack-probes', 'originals');
      const kept = readdirSync(originals, { recursive: true, withFileTypes: true }).find((entry) => entry.isFile())!;
      writeFileSync(path.join(kept.parentPath, kept.name), 'changed');
      const failed = spawnSync(process.execPath, [bin, 'protect', '--remove-probes'], { cwd: project, encoding: 'utf8' });
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain('node_modules not put back: 1 file(s) could not be put back');
      expect(readFileSync(files[0]!, 'utf8')).toBe(lib);
      rmSync(path.join(web, 'node_modules', '.patchstack-probes'), { recursive: true, force: true });
      writeFileSync(files[1]!, lib);
      instrument();
      const removed = spawnSync(process.execPath, [bin, 'protect', '--remove-probes'], { cwd: project, encoding: 'utf8' });
      expect(removed.status).toBe(0);
      expect(removed.stdout).toContain('Put back 2 files');
      for (const one of files) expect(readFileSync(one, 'utf8')).toBe(lib);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('probes lint warns about a target named by line and column without a fingerprint', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-lint-'));
    try {
      const rule = (id: string, probe: object) => ({ id, kind: 'probe', probe: { package: 'demo-query', ...probe }, check: { on: 'arg:1', type: 'present' }, action: 'block', mode: 'block' });
      writeFileSync(path.join(project, 'rules.json'), JSON.stringify([
        rule('positional', { function: 'anon@1:40.anon@210:7.resolve' }),
        rule('fingerprinted', { function: 'anon@1:40.anon@210:7.resolve', fingerprint: '1a2b3c4d' }),
        rule('named', { function: 'Parser.read' }),
      ]));
      const result = spawnSync(process.execPath, [bin, 'probes', 'lint', 'rules.json'], { cwd: project, encoding: 'utf8' });
      expect(result.status).toBe(0);
      expect(result.stderr.trim().split('\n')).toEqual([expect.stringMatching(/^warning positional: probe\.function "anon@1:40\.anon@210:7\.resolve" names an unnamed function by its line and column/)]);
      expect(result.stdout).toContain('3 probe rules usable, 0 rejected, 0 errors, 1 warnings.');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('probes lint checks a file holding one rule', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-lint-'));
    try {
      writeFileSync(path.join(project, 'rule.json'), JSON.stringify({ id: 'one', kind: 'probe', probe: { package: 'demo-query', function: 'anon@1:40.resolve' }, check: { on: 'arg:1', type: 'present' }, action: 'block', mode: 'block' }));
      const result = spawnSync(process.execPath, [bin, 'probes', 'lint', 'rule.json'], { cwd: project, encoding: 'utf8' });
      expect(result.status).toBe(0);
      expect(result.stderr).toMatch(/^warning one: /);
      expect(result.stdout).toContain('1 probe rules usable, 0 rejected, 0 errors, 1 warnings.');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('probes lint fails a file that holds no rule list', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-lint-'));
    try {
      writeFileSync(path.join(project, 'rules.json'), JSON.stringify({ foo: 1 }));
      const result = spawnSync(process.execPath, [bin, 'probes', 'lint', 'rules.json'], { cwd: project, encoding: 'utf8' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('No probe rules found');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('runs a real command through a symlinked path', () => {
    // `--help` could conceivably be handled before whatever gates the rest, so exercise a command that
    // does work and emits a document.
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-proj-'));
    try {
      const { stdout } = runThroughSymlink(['map', '--dir', project]);
      const map = JSON.parse(stdout);
      expect(map.version).toBe(3);
      expect(Array.isArray(map.endpoints)).toBe(true);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('names the same bin this test drives', () => {
    // If the bin path moves, the check above would silently stop covering the shipped entry point.
    const pkg = JSON.parse(execFileSync('node', ['-p', 'JSON.stringify(require("./package.json").bin)'], {
      cwd: root,
      encoding: 'utf8',
    }));
    expect(pkg['patchstack-connect']).toBe('./dist/cli.js');
  });

  it('gives a standalone HTML page the Node project it needs, keeps the page where it is, and installs itself', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-html-'));
    const fakeBin = mkdtempSync(path.join(tmpdir(), 'ps-bin-fake-npm-'));
    const html = '<!doctype html><html><body>Example</body></html>\n';
    try {
      writeFileSync(path.join(project, 'index.html'), html);
      // A stand-in package manager that records what it was asked to do and fails, so no test touches the registry.
      const record = path.join(fakeBin, 'args.txt');
      writeFileSync(path.join(fakeBin, 'npm'), `#!/bin/sh\necho "$@" > '${record}'\nexit 1\n`, { mode: 0o755 });
      const result = spawnSync(process.execPath, [bin, 'setup'], {
        cwd: project,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest' },
      });

      expect(result.stdout).toContain('Added package.json');
      expect(readFileSync(record, 'utf8')).toMatch(/^install --save @patchstack\/connect/);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Could not add Patchstack to this project');
      expect(readFileSync(path.join(project, 'index.html'), 'utf8')).toBe(html);
      const manifest = JSON.parse(readFileSync(path.join(project, 'package.json'), 'utf8')) as { scripts: { build: string } };
      expect(manifest.scripts.build).toContain("fs.cpSync(f,'dist/'+f");
      expect(readFileSync(path.join(project, '.gitignore'), 'utf8')).toBe('node_modules\ndist\n');
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  it('installs runtime protection when Patchstack cannot be reached, and says how to connect the site later', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-offline-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'todo-api', version: '1.0.0', main: 'server.js', scripts: { start: 'node server.js' }, dependencies: { '@patchstack/connect': '^0.6.0', express: '^5.0.0' } }, null, 2));
      copyFileSync(path.join(root, 'tests', 'fixtures', 'package-lock-v3.json'), path.join(project, 'package-lock.json'));
      mkdirSync(path.join(project, 'node_modules', '@patchstack', 'connect'), { recursive: true });
      writeFileSync(path.join(project, 'node_modules', '@patchstack', 'connect', 'package.json'), JSON.stringify({ name: '@patchstack/connect', version: '0.6.1' }));
      const server = "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.get('/todos', (req, res) => res.json([]));\napp.listen(3000);\n";
      writeFileSync(path.join(project, 'server.js'), server);
      const result = spawnSync(process.execPath, [bin, 'setup', '--no-probes'], {
        cwd: project,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: process.env.HOME, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off' },
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Patchstack did not create a site for this project: Could not reach Patchstack');
      expect(result.stderr).toContain('Runtime protection is installed anyway. Until the site is connected, the guard uses the rules it ships with.');
      expect(result.stderr).toContain('npx @patchstack/connect protect --check');
      expect(result.stderr).toContain('npx @patchstack/connect setup   (again, once Patchstack is reachable');
      expect(result.stderr).toMatch(/Setup changed: .*server\.js/);
      expect(readFileSync(path.join(project, 'server.js'), 'utf8')).toContain('patchstackMiddleware');
      expect(existsSync(path.join(project, 'patchstack', 'guard.cjs'))).toBe(true);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('says runtime protection is not active yet when Patchstack cannot be reached and the guard needs wiring by hand', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-offline-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'links', version: '1.0.0', type: 'module', dependencies: { '@patchstack/connect': '^0.6.0', hono: '^4.0.0' } }, null, 2));
      copyFileSync(path.join(root, 'tests', 'fixtures', 'package-lock-v3.json'), path.join(project, 'package-lock.json'));
      mkdirSync(path.join(project, 'node_modules', '@patchstack', 'connect'), { recursive: true });
      writeFileSync(path.join(project, 'node_modules', '@patchstack', 'connect', 'package.json'), JSON.stringify({ name: '@patchstack/connect', version: '0.6.1' }));
      mkdirSync(path.join(project, 'src'));
      writeFileSync(path.join(project, 'src', 'index.js'), "import { Hono } from 'hono';\nconst app = new Hono();\napp.get('/', (c) => c.text('ok'));\nexport default app;\n");
      const result = spawnSync(process.execPath, [bin, 'setup', '--no-probes'], {
        cwd: project,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: process.env.HOME, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off' },
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('The guard files are installed, but runtime protection is not active yet. Complete the wiring below, then run `npx @patchstack/connect protect --check`.');
      expect(result.stderr).not.toContain('Runtime protection is installed anyway');
      // The steps `protect` gives for wiring the guard in by hand.
      expect(result.stderr).toContain('Finish by wiring it into your server');
      expect(result.stderr).toContain('Likely server entry: src/index.js.');
      expect(existsSync(path.join(project, 'src', 'patchstack', 'guard.js'))).toBe(true);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('protect --remove takes out the setup scripts, and for an edited rules file exits 1 and says to run it again', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-remove-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'todo-api', version: '1.0.0', main: 'server.js', dependencies: { express: '^5.0.0' }, scripts: { postinstall: 'patchstack-connect scan', prebuild: 'patchstack-connect scan && patchstack-connect map --upload' } }, null, 2));
      writeFileSync(path.join(project, 'server.js'), "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n");
      const run = (...flags: string[]) => spawnSync(process.execPath, [bin, 'protect', ...flags], { cwd: project, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, PATCHSTACK_TELEMETRY: 'off' } });
      expect(run('--no-probes').status).toBe(0);
      const rules = path.join(project, 'patchstack', 'rules.json');
      writeFileSync(rules, readFileSync(rules, 'utf8').replace('"firewall": [', '"firewall": [{ "id": "own-rule" },'));
      const edited = run('--remove');
      expect(edited.status).toBe(1);
      expect(edited.stdout).toContain('to do by hand: patchstack/rules.json: edited since protect or setup wrote it');
      expect(edited.stdout).toContain('Do them, then run `npx @patchstack/connect protect --remove` again before uninstalling the package');
      expect(JSON.parse(readFileSync(path.join(project, 'package.json'), 'utf8')).scripts).toBeUndefined();
      rmSync(rules);
      const second = run('--remove');
      expect(second.status).toBe(0);
      expect(second.stdout).toContain('To remove the package too: `npx @patchstack/connect uninstall`');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('mark-build tells an app whose build has no pages that an API needs nothing', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-markbuild-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'api', version: '1.0.0', dependencies: { hono: '^4.0.0' } }));
      mkdirSync(path.join(project, 'dist'));
      writeFileSync(path.join(project, 'dist', 'index.js'), 'export {};\n');
      const result = spawnSync(process.execPath, [bin, 'mark-build'], {
        cwd: project,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: process.env.HOME, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off' },
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('mark-build: an API with no pages needs nothing here.');
      expect(result.stderr).not.toContain('main layout');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('says the existing site could not be updated when Patchstack cannot be reached on a rerun', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-offline-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'todo-api', version: '1.0.0', main: 'server.js', scripts: { start: 'node server.js' }, dependencies: { '@patchstack/connect': '^0.6.0', express: '^5.0.0' } }, null, 2));
      copyFileSync(path.join(root, 'tests', 'fixtures', 'package-lock-v3.json'), path.join(project, 'package-lock.json'));
      mkdirSync(path.join(project, 'node_modules', '@patchstack', 'connect'), { recursive: true });
      writeFileSync(path.join(project, 'node_modules', '@patchstack', 'connect', 'package.json'), JSON.stringify({ name: '@patchstack/connect', version: '0.6.1' }));
      const server = "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.get('/todos', (req, res) => res.json([]));\napp.listen(3000);\n";
      writeFileSync(path.join(project, 'server.js'), server);
      writeFileSync(path.join(project, '.patchstackrc.json'), JSON.stringify({ siteUuid: '00000000-0000-4000-8000-000000000001' }));
      const result = spawnSync(process.execPath, [bin, 'setup', '--no-probes'], {
        cwd: project,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: process.env.HOME, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off' },
      });

      expect(result.status).toBe(1);
      // A site on record needs the project's API key, so the run stops there rather than at the network.
      expect(result.stderr).toContain("Setup could not update this project's site on Patchstack: Patchstack needs this project's API key");
      expect(result.stderr).not.toContain('did not create a site');
      expect(result.stderr).toContain('(again, once the API key is set, to finish)');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('says plainly that setup did not finish when Patchstack cannot be added at all', () => {
    // An assistant reads this output and tells the person how it went. The install error can scroll past
    // in a long log, so the last line is the one that says it did not finish.
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-noinstall-'));
    const fakeBin = mkdtempSync(path.join(tmpdir(), 'ps-bin-fake-pnpm-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'shop', version: '1.0.0' }));
      writeFileSync(path.join(project, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      writeFileSync(path.join(fakeBin, 'pnpm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const result = spawnSync(process.execPath, [bin, 'setup', '--widget'], {
        cwd: project,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest' },
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('setup did not finish');
      expect(result.stdout.trimEnd().split('\n').at(-1)).toMatch(/^Setup did not finish, so Patchstack is not set up/);
      expect(existsSync(path.join(project, '.patchstackrc.json'))).toBe(false);
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  it('points at pnpm\'s own approval step when pnpm is holding installs for a build-script decision', () => {
    // pnpm refuses every install in such a project, so the add command would fail the same way again.
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-held-'));
    const fakeBin = mkdtempSync(path.join(tmpdir(), 'ps-bin-fake-pnpm-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'shop', version: '1.0.0' }));
      writeFileSync(path.join(project, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      const calls = path.join(fakeBin, 'calls.txt');
      writeFileSync(
        path.join(fakeBin, 'pnpm'),
        [
          '#!/bin/sh',
          `echo "$@" >> '${calls}'`,
          // pnpm records the package in the lockfile before it refuses, and leaves package.json without it.
          'echo "  \'@patchstack/connect@0.0.0\': {}" >> pnpm-lock.yaml',
          'echo "Error: ERR_PNPM_IGNORED_BUILDS" >&2',
          'echo "  × adding a new package" >&2',
          'echo "  ╰─▶ Ignored build scripts: esbuild@0.25.12, @scope/native@1.2.3" >&2',
          'echo "  help: Run \\"pnpm approve-builds\\" to pick which dependencies should be allowed to run scripts." >&2',
          'exit 1',
        ].join('\n') + '\n',
        { mode: 0o755 },
      );
      const result = spawnSync(process.execPath, [bin, 'setup', '--widget'], {
        cwd: project,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest' },
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('may run their build scripts: esbuild@0.25.12, @scope/native@1.2.3');
      expect(result.stderr).toContain('\n  pnpm approve-builds\n');
      expect(result.stderr).not.toContain('pnpm add @patchstack/connect');
      expect(result.stderr).not.toContain('Could not add Patchstack');
      // One attempt: asking again for a different version meets the same refusal.
      expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(1);
      expect(result.stdout.trimEnd().split('\n').at(-1)).toMatch(/^Setup did not finish, so Patchstack is not set up/);
      // A lockfile that names a package package.json does not makes `pnpm approve-builds` fail.
      expect(readFileSync(path.join(project, 'pnpm-lock.yaml'), 'utf8')).toBe("lockfileVersion: '9.0'\n");
      expect(result.stderr).toContain('setup put pnpm-lock.yaml back as it was');
      // The decision the person has to make comes first; the lockfile note is housekeeping after it.
      expect(result.stderr.indexOf('\n  pnpm approve-builds\n')).toBeLessThan(result.stderr.indexOf('setup put pnpm-lock.yaml back as it was'));
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  it('finishes with the newest version the project accepts when it refuses the one running', () => {
    // pnpm 11 and later skip a version published in the last day, so the release that `npx` just fetched is
    // often refused. Without a version the package manager picks one it allows, and that version's own setup
    // takes over, so the files written match the package the app imports.
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-older-'));
    const fakeBin = mkdtempSync(path.join(tmpdir(), 'ps-bin-fake-pnpm-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'shop', version: '1.0.0' }));
      writeFileSync(path.join(project, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      const installed = path.join(project, 'node_modules', '@patchstack', 'connect');
      // Refuses `add @patchstack/connect@<version>`; `add @patchstack/connect` installs an older stand-in whose
      // CLI records the arguments it was handed.
      writeFileSync(
        path.join(fakeBin, 'pnpm'),
        [
          '#!/bin/sh',
          'case "$2" in *@patchstack/connect@*) echo "ERR_PNPM_NO_MATURE_MATCHING_VERSION" >&2; exit 1;; esac',
          `mkdir -p '${installed}'`,
          `printf '%s' '{"name":"@patchstack/connect","version":"0.0.1","bin":{"patchstack-connect":"./cli.js"}}' > '${installed}/package.json'`,
          `printf '%s' 'require("fs").writeFileSync("handed.txt", process.argv.slice(2).join(" ")); console.log("older setup ran"); process.exit(0);' > '${installed}/cli.js'`,
          `printf '%s' '{"name":"shop","version":"1.0.0","dependencies":{"@patchstack/connect":"^0.0.1"}}' > '${project}/package.json'`,
          'exit 0',
        ].join('\n') + '\n',
        { mode: 0o755 },
      );
      const result = spawnSync(process.execPath, [bin, 'setup', '--widget'], {
        cwd: project,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest' },
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('setup continues with 0.0.1');
      expect(result.stdout).toContain('older setup ran');
      // The endpoint notice is the installed CLI's to print.
      expect(result.stderr).not.toContain('this run uses');
      expect(readFileSync(path.join(project, 'handed.txt'), 'utf8')).toBe('setup --widget');
      // The newer setup stopped at the hand-over: the older one is the only one that wrote anything.
      expect(existsSync(path.join(project, '.patchstackrc.json'))).toBe(false);
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  /**
   * `--dry-run` is how someone finds out what a scan would send before sending it, so a field the preview
   * omits is a field nobody gets to object to. The request body is built once and used for both, and this
   * drives the real bin to prove the preview is that body — including the address and name, which are the
   * two fields a reader is most likely to want to check.
   */
  it('previews every field a real post would send', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-dry-'));
    try {
      writeFileSync(
        path.join(project, 'package.json'),
        JSON.stringify({ name: 'example-app', version: '1.0.0' }),
      );
      copyFileSync(
        path.join(root, 'tests', 'fixtures', 'package-lock-v3.json'),
        path.join(project, 'package-lock.json'),
      );
      writeFileSync(path.join(project, 'index.html'), '<title>Recipe Box</title>');
      writeFileSync(
        path.join(project, '.patchstackrc.json'),
        JSON.stringify({
          siteUuid: '11111111-1111-4111-8111-111111111111',
          url: 'https://recipes.example.com',
        }),
      );

      const stdout = execFileSync('node', [bin, 'scan', '--dry-run'], {
        cwd: project,
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
        encoding: 'utf8',
      });

      // Said in prose before the preview, so it is noticed here rather than in the dashboard.
      expect(stdout).toContain('Reporting app address: https://recipes.example.com');
      expect(stdout).toContain('Reporting app name: "Recipe Box"');

      const preview = stdout.slice(stdout.indexOf('Payload preview:'));
      expect(preview).toContain('"url": "https://recipes.example.com"');
      expect(preview).toContain('"name": "Recipe Box"');
      expect(stdout).toContain('Environment: local (this machine)');
      expect(preview).toContain('"environment": "local"');
      expect(preview).toContain('"packages"');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  /**
   * A report the server refuses must not fail the build `scan` is hooked into, and must fail a direct run.
   *
   * Driven through the real bin against a local server that refuses everything, because the decision sits
   * between the network failure and the process exit code, and only the process can show both.
   */
  describe('a report the server refuses', () => {
    async function refusingServer(): Promise<{ endpoint: string; close: () => Promise<void> }> {
      const server = createServer((_req, res) => {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{"error":"unauthorized"}');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;

      return {
        endpoint: `http://127.0.0.1:${port}/monitor/pulse/manifest`,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
      };
    }

    // An existing site with no credential anywhere: the state a deploy is in when the credential file
    // stayed behind on the developer's machine.
    function projectWithSite(): string {
      const dir = mkdtempSync(path.join(tmpdir(), 'ps-bin-hook-'));
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'example-app', version: '1.0.0', dependencies: { axios: '^1.6.0', lodash: '^4.17.21' } }),
      );
      copyFileSync(path.join(root, 'tests', 'fixtures', 'package-lock-v3.json'), path.join(dir, 'package-lock.json'));
      writeFileSync(path.join(dir, '.patchstackrc.json'), JSON.stringify({ siteUuid: '11111111-1111-4111-8111-111111111111' }));

      return dir;
    }

    // The environment is built from scratch rather than inherited: the parent may itself be running under
    // a package manager, and the lifecycle name it exported is the very thing under test. Asynchronous
    // because the refusing server lives on this thread's event loop, and a blocking spawn would starve it.
    async function runScan(
      cwd: string,
      endpoint: string,
      lifecycleEvent?: string,
      extra: NodeJS.ProcessEnv = {},
    ): Promise<{ status: number; stderr: string }> {
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        PATCHSTACK_ENDPOINT: endpoint,
        PATCHSTACK_TIMEOUT_MS: '5000',
        ...extra,
      };
      if (lifecycleEvent !== undefined) env.npm_lifecycle_event = lifecycleEvent;

      try {
        const { stderr } = await promisify(execFile)('node', [bin, 'scan'], { cwd, env, encoding: 'utf8' });

        return { status: 0, stderr };
      } catch (err) {
        const failed = err as { code?: unknown; stderr?: unknown };

        return {
          status: typeof failed.code === 'number' ? failed.code : -1,
          stderr: typeof failed.stderr === 'string' ? failed.stderr : '',
        };
      }
    }

    it('exits 0 from a build hook and says what was not reported', async () => {
      const server = await refusingServer();
      const dir = projectWithSite();
      try {
        const result = await runScan(dir, server.endpoint, 'build');

        expect(result.status).toBe(0);
        expect(result.stderr).toContain('could not send the package list');
        expect(result.stderr).toContain('PATCHSTACK_API_KEY');
      } finally {
        await server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('clears a previous map identity before a prebuild continues', async () => {
      const server = await refusingServer();
      const dir = projectWithSite();
      const guardDir = path.join(dir, 'src', 'patchstack');
      mkdirSync(guardDir, { recursive: true });
      writeFileSync(
        path.join(guardDir, 'guard.ts'),
        'import { createProtection } from "@patchstack/connect/protect";\nimport rules from "./rules.json";\nvoid createProtection({ rules });\n',
      );
      writeFileSync(
        path.join(guardDir, 'rules.json'),
        JSON.stringify({
          _patchstack: { build_id: 'a'.repeat(64) },
          firewall: [],
          whitelists: [],
          whitelist_keys: {},
        }),
      );
      try {
        const result = await runScan(dir, server.endpoint, 'prebuild');
        const rules = JSON.parse(readFileSync(path.join(guardDir, 'rules.json'), 'utf8'));

        expect(result.status).toBe(0);
        expect(readBuildStamp(rules)).toBeNull();
      } finally {
        await server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('exits 0 from a postinstall `bun install` runs, which names no lifecycle event, with Patchstack unreachable', async () => {
      // A port nothing listens on: the connection is refused at once.
      const unreachable = 'http://127.0.0.1:9';
      for (const withSite of [true, false]) {
        const dir = projectWithSite();
        if (!withSite) rmSync(path.join(dir, '.patchstackrc.json'));
        try {
          const bun = { npm_config_user_agent: 'bun/1.3.14 npm/? node/v24.3.0 darwin arm64', npm_package_json: path.join(dir, 'package.json') };
          const result = await runScan(dir, unreachable, undefined, bun);
          expect(result.status, result.stderr).toBe(0);
          expect(result.stderr).toContain('continuing the build');
          // Run directly, the same failure still exits 1.
          expect((await runScan(dir, unreachable)).status).toBe(1);
          // So does a bin Bun runs directly, which names the `run-script` command.
          expect((await runScan(dir, unreachable, undefined, { ...bun, npm_command: 'run-script' })).status).toBe(1);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    });

    it('exits 1 for the same refusal when run directly', async () => {
      const server = await refusingServer();
      const dir = projectWithSite();
      try {
        const result = await runScan(dir, server.endpoint);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('(UNAUTHORIZED)');
        expect(result.stderr).not.toContain('continuing the build');
      } finally {
        await server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  /** A direct scan ends on the same four-step checklist as `guide` and `setup`, filled in from this report. */
  describe('the progress checklist a scan ends on', () => {
    const SITE = '22222222-2222-4222-8222-222222222222';
    const TOKEN = JSON.stringify({ access_token: 'synthetic-token', expires_in: 3600 });

    async function acceptingServer(
      claim?: Record<string, unknown>,
    ): Promise<{ endpoint: string; close: () => Promise<void> }> {
      const server = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          // Provisioning issues the site's key, as the API does: without it, later reports are not sent.
          if (req.url?.endsWith('/token')) return void res.end(TOKEN);
          res.end(JSON.stringify({ uuid: SITE, stored: true, manifest_id: 7, checksum: 'abc', api_key: 'a-secret-40-chars-long-enough-for-this-1', ...(claim ? { claim } : {}) }));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;

      return {
        endpoint: `http://127.0.0.1:${port}/monitor/pulse/manifest`,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
      };
    }

    function freshProject(): string {
      const dir = mkdtempSync(path.join(tmpdir(), 'ps-bin-progress-'));
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'example-app', version: '1.0.0', dependencies: { '@patchstack/connect': '^0.5.0', axios: '^1.6.0' } }),
      );
      copyFileSync(path.join(root, 'tests', 'fixtures', 'package-lock-v3.json'), path.join(dir, 'package-lock.json'));
      writeFileSync(path.join(dir, 'index.html'), '<html><body></body></html>');
      return dir;
    }

    async function scan(cwd: string, endpoint: string, extra: NodeJS.ProcessEnv = {}, args: string[] = []): Promise<string> {
      return run(cwd, endpoint, ['scan', ...args], extra);
    }

    async function run(cwd: string, endpoint: string, args: string[], extra: NodeJS.ProcessEnv = {}): Promise<string> {
      const { stdout } = await promisify(execFile)('node', [bin, ...args], {
        cwd,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, PATCHSTACK_ENDPOINT: endpoint, ...extra },
        encoding: 'utf8',
      });
      return stdout;
    }

    it.each(['current', 'stale', 'unchecked'] as const)('keeps map readiness and %s activation visible in setup and its summary', async activation => {
      const secret = 'synthetic-setup-report-key-1234';
      let buildId: string | null = null;
      const server = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          void (async () => {
            if (req.url === '/preview') {
              const response = await activationResponse(new Request('http://localhost/preview', {
                method: req.method, headers: req.headers as Record<string, string>,
              }), secret, () => ({ siteUuid: SITE, buildId: activation === 'stale' ? 'b'.repeat(64) : buildId,
                mapRules: 'pending', matched: true, source: { ok: true }, rules: { request: 0, response: 0, scopedBlocking: 0 },
              }));
              res.writeHead(response?.status ?? 400, response ? Object.fromEntries(response.headers) : {});
              res.end(response ? await response.text() : '');
              return;
            }
            res.setHeader('Content-Type', 'application/json');
            if (req.url?.endsWith('/token')) res.end(JSON.stringify({ access_token: 'synthetic-token', expires_in: 3600 }));
            else if (req.url?.includes('/input-map/')) res.end(JSON.stringify({ result: 'stored', revision: 1 }));
            else if (req.url?.includes('/rules/')) {
              buildId = typeof req.headers['x-patchstack-build'] === 'string' ? req.headers['x-patchstack-build'] : null;
              if (buildId) {
                res.setHeader('X-Patchstack-Build-Match', 'match');
                res.setHeader('X-Patchstack-Build-ID', buildId);
                res.setHeader('X-Patchstack-Map-Rules', 'ready');
              }
              res.end(JSON.stringify({ firewall: [], whitelists: [], whitelist_keys: {} }));
            } else res.end(JSON.stringify({ uuid: SITE, api_key: 'a-secret-40-chars-long-enough-for-this-1', stored: true, manifest_id: 7, checksum: 'abc' }));
          })().catch(() => { res.statusCode = 500; res.end(); });
        });
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const dir = freshProject();
      try {
        writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', dependencies: { '@patchstack/connect': '^0.5.0', express: '^4.21.2' } }));
        writeFileSync(path.join(dir, 'server.js'), "import express from 'express';\nconst app = express();\napp.use(express.json());\napp.post('/contact', (req, res) => res.json({message:req.body.message}));\napp.listen(3000);\n");
        const output = await run(dir, `${base}/monitor/pulse/manifest`, ['setup', ...(activation === 'unchecked' ? [] : ['--runtime-url', `${base}/preview`])], { PATCHSTACK_API_KEY: secret });
        const sections = output.split('──── Summary ────');
        expect(sections).toHaveLength(2);
        expect(buildId, output).not.toBeNull();
        expect(buildId).toMatch(/^[a-f0-9]{64}$/);
        for (const section of sections) {
          expect(section).toContain('Rules for this app are ready (none currently apply). This does not confirm active blocking.');
          expect(section).not.toContain('Restart your app to turn protection on');
          if (activation === 'current') {
            expect(section).toContain('Protection answered at the checked URL with the current app map. Rules: pending');
            expect(section).toContain('This does not prove blocking or protection on other URLs.');
          } else {
            expect(section).not.toContain('Protection answered at the checked URL');
          }
        }
        // An activation the check could not confirm is for the assistant to act on: the report says it, the
        // summary for the person does not.
        if (activation !== 'current') {
          const pending = activation === 'stale' ? 'its loaded map is absent or different' : 'Protection has not been checked in a running app yet';
          expect(sections[0]).toContain(pending);
          expect(sections[1]).not.toContain(pending);
        }
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('counts the package versions it sent, as the dashboard does, not the package names', async () => {
      const server = await acceptingServer();
      const dir = freshProject();
      try {
        const stdout = await scan(dir, server.endpoint, {}, ['--verbose']);

        const [, versions, names] = stdout.match(/Found (\d+) package versions across (\d+) packages/) ?? [];
        expect(Number(versions)).toBeGreaterThan(Number(names));
        expect(stdout).toContain(`Checked ${versions} packages`);
        expect(stdout).not.toContain(`Checked ${names} packages`);
      } finally {
        await server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('marks the local sync done and names connecting as the one next step', async () => {
      const server = await acceptingServer();
      const dir = freshProject();
      try {
        const stdout = await scan(dir, server.endpoint);

        expect(stdout).toContain(' ✔ Patchstack installed');
        expect(stdout).toContain(' ✘ Connect your Patchstack account');
        expect(stdout).toContain(' ✔ Packages checked on this computer');
        expect(stdout).toContain(' ✘ Deploy to protect your live app');
        expect(stdout.match(/Next: /g)).toHaveLength(1);
        expect(stdout).toContain('Next: connect your Patchstack account');
        expect(stdout).toContain(`/monitor/claim?site=${SITE}`);
        // What a run did is printed only with --verbose; the file shows it happened.
        expect(readFileSync(path.join(dir, 'index.html'), 'utf8')).toContain('patchstack-widget');
        expect(stdout).not.toContain('Not connected to your Patchstack account');
        expect(stdout).not.toMatch(/report a vulnerability/i);
      } finally {
        await server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('lists the key file in .vercelignore when the scan saves the key, with nothing naming Vercel', async () => {
      const server = await acceptingServer();
      const dir = freshProject();
      try {
        const stdout = await scan(dir, server.endpoint, {}, ['--verbose']);

        expect(readFileSync(path.join(dir, '.patchstackrc.local.json'), 'utf8')).toContain('apiKey');
        expect(readFileSync(path.join(dir, '.vercelignore'), 'utf8').split('\n')).toContain('.patchstackrc.local.json');
        expect(stdout).toContain('.vercelignore');
        expect(stdout).not.toContain('could be uploaded');
      } finally {
        await server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('says so when it could not add the key file to .vercelignore', async () => {
      const server = await acceptingServer();
      const dir = freshProject();
      mkdirSync(path.join(dir, '.vercelignore'));
      try {
        const stdout = await scan(dir, server.endpoint);

        expect(stdout).toContain('Your API key could be uploaded by a Vercel CLI deploy');
        expect(stdout).toContain('Add .patchstackrc.local.json to .vercelignore before you run npx vercel.');
      } finally {
        await server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('reports a production scan without ticking the deploy the dashboard has not seen', async () => {
      const server = await acceptingServer();
      const dir = freshProject();
      try {
        const stdout = await scan(dir, server.endpoint, { PATCHSTACK_ENVIRONMENT: 'production' });

        expect(stdout).toContain(' ✔ Packages checked in your live build');
        expect(stdout).toContain(' ✘ Deploy to protect your live app');
        expect(stdout).toContain('Ticks once Patchstack sees your live app.');
      } finally {
        await server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('tells Patchstack a command ran when it sent nothing else, once, by the site UUID', async () => {
      const requests: Array<{ line: string; command: string | undefined; key: string | undefined; body: string }> = [];
      const server = createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk.toString(); });
        req.on('end', () => {
          requests.push({ line: `${req.method} ${req.url}`, command: req.headers['x-patchstack-command'] as string | undefined, key: req.headers['x-patchstack-key'] as string | undefined, body });
          res.writeHead(204);
          res.end();
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/monitor/pulse/manifest`;
      const dir = freshProject();
      writeFileSync(path.join(dir, '.patchstackrc.json'), JSON.stringify({ siteUuid: SITE }));
      try {
        await expect(run(dir, endpoint, ['summary'])).rejects.toThrow();
        expect(requests).toEqual([
          { line: `POST /monitor/pulse/run/${SITE}`, command: 'summary', key: 'none', body: JSON.stringify({ exit_code: 1 }) },
        ]);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('sends nothing from a hosted builder copy without the key, and lets its install go on', async () => {
      const requests: string[] = [];
      const server = createServer((req, res) => {
        requests.push(`${req.method} ${req.url}`);
        req.resume();
        req.on('end', () => { res.writeHead(500); res.end(); });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/monitor/pulse/manifest`;
      const builder = freshProject();
      const pkg = JSON.parse(readFileSync(path.join(builder, 'package.json'), 'utf8'));
      writeFileSync(path.join(builder, 'package.json'), JSON.stringify({ ...pkg, devDependencies: { 'lovable-tagger': '^1.1.7' } }));
      writeFileSync(path.join(builder, '.patchstackrc.json'), JSON.stringify({ siteUuid: SITE }));
      const plain = freshProject();
      writeFileSync(path.join(plain, '.patchstackrc.json'), JSON.stringify({ siteUuid: SITE }));
      try {
        await expect(scan(builder, endpoint)).resolves.toBeDefined();
        await expect(scan(plain, endpoint)).rejects.toThrow();
        // Only each run's notice that it ran: nothing a key would have been needed for.
        expect(requests.filter((r) => r.startsWith('POST') && !r.includes('/monitor/pulse/run/'))).toEqual([]);
        expect(requests.filter((r) => r.includes('/monitor/pulse/run/'))).toHaveLength(2);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(builder, { recursive: true, force: true });
        rmSync(plain, { recursive: true, force: true });
      }
    });

    it('keeps scan reports and built HTML consistent as a project moves between deployment tiers', async () => {
      const bodies: Record<string, unknown>[] = [];
      const server = createServer((req, res) => {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk.toString(); });
        req.on('end', () => {
          // The ownership lookup a scan makes after a stored manifest; it carries no body.
          if (req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ state: 'claimable' }));
            return;
          }
          // The key's token exchange, which carries no report.
          if (req.url?.endsWith('/token')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ access_token: 'synthetic-token', expires_in: 3600 }));
            return;
          }
          bodies.push(JSON.parse(raw) as Record<string, unknown>);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ uuid: SITE, api_key: 'a-secret-40-chars-long-enough-for-this-1', stored: true, checksum: 'abc' }));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const endpoint = `http://127.0.0.1:${port}/monitor/pulse/manifest`;
      const dir = freshProject();
      mkdirSync(path.join(dir, 'dist'));
      const page = path.join(dir, 'dist', 'index.html');
      writeFileSync(page, '<html><head></head><body></body></html>');
      const cases: { env: NodeJS.ProcessEnv; tier: string; platform?: string }[] = [
        { env: {}, tier: 'local' },
        { env: { VERCEL_TARGET_ENV: 'production' }, tier: 'production', platform: 'vercel' },
        { env: { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'staging' }, tier: 'sandbox', platform: 'vercel' },
        { env: { NETLIFY: 'true', CONTEXT: 'production' }, tier: 'production', platform: 'netlify' },
        { env: { NETLIFY: 'true', CONTEXT: 'production', NETLIFY_DEV: 'true' }, tier: 'local' },
        { env: { NETLIFY_PREVIEW_SERVER: 'true' }, tier: 'sandbox', platform: 'netlify' },
        { env: { PATCHSTACK_ENVIRONMENT: 'production' }, tier: 'production' },
        { env: { PATCHSTACK_ENVIRONMENT: 'sandbox' }, tier: 'sandbox' },
        { env: { VERCEL: '1', GITHUB_ACTIONS: 'true', GITHUB_REF_NAME: 'main' }, tier: 'local' },
      ];
      try {
        for (const { env, tier, platform } of cases) {
          bodies.length = 0;
          await scan(dir, endpoint, env);
          await run(dir, endpoint, ['mark-build'], env);
          expect(bodies).toHaveLength(2);
          expect(bodies[0].environment).toBe(tier);
          expect(bodies[1].environment).toBe(tier);
          expect(bodies[1].marker).toBe(tier === 'production' ? 'stamped' : 'withheld');
          expect(readFileSync(page, 'utf8').includes('__PATCHSTACK_PROD__')).toBe(tier === 'production');
          if (platform) expect(bodies[0].hosting).toMatchObject({ platform });
          expect(JSON.parse(readFileSync(path.join(dir, '.patchstackrc.json'), 'utf8'))).not.toHaveProperty('environment');
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

    it('marks the site connected when the claim token connected it', async () => {
      const server = await acceptingServer({ state: 'claimed' });
      const dir = freshProject();
      try {
        const stdout = await scan(dir, server.endpoint, {}, ['--claim-token', 'tok-123']);

        expect(stdout).toContain(' ✔ Connected to your Patchstack account');
        expect(stdout).toContain('Next: deploy to protect your live app');
        expect(stdout).not.toContain('/monitor/claim?site=');
      } finally {
        await server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('marks the site connected once Patchstack says it has an owner, and stops asking after that', async () => {
      const lookups: string[] = [];
      const server = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (req.method === 'GET') {
            lookups.push(req.url ?? '');
            res.end(JSON.stringify({ state: 'owned-by-other' }));
            return;
          }
          if (req.url?.endsWith('/token')) return void res.end(TOKEN);
          res.end(JSON.stringify({ uuid: SITE, api_key: 'a-secret-40-chars-long-enough-for-this-1', stored: true, manifest_id: 7, checksum: 'abc' }));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const endpoint = `http://127.0.0.1:${port}/monitor/pulse/manifest`;
      const dir = freshProject();
      try {
        const first = await scan(dir, endpoint);

        expect(first).toContain(' ✔ Connected to your Patchstack account');
        expect(first).not.toContain('/monitor/claim?site=');
        expect(lookups).toEqual([`/monitor/claim/preview?site=${SITE}`]);
        const saved = JSON.parse(readFileSync(path.join(dir, '.patchstackrc.json'), 'utf8')) as Record<string, unknown>;
        expect(saved).toMatchObject({ siteUuid: SITE, claimed: true });
        expect(saved).not.toHaveProperty('claimUrl');

        const second = await scan(dir, endpoint);
        expect(second).toContain(' ✔ Connected to your Patchstack account');
        expect(lookups).toHaveLength(1);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      }
    });

    describe('status', () => {
      async function statusServer(answer: { claim: number | string; settings: number; reason?: string }) {
        const server = createServer((req, res) => {
          req.resume();
          req.on('end', () => {
            if (req.url?.startsWith('/monitor/claim/preview')) {
              const ok = typeof answer.claim === 'string';
              res.writeHead(ok ? 200 : (answer.claim as number), { 'Content-Type': 'application/json' });
              res.end(ok ? JSON.stringify({ state: answer.claim }) : '{}');
              return;
            }
            res.writeHead(answer.settings, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ reason: answer.reason }));
          });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as AddressInfo;
        return {
          origin: `http://127.0.0.1:${port}`,
          endpoint: `http://127.0.0.1:${port}/monitor/pulse/manifest`,
          close: () => new Promise<void>((resolve) => server.close(() => resolve())),
        };
      }

      async function status(answer: { claim: number | string; settings: number }, extra: NodeJS.ProcessEnv = {}) {
        const server = await statusServer(answer);
        const dir = freshProject();
        writeFileSync(path.join(dir, '.patchstackrc.json'), JSON.stringify({ siteUuid: SITE }));
        try {
          return { stdout: await run(dir, server.endpoint, ['status'], extra), link: `${server.origin}/monitor/claim?site=${SITE}` };
        } finally {
          await server.close();
          rmSync(dir, { recursive: true, force: true });
        }
      }

      it('gives a site with no owner its connect link', async () => {
        const { stdout, link } = await status({ claim: 'claimable', settings: 200 });
        expect(stdout).toContain(`Connect link:  ${link}`);
        expect(stdout).toContain('Connected:     not yet. Open the link above');
        expect(stdout).not.toContain('Dashboard');
      });

      it('gives a connected site the same link, as its dashboard link', async () => {
        const { stdout, link } = await status({ claim: 'owned-by-other', settings: 200 });
        expect(stdout).toContain(`Dashboard link: ${link}`);
        expect(stdout).toContain('Connected:     yes, to a Patchstack account');
        expect(stdout).not.toContain('Connect link');
      });

      it('keeps the connect link when the connection could not be checked', async () => {
        const { stdout, link } = await status({ claim: 500, settings: 500 });
        expect(stdout).toContain(`Connect link:  ${link}`);
        expect(stdout).toContain('Connected:     could not be verified. Not connected yet? Open the link above.');
      });

      it('gives a removed site no link', async () => {
        const { stdout } = await status({ claim: 500, settings: 404 });
        expect(stdout).not.toContain('/monitor/claim?site=');
        expect(stdout).toContain('Connected:     could not be verified.\n');
        expect(stdout).toContain('Site status:   removed from Patchstack');
      });

      it('says a re-connected site moved to another copy, without offering to uninstall', async () => {
        const { stdout } = await status({ claim: 500, settings: 404, reason: 'reconnected' });
        expect(stdout).toContain('Site status:   re-connected from another copy of the app');
        expect(stdout).toContain('npx @patchstack/connect setup');
        expect(stdout).not.toContain('Uninstalling');
        expect(stdout).not.toContain('Connected:');
        expect(stdout).not.toContain('/monitor/claim?site=');
      });

      it('says a local environment is not the live app, and leaves a production one as it is', async () => {
        const local = await status({ claim: 'claimable', settings: 200 }, { PATCHSTACK_ENVIRONMENT: 'local' });
        expect(local.stdout).toContain('Environment: local (where this command runs, not your live app)');
        const production = await status({ claim: 'claimable', settings: 200 }, { PATCHSTACK_ENVIRONMENT: 'production' });
        expect(production.stdout).toContain('Environment: production\n');
      });

      it('sends nobody to an endpoint that only a committed file names', async () => {
        const server = await statusServer({ claim: 'claimable', settings: 200 });
        const dir = freshProject();
        writeFileSync(path.join(dir, '.patchstackrc.json'), JSON.stringify({ siteUuid: SITE, endpoint: server.endpoint }));
        try {
          const { stdout } = await promisify(execFile)('node', [bin, 'status'], {
            cwd: dir,
            env: { PATH: process.env.PATH, HOME: process.env.HOME },
            encoding: 'utf8',
          });
          expect(stdout).not.toContain('/monitor/claim?site=');
          expect(stdout).toContain('Connected:     could not be verified.\n');
        } finally {
          await server.close();
          rmSync(dir, { recursive: true, force: true });
        }
      });
    });

    /**
     * The default output is read by people who do not write code. The technical words are still there for
     * whoever needs them, behind --verbose.
     */
    it('answers "done" with the one next step: the link until connected, then going live', async () => {
      let owner = 'claimable';
      const server = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (req.method === 'GET') {
            res.end(JSON.stringify({ state: owner }));
            return;
          }
          if (req.url?.endsWith('/token')) return void res.end(TOKEN);
          res.end(JSON.stringify({ uuid: SITE, api_key: 'a-secret-40-chars-long-enough-for-this-1', stored: true, manifest_id: 7, checksum: 'abc' }));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const endpoint = `http://127.0.0.1:${port}/monitor/pulse/manifest`;
      const dir = freshProject();
      try {
        await scan(dir, endpoint);

        const waiting = await run(dir, endpoint, ['next']);
        expect(waiting).toContain("### ⏳ Your Patchstack account isn't connected yet");
        expect(waiting).toContain(`/monitor/claim?site=${SITE}`);
        expect(waiting.trimEnd().endsWith("When you've connected, say **done**.")).toBe(true);

        owner = 'owned-by-you';
        const connected = await run(dir, endpoint, ['next']);
        expect(connected).toContain('### ✅ Your Patchstack account is connected');
        expect(connected).toContain('Where is your app hosted? Say its name: Vercel, Netlify');
        expect(connected).not.toContain('a-secret-40-chars');
        expect(JSON.parse(readFileSync(path.join(dir, '.patchstackrc.json'), 'utf8'))).toMatchObject({ claimed: true });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      }
    });

    describe('plain by default, technical with --verbose', () => {
      const BANNED = [
        /manifest/i,
        /checksum/i,
        /uuid/i,
        /endpoint/i,
        /lockfile/i,
        /provision/i,
        /\bguard\b/i,
        /adapter/i,
        /\bseam\b/i,
        /scaffold/i,
        /marker/i,
        /npm ecosystem/i,
        /environment_source/i,
        /Reporting app name/,
        /Environment: /,
        /patchstack protect:/,
        /Tell the user/,
        /jargon/i,
      ];

      function expectPlain(output: string): void {
        // File names and commands in backticks are named as they are; the words around them must be plain.
        const prose = output.replace(/`[^`\n]*`/g, '');
        for (const word of BANNED) expect(prose, String(word)).not.toMatch(word);
      }

      it('keeps scan, setup and guide free of technical words', async () => {
        const server = await acceptingServer();
        const dir = freshProject();
        try {
          const fresh = await run(dir, server.endpoint, ['guide']);
          expectPlain(fresh.slice(0, fresh.indexOf('———— Full reference guide')));
          expectPlain(await scan(dir, server.endpoint));
          const setup = await run(dir, server.endpoint, ['setup']);
          expect(setup).toContain('Patchstack checked');
          expect(setup).not.toContain('Done\n');
          expect(setup).not.toContain('1/3');
          expectPlain(setup);
          const guide = await run(dir, server.endpoint, ['guide']);
          expectPlain(guide.slice(0, guide.indexOf('———— Full reference guide')));
          expectPlain(await scan(dir, server.endpoint, { PATCHSTACK_ENVIRONMENT: 'production' }));
        } finally {
          await server.close();
          rmSync(dir, { recursive: true, force: true });
        }
      });

      describe('the slim setup', () => {
        const CONCISE = {};
        const readConfig = (dir: string): Record<string, unknown> =>
          JSON.parse(readFileSync(path.join(dir, '.patchstackrc.json'), 'utf8')) as Record<string, unknown>;

        it('tells a browser-only app it has no server, and adds no protection files or server steps', async () => {
          const server = await acceptingServer();
          const dir = freshProject();
          try {
            const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
            writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...manifest, scripts: { build: 'vite build' }, devDependencies: { vite: '^5.4.1' } }));
            writeFileSync(path.join(dir, 'index.html'), '<html><body><script type="module" src="/src/main.js"></script></body></html>');
            mkdirSync(path.join(dir, 'src'));
            writeFileSync(path.join(dir, 'src', 'main.js'), 'document.body.append("hello");\n');

            const setup = await run(dir, server.endpoint, ['setup'], CONCISE);

            expect(setup).toContain('  ℹ This project has no server, so Patchstack checks its packages. Blocking attacks needs a server.');
            expect(setup).toContain(' ✘ Publish your app');
            expect(setup).not.toMatch(/running app|only reported, not blocked|protection files|protect your live app/);
            expect(existsSync(path.join(dir, 'src', 'patchstack'))).toBe(false);

            const check = await run(dir, server.endpoint, ['protect', '--check']);
            expect(check).toContain('no guard to wire — this project has no request path');
          } finally {
            await server.close();
            rmSync(dir, { recursive: true, force: true });
          }
        });

        it.each(['server.js', 'server.mjs'])('does not tell an app with a Node http server in %s that it has no server', async (file) => {
          const server = await acceptingServer();
          const dir = freshProject();
          try {
            writeFileSync(path.join(dir, file), "import http from 'node:http';\nhttp.createServer((req, res) => res.end('ok')).listen(3000);\n");

            const setup = await run(dir, server.endpoint, ['setup'], CONCISE);

            expect(setup).toContain(' ✘ Protection is not wired into your server yet');
            expect(setup).not.toMatch(/needs a server|No server was found/);
          } finally {
            await server.close();
            rmSync(dir, { recursive: true, force: true });
          }
        });

        it('protects a new project first, offers the widget at the end, and stays free of technical words', async () => {
          const server = await acceptingServer();
          const dir = freshProject();
          try {
            const setup = await run(dir, server.endpoint, ['setup'], CONCISE);

            expect(setup).toContain('Patchstack checked');
            expect(setup).not.toContain('Done\n');
            expect(setup).toContain(' ✔ Patchstack installed');
            expect(setup).toContain(`/monitor/claim?site=${SITE}`);
            expect(setup).toContain('npx @patchstack/connect widget');
            expect(setup.slice(setup.indexOf('──── Summary ────'))).toContain(WIDGET_OFFER);
            expect(readFileSync(path.join(dir, 'index.html'), 'utf8')).not.toContain('patchstack-widget');
            // Offered once: a later run finds a project that has already been asked.
            expect(await run(dir, server.endpoint, ['setup'], CONCISE)).not.toContain(WIDGET_OFFER);
            expect(setup).not.toMatch(/attack-surface|rule lookup/i);
            // Run outside a terminal, as an assistant runs it: the message to pass on comes last.
            expect(setup).toContain(SUMMARY_INTRO + '\n──── Summary ────\n```\n████████  P A T C H S T A C K\n▄▄▄▄▀▀▀▀\n```\n\n### 🛡️ Checked ');
            // The very last line, the one an assistant is surest to read, says who the summary is for and carries the link.
            const last = setup.trimEnd().split('\n').at(-1) ?? '';
            expect(last).toMatch(/^The summary above is for the person\. Their link to connect their Patchstack account: /);
            expect(last).toContain(`/monitor/claim?site=${SITE}`);
            // Only a hosted builder's project is asked to read its files back first.
            expect(setup).not.toContain(BUILDER_SAVED_CHECK);
            // The coloured banner is for a person's terminal; piped output carries only the summary's two-line mark.
            expect(setup).not.toContain("Checking your app's packages for known vulnerabilities");
            expectPlain(setup);
            expect(readFileSync(path.join(dir, 'index.html'), 'utf8')).not.toContain('patchstack-widget');
            expect(readConfig(dir).widget).toBe(false);
          } finally {
            await server.close();
            rmSync(dir, { recursive: true, force: true });
          }
        });

        it("asks the assistant in a hosted builder to check setup's files were kept", async () => {
          // The files setup writes reach the project only if the builder keeps them. doctor reads them back,
          // so the line before the closing line names it.
          const server = await acceptingServer();
          const dir = freshProject();
          try {
            const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
            writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, devDependencies: { 'lovable-tagger': '^1.1.7' } }));
            const setup = await run(dir, server.endpoint, ['setup', '--widget'], CONCISE);
            const lines = setup.trimEnd().split('\n');

            expect(lines.at(-2)).toBe(BUILDER_SAVED_CHECK);
            expect(lines.at(-1)).toMatch(/^The summary above is for the person\. Their link to connect their Patchstack account: /);
            expectPlain(setup);
          } finally {
            await server.close();
            rmSync(dir, { recursive: true, force: true });
          }
        });

        it('keeps the summary, says what changed in it, and prints it again with summary', async () => {
          const server = await acceptingServer();
          const dir = freshProject();
          try {
            const setup = await run(dir, server.endpoint, ['setup', '--widget'], CONCISE);
            // The summary is what sits between its heading and the closing line for the assistant.
            const summary = setup.slice(setup.indexOf('──── Summary ────'), setup.lastIndexOf('\n\nThe summary above is for the person'));

            expect(summary).toContain("**Reload your app's preview page.** The Patchstack widget appears in a bottom corner of the page.");
            expect(summary).toContain('Your API key is in `.patchstackrc.local.json`: git ignores it, so never share it.');
            expect(summary).toContain(`When you've connected, say **done**.`);
            // Every file setup changed is still listed for the person, in the report above the summary.
            const report = setup.slice(0, setup.indexOf('──── Summary ────'));
            expect(report).toContain('Changed\n');
            expect(report).toContain('  `index.html`: the Patchstack widget');
            expect(report).toContain('  `.patchstackrc.json`: site ID and connect link, safe to commit');
            // A project with no server still gets the protection files; they are listed, not left for the person to find.
            expect(report).toContain('`patchstack/rules.json`: protection files, for when your app has a server');
            expect(readFileSync(path.join(dir, '.patchstack', 'summary.md'), 'utf8')).toBe(`${summary.slice(summary.indexOf('\n') + 1).trimEnd()}\n`);
            const again = await run(dir, server.endpoint, ['summary'], CONCISE);
            const body = (text: string) => text.slice(text.indexOf('Setup is finished.'), text.lastIndexOf('\n\nThe summary above is for the person'));
            expect(body(again)).toBe(body(setup));
            expect(again.trimEnd().split('\n').at(-1)).toMatch(/^The summary above is for the person/);
          } finally {
            await server.close();
            rmSync(dir, { recursive: true, force: true });
          }
        });

        it("names the entries to add when the app's Content-Security-Policy leaves the widget out", async () => {
          // helmet sends a policy by default, and under it the browser blocks the widget with nothing on the
          // page to say so. Setup names the entries to add; a plain scan reads the lockfile, not the server.
          const server = await acceptingServer();
          const dir = freshProject();
          try {
            const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
            writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, dependencies: { ...pkg.dependencies, helmet: '^8.0.0' } }));
            const setup = await run(dir, server.endpoint, ['setup', '--widget'], CONCISE);

            expect(setup).toContain("Your app's Content-Security-Policy may block the Patchstack widget");
            expect(setup).toContain("script-src 'self' https://cdn.patchstack.com");
            expect(setup).toContain(`connect-src 'self' ${new URL(server.endpoint).origin}`);
            expectPlain(setup);
            expect(await scan(dir, server.endpoint)).not.toContain('Content-Security-Policy');
          } finally {
            await server.close();
            rmSync(dir, { recursive: true, force: true });
          }
        });

        it('ends a setup the claim token connected on the dashboard link Patchstack sent', async () => {
          const dashboardUrl = 'https://app.example.com/site/123/monitoring';
          const server = await acceptingServer({ state: 'claimed', site_id: 123, dashboard_url: dashboardUrl });
          const dir = freshProject();
          try {
            const setup = await run(dir, server.endpoint, ['setup', '--claim-token', 'tok-123'], CONCISE);
            const summary = setup.slice(setup.indexOf('──── Summary ────'), setup.lastIndexOf('\n\nThe summary above is for the person'));

            expect(summary).toContain(`See what Patchstack found in your dashboard: ${dashboardUrl}`);
            expect(setup.trimEnd().split('\n').at(-1)).toBe(
              `The summary above is for the person. Their Patchstack dashboard: ${dashboardUrl}`,
            );
            // The connect link is dropped once the site has an owner, so the file is not said to hold one.
            expect(readConfig(dir)).not.toHaveProperty('claimUrl');
            expect(setup).toContain('`.patchstackrc.json`: site ID, safe to commit');

            const again = await run(dir, server.endpoint, ['summary'], CONCISE);
            expect(again).toContain(`See what Patchstack found in your dashboard: ${dashboardUrl}`);
            expect(again.trimEnd().split('\n').at(-1)).toMatch(/Their Patchstack dashboard: .*\/monitor\/claim\?site=/);
          } finally {
            await server.close();
            rmSync(dir, { recursive: true, force: true });
          }
        });

        it('gives a site that already has an owner the link that takes its owner to it', async () => {
          const server = createServer((req, res) => {
            req.resume();
            req.on('end', () => {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              if (req.method === 'GET') {
                res.end(JSON.stringify({ state: 'owned-by-you' }));
                return;
              }
              if (req.url?.endsWith('/token')) return void res.end(TOKEN);
              res.end(JSON.stringify({ uuid: SITE, api_key: 'a-secret-40-chars-long-enough-for-this-1', stored: true, manifest_id: 7, checksum: 'abc' }));
            });
          });
          await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
          const { port } = server.address() as AddressInfo;
          const endpoint = `http://127.0.0.1:${port}/monitor/pulse/manifest`;
          const dir = freshProject();
          try {
            const setup = await run(dir, endpoint, ['setup'], CONCISE);
            const link = `http://127.0.0.1:${port}/monitor/claim?site=${SITE}`;

            expect(setup).toContain(`See what Patchstack found in your dashboard: ${link}`);
            expect(setup.trimEnd().split('\n').at(-1)).toBe(
              `The summary above is for the person. Their Patchstack dashboard: ${link}`,
            );
          } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            rmSync(dir, { recursive: true, force: true });
          }
        });

        it('does not offer the widget to a project with no page to put it on', async () => {
          const server = await acceptingServer();
          const dir = freshProject();
          try {
            rmSync(path.join(dir, 'index.html'));
            const setup = await run(dir, server.endpoint, ['setup'], CONCISE);

            expect(setup).toContain('──── Summary ────');
            expect(setup).not.toContain(WIDGET_OFFER);
          } finally {
            await server.close();
            rmSync(dir, { recursive: true, force: true });
          }
        });

        it('adds the widget when setup is asked for it', async () => {
          const server = await acceptingServer();
          const dir = freshProject();
          try {
            const setup = await run(dir, server.endpoint, ['setup', '--widget'], CONCISE);

            expect(readFileSync(path.join(dir, 'index.html'), 'utf8')).toContain('patchstack-widget');
            expect(readConfig(dir).widget).toBe(true);
            expect(setup).not.toContain('npx @patchstack/connect widget');
            expect(setup).not.toContain(WIDGET_OFFER);
          } finally {
            await server.close();
            rmSync(dir, { recursive: true, force: true });
          }
        });

        it('leaves the widget on a project that already has a site', async () => {
          const server = await acceptingServer();
          const dir = freshProject();
          try {
            await scan(dir, server.endpoint);
            await run(dir, server.endpoint, ['setup'], CONCISE);

            expect(readFileSync(path.join(dir, 'index.html'), 'utf8')).toContain('patchstack-widget');
            expect(readConfig(dir).widget).toBeUndefined();
          } finally {
            await server.close();
            rmSync(dir, { recursive: true, force: true });
          }
        });
      });

      it.each([
        ['pnpm', 'sandbox', 'patchstack-connect dev -- vite'],
        ['pnpm', 'local', 'vite'],
        ['npm', 'sandbox', 'vite'],
      ])('setup on a %s project in a %s environment leaves the dev script as "%s"', async (manager, environment, expected) => {
        const server = await acceptingServer();
        const dir = freshProject();
        try {
          const file = path.join(dir, 'package.json');
          const pkg = JSON.parse(readFileSync(file, 'utf8')) as { scripts?: Record<string, string> };
          writeFileSync(file, JSON.stringify({ ...pkg, packageManager: `${manager}@10.0.0`, scripts: { ...pkg.scripts, dev: 'vite' } }));
          await run(dir, server.endpoint, ['setup'], { PATCHSTACK_ENVIRONMENT: environment });

          expect((JSON.parse(readFileSync(file, 'utf8')) as typeof pkg).scripts?.dev).toBe(expected);
        } finally {
          await server.close();
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('brings the detail back with --verbose', async () => {
        const server = await acceptingServer();
        const dir = freshProject();
        try {
          const scanned = await scan(dir, server.endpoint, {}, ['--verbose']);
          expect(scanned).toContain('Environment: local');
          expect(scanned).toContain('Endpoint override:');
          expect(scanned).toContain(`Created site ${SITE}`);
          expect(scanned).toContain('Stored manifest #7 (checksum abc)');

          const setup = await run(dir, server.endpoint, ['setup', '--verbose']);
          expect(setup).toContain('patchstack protect:');
          expect(setup).toContain('Build hooks:');

          const guide = await run(dir, server.endpoint, ['guide', '--verbose']);
          expect(guide).toContain(`Site UUID: ${SITE}`);
          expect(guide).toContain('Endpoint override:');
        } finally {
          await server.close();
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('names a non-default endpoint once without --verbose, before the run, and in the summary', async () => {
        const server = await acceptingServer();
        const dir = freshProject();
        try {
          const host = new URL(server.endpoint).host;
          const { stdout, stderr } = await promisify(execFile)('node', [bin, 'setup', '--endpoint', server.endpoint], {
            cwd: dir,
            env: { PATH: process.env.PATH, HOME: process.env.HOME },
            encoding: 'utf8',
          });
          const notice = `patchstack: this run uses ${host} (set by --endpoint) instead of Patchstack's own api.patchstack.com.`;
          expect(stderr.split('\n').filter((line) => line === notice)).toHaveLength(1);
          expect(stderr.split('\n')[0]).toBe(notice);
          const summary = stdout.slice(stdout.indexOf('──── Summary ────'));
          expect(summary).toContain(`This setup sent your project's details to **${host}** instead of Patchstack's own address, api.patchstack.com.`);
        } finally {
          await server.close();
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it.each(['next', 'doctor', 'status', 'vulns', 'scan', 'guide', 'summary'])('names a non-default endpoint once in %s', async (command) => {
        const server = await acceptingServer();
        const dir = freshProject();
        try {
          const env = { PATH: process.env.PATH, HOME: process.env.HOME, PATCHSTACK_ENDPOINT: server.endpoint };
          await promisify(execFile)('node', [bin, 'setup'], { cwd: dir, env });
          // Only the notice is under test, so a command that exits 1 for its own reasons counts too.
          const stderr = await new Promise<string>((resolve) => {
            execFile('node', [bin, command], { cwd: dir, env }, (_error, _stdout, err) => resolve(err));
          });
          expect(stderr.match(/this run uses/g)).toHaveLength(1);
        } finally {
          await server.close();
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('keeps a build-hook scan to two lines', async () => {
        const server = await acceptingServer();
        const dir = freshProject();
        try {
          const stdout = await scan(dir, server.endpoint, { npm_lifecycle_event: 'prebuild', npm_lifecycle_script: 'patchstack-connect scan' });
          const lines = stdout.trim().split('\n');

          expect(lines).toHaveLength(2);
          expect(lines[0]).toMatch(/^Patchstack: checked \d+ packages?/);
          expect(lines[1]).toMatch(/^Patchstack next step: connect this project to your Patchstack account\. Open /);
          expectPlain(stdout.replace(/Open \S+/, ''));
        } finally {
          await server.close();
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('names the build in the guard rules file on a pre-bundle build, and only then', async () => {
        const server = await acceptingServer();
        const dir = freshProject();
        try {
          const rules = path.join(dir, 'patchstack.rules.json');
          writeFileSync(rules, `${JSON.stringify({ firewall: [], whitelists: [], whitelist_keys: {} }, null, 2)}\n`);
          writeFileSync(
            path.join(dir, 'guard.ts'),
            'import { createProtection } from "@patchstack/connect/protect";\nimport rules from "./patchstack.rules.json";\nvoid createProtection({ rules });\n',
          );

          await scan(dir, server.endpoint, { npm_lifecycle_event: 'postinstall', npm_lifecycle_script: 'patchstack-connect scan' });
          expect(JSON.parse(readFileSync(rules, 'utf8'))._patchstack?.manifest_checksum).toBeUndefined();

          await scan(dir, server.endpoint, { npm_lifecycle_event: 'prebuild', npm_lifecycle_script: 'patchstack-connect scan' });
          expect(JSON.parse(readFileSync(rules, 'utf8'))._patchstack?.manifest_checksum).toMatch(/^[0-9a-f]{12}$/);
        } finally {
          await server.close();
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('says a network failure plainly, with the code for support', async () => {
        const dir = freshProject();
        try {
          const result = spawnSync(process.execPath, [bin, 'scan'], {
            cwd: dir,
            encoding: 'utf8',
            env: { PATH: process.env.PATH, HOME: process.env.HOME, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest' },
          });

          expect(result.status).toBe(1);
          expect(result.stderr.trim()).toBe(
            "patchstack: this run uses 127.0.0.1:1 (set by PATCHSTACK_ENDPOINT) instead of Patchstack's own api.patchstack.com.\n" +
              'Could not reach Patchstack: no network connection, a firewall, or PATCHSTACK_ENDPOINT naming a server that is not running. Run the command again once it is reachable. (NETWORK_ERROR)',
          );
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
    });
  });
});

describe('the first thing a person sees', () => {
  const run = (args: string[], cwd = tmpdir()) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8' });

  it.each([
    ['a Flask app', { 'requirements.txt': 'flask', 'templates/index.html': '<html></html>' }, ['Python project (found requirements.txt)', '"AI-built" site', 'does not check Python packages']],
    ['a WordPress site, which has an HTML page at its root', { 'wp-config.php': '<?php', 'readme.html': '<html></html>' }, ['WordPress site (found wp-config.php)', 'https://wordpress.org/plugins/patchstack/']],
    ['a Django app with a JavaScript front end', { 'manage.py': '', 'frontend/package.json': '{}' }, ['package.json in frontend/. To check those packages, run setup in that folder.']],
  ])('says what fits %s, and changes nothing', (_name, files, expected) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ps-other-'));
    try {
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        writeFileSync(path.join(dir, file), text);
      }
      const before = readdirSync(dir, { recursive: true }).sort();

      const setup = run(['setup', '--widget'], dir);
      expect(setup.status).toBe(1);
      for (const text of [...expected, 'Setup changed nothing.']) expect(setup.stderr).toContain(text);
      expect(setup.stderr).not.toContain('your project folder');
      expect(readdirSync(dir, { recursive: true }).sort()).toEqual(before);

      const guide = run(['guide'], dir);
      for (const text of expected) expect(guide.stdout).toContain(text);
      expect(guide.stdout).not.toContain('setup --widget');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shows where to start, and the few commands that follow, when run with no command', () => {
    const result = run([]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Start here. One command sets everything up:\n  npx @patchstack/connect setup');
    for (const command of ['vulns', 'widget', 'go-live', 'status']) expect(result.stdout).toContain(`npx @patchstack/connect ${command}`);
    expect(result.stdout.split('\n').length).toBeLessThan(20);
  });

  it('keeps the full command reference behind --help', () => {
    expect(run(['--help']).stdout).toContain('Usage:');
  });

  it('adds the key file to .vercelignore when it prints the Vercel steps, once', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-go-live-'));
    try {
      writeFileSync(path.join(project, '.patchstackrc.local.json'), '{}\n');
      for (let i = 0; i < 2; i += 1) {
        const result = run(['go-live', '--host', 'vercel'], project);
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('.vercelignore lists .patchstackrc.local.json');
      }
      const lines = readFileSync(path.join(project, '.vercelignore'), 'utf8').split('\n');
      expect(lines.filter((line) => line === '.patchstackrc.local.json')).toHaveLength(1);

      const other = run(['go-live', '--host', 'netlify'], project);
      expect(other.status).toBe(0);
      expect(other.stdout).not.toContain('.vercelignore');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('prints only the checklist from guide, and the full reference with --full', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'ps-bin-guide-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'guide-app', dependencies: { '@patchstack/connect': '^0.5.0' } }));
      const short = run(['guide'], project).stdout;
      expect(short).toContain('Full reference guide: `npx @patchstack/connect guide --full`');
      expect(short).not.toContain('———— Full reference guide (ships as AGENT-INSTALL.md) ————');
      expect(run(['guide', '--full'], project).stdout).toContain('———— Full reference guide (ships as AGENT-INSTALL.md) ————');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('spells every command the way the allow rule and the docs do', () => {
    const found = spawnSync('grep', ['-rln', 'npx patchstack-connect', path.join(root, 'src')], { encoding: 'utf8' });
    expect(found.stdout.trim()).toBe('');
  });
});
