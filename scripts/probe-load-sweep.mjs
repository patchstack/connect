#!/usr/bin/env node
// Instrument popular npm packages on disk and load each of them before and after, with `require` and with
// `import`: any package that loaded before and fails after is a regression in what the probes add to a
// file. Needs the npm registry; not part of the test run.
//
//   npm run build && node scripts/probe-load-sweep.mjs [--top 300] [--dir <work folder>] [--cli <cli.js>] [--keep]
//
// The packages are the most downloaded ones (the `npm-high-impact` list), plus packages known to declare a
// name the probes' prologue uses. `--cli` instruments with another build of the CLI (a published one, to
// compare). Exits 1 on any new load error.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const top = Number(option('top', '300'));
const cli = resolve(option('cli', join(repo, 'dist', 'cli.js')));
const work = resolve(option('dir', mkdtempSync(join(tmpdir(), 'probe-load-sweep-'))));
const keep = args.includes('--keep');
// Packages that declare `Object`, `String` or `globalThis` in a module's own scope.
const ALWAYS = ['core-js', 'core-js-pure', '@sinclair/typebox', 'global-agent', 'globalthis', 'es-abstract', 'typescript'];
const npm = (cwd, ...rest) =>
  execFileSync('npm', [...rest, '--no-audit', '--no-fund', '--ignore-scripts', '--legacy-peer-deps', '--loglevel=error'], { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 600_000 });

if (!existsSync(cli)) {
  console.error(`No CLI at ${cli}: run \`npm run build\` first, or pass --cli.`);
  process.exit(2);
}
mkdirSync(join(work, 'meta'), { recursive: true });
mkdirSync(join(work, 'app'), { recursive: true });
const app = join(work, 'app');

// The list.
writeFileSync(join(work, 'meta', 'package.json'), '{"private":true}');
npm(join(work, 'meta'), 'install', 'npm-high-impact');
const { npmTopDownloads } = await import(join(work, 'meta', 'node_modules', 'npm-high-impact', 'index.js'));
const names = [...new Set([...npmTopDownloads.filter((n) => !n.startsWith('@types/')).slice(0, top), ...ALWAYS])];

// Installed in groups, so one package that does not install costs only its group's retry.
if (!existsSync(join(app, 'package.json'))) writeFileSync(join(app, 'package.json'), '{"name":"sweep","version":"1.0.0","private":true}');
const installed = [];
for (let i = 0; i < names.length; i += 50) {
  const group = names.slice(i, i + 50);
  try {
    npm(app, 'install', ...group);
    installed.push(...group);
  } catch {
    for (const name of group) {
      try {
        npm(app, 'install', name);
        installed.push(name);
      } catch {
        // Does not install on its own: not part of the sweep.
      }
    }
  }
}

/** Load one package in a fresh process, with `require` or `import`. Resolves to 'ok' or the error. */
function load(name, mode) {
  const code = mode === 'require'
    ? `try{require(${JSON.stringify(name)});console.log('ok')}catch(e){console.log(String(e&&e.message||e).split('\\n')[0])}process.exit(0)`
    : `import(${JSON.stringify(name)}).then(()=>console.log('ok'),e=>console.log(String(e&&e.message||e).split('\\n')[0])).finally(()=>process.exit(0))`;
  return new Promise((done) => {
    const child = spawn(process.execPath, ['-e', code], { cwd: app, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.on('close', () => {
      clearTimeout(timer);
      const lines = out.trim().split('\n');
      done(lines[lines.length - 1] || 'no answer (timed out or exited)');
    });
  });
}

async function loadAll() {
  const jobs = installed.flatMap((name) => [[name, 'require'], [name, 'import']]);
  const results = new Map();
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < jobs.length) {
      const [name, mode] = jobs[next++];
      results.set(`${name} ${mode}`, await load(name, mode));
    }
  }));
  return results;
}

const run = (...rest) => execFileSync(process.execPath, [cli, 'probes', ...rest], { cwd: app, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
run('restore', '.');
const before = await loadAll();
const instrumentOut = run('instrument', '.', '--include', '*');
const after = await loadAll();
run('restore', '.');

const loadedBefore = [...before].filter(([, r]) => r === 'ok').map(([k]) => k);
const broken = loadedBefore.filter((k) => after.get(k) !== 'ok');
const fixed = [...before].filter(([k, r]) => r !== 'ok' && after.get(k) === 'ok').map(([k]) => k);
console.log(`packages listed ${names.length}, installed ${installed.length}`);
console.log(`loads tried ${before.size} (require and import), loaded before ${loadedBefore.length}, still loading after ${loadedBefore.length - broken.length}`);
console.log(instrumentOut.trim().split('\n').filter((l) => /^Instrumented|^Updated/.test(l)).join('\n'));
if (fixed.length > 0) console.log(`loaded only after: ${fixed.join(', ')}`);
for (const k of broken) console.log(`NEW LOAD ERROR  ${k}: ${after.get(k)}`);
if (keep || option('dir', null) !== null) {
  writeFileSync(join(work, 'results.json'), JSON.stringify({ names, installed, before: Object.fromEntries(before), after: Object.fromEntries(after) }, null, 1));
  console.log(`results in ${join(work, 'results.json')}`);
} else {
  rmSync(work, { recursive: true, force: true });
}
process.exit(broken.length > 0 ? 1 : 0);
