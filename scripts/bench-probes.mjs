#!/usr/bin/env node
// Cost of dormant probes: time per call with every probe off, with one probe on elsewhere, and with a probe
// on in the hot path; what they add to load time and heap under the load-time hooks; what they add to a
// webpack rebuild; how long the worst input a check can meet takes; and how much they add to bundles.
//
//   npm run build && node scripts/bench-probes.mjs [--quick] [--modules <dir with react and react-dom>]
//
// Each workload calls real dependencies from this repo's node_modules in a loop. Every (workload, variant)
// pair runs in its own Node process, built by esbuild the same way with and without the probe plugin, and
// the variants are interleaved over several rounds. Each process times seven batches; the table gives the
// median over every batch of every round, with the minimum and the interquartile range.
//
//   baseline      no instrumentation
//   dormant       every dependency function instrumented, no probe on
//   active-other  one probe on, in a function the workload never calls
//   active-self   one probe on, in the function the workload calls, with a check of the kind a rule for
//                 that function would carry (one that passes for this input)
//
// The same table again with V8's optimising compilers off (--max-opt=0), the cost in code that never gets
// hot. Bundle size: a server entry importing several real dependencies, minified, built for Node (probe
// names in the probe map) and for an edge runtime (names inline); and, with --modules, a React SSR entry.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const quick = process.argv.includes('--quick');
const modulesAt = process.argv.indexOf('--modules');
const reactModules = modulesAt > 0 ? process.argv[modulesAt + 1] : null;
const rounds = quick ? 3 : 7;
let probes;
try {
  probes = await import(new URL('../dist/probes.js', import.meta.url).href);
} catch {
  console.error('dist/probes.js is missing: run `npm run build` first.');
  process.exit(1);
}
const runtime = join(root, 'dist', 'protect.js');

const scale = quick ? 0.2 : 1;
const WORKLOADS = [
  {
    name: 'qs.parse',
    iterations: 200_000,
    setup: "import qs from 'qs'; const input = 'a=1&b[c]=2&d[]=3&d[]=4&e=hello%20world';",
    call: 'qs.parse(input)',
    self: { package: 'qs', file: 'lib/parse.js', function: 'module.exports' },
    other: { package: 'qs', file: 'lib/stringify.js', function: 'module.exports' },
    check: { on: 'arg:0', type: 'regex', value: '/(?:^|&)(?:__proto__|constructor|prototype)(?:\\[|=|&|$)/' },
  },
  {
    name: 'semver.satisfies',
    iterations: 300_000,
    setup: "import semver from 'semver'; const versions = ['1.2.3', '2.0.0-beta.1', '1.10.0', '0.9.9'];",
    call: "semver.satisfies(versions[i & 3], '^1.2.0 || >=2.0.0-0')",
    self: { package: 'semver', file: 'functions/satisfies.js', function: 'satisfies' },
    other: { package: 'semver', file: 'functions/inc.js', function: 'inc' },
    check: { on: 'arg:1', type: 'maxLength', value: 256 },
  },
  {
    name: 'yaml.parse',
    iterations: 20_000,
    setup: "import { parse } from 'yaml'; const doc = 'name: demo\\nlist:\\n  - a\\n  - b\\nnested:\\n  x: 1\\n  y: [1, 2, 3]\\n';",
    call: 'parse(doc)',
    self: { package: 'yaml', file: 'dist/public-api.js', function: 'parse' },
    other: { package: 'yaml', file: 'dist/public-api.js', function: 'stringify' },
    check: { on: 'arg:0', type: 'maxLength', value: 1_000_000 },
  },
  {
    // Sloppy-mode CommonJS with plain parameters, the shape where mentioning `arguments` would cost.
    name: 'small sloppy function',
    iterations: 20_000_000,
    setup: "import { make, sub } from 'bench-tiny'; if (sub(2, 1) !== 1) throw new Error();",
    call: 'make(i, 1)',
    self: { package: 'bench-tiny', function: 'exports.make' },
    other: { package: 'bench-tiny', function: 'exports.other' },
    check: { on: 'arg:0', type: 'typeof', value: 'number' },
  },
  {
    // A chain of small helpers V8 inlines into one another. The one-line helpers are left without probes
    // by default; the function that calls them keeps its own.
    name: 'helper chain',
    iterations: 20_000_000,
    setup: "import { chain, sub } from 'bench-tiny'; if (sub(2, 1) !== 1) throw new Error();",
    call: 'chain(i)',
    self: { package: 'bench-tiny', function: 'exports.chain' },
    other: { package: 'bench-tiny', function: 'exports.other' },
    check: { on: 'arg:0', type: 'typeof', value: 'number' },
  },
  {
    name: 'tiny function (probe kept)',
    iterations: 20_000_000,
    setup: "import { add, sub } from 'bench-tiny'; if (sub(2, 1) !== 1) throw new Error();",
    call: 'add(i, 1)',
    self: { package: 'bench-tiny', function: 'exports.add' },
    other: { package: 'bench-tiny', function: 'exports.other' },
    check: { on: 'arg:0', type: 'typeof', value: 'number' },
    trivialFunctions: true,
  },
];
const VARIANTS = ['baseline', 'dormant', 'active-other', 'active-self'];
// Lets bundled CommonJS dependencies require Node built-ins from an ES module bundle.
const NODE_REQUIRE = "import { createRequire as __psCreateRequire } from 'node:module'; const require = __psCreateRequire(import.meta.url);";

function entrySource(workload, variant) {
  const target = variant === 'active-self' ? workload.self : variant === 'active-other' ? workload.other : null;
  const activate = target
    ? `const result = activateProbeRules([{ id: 'bench', probe: ${JSON.stringify(target)}, check: ${JSON.stringify(workload.check)}, action: 'log' }]);
       if (result.active.length !== 1) throw new Error('probe did not resolve: ' + JSON.stringify(result));`
    : '';
  return `
import { activateProbeRules } from ${JSON.stringify(runtime)};
${workload.setup}
${activate}
const n = ${Math.round(workload.iterations * scale)};
let sink = 0;
for (let i = 0; i < n / 10; i++) { const r = ${workload.call}; if (r) sink++; }
const samples = [];
for (let s = 0; s < 7; s++) {
  const t = performance.now();
  for (let i = 0; i < n; i++) { const r = ${workload.call}; if (r) sink++; }
  samples.push(((performance.now() - t) * 1e6) / n);
}
console.log(JSON.stringify({ samples, sink: sink > 0 }));
`;
}

const quantile = (sorted, q) => {
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at);
  return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (at - lo);
};
const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { min: sorted[0], median: quantile(sorted, 0.5), iqr: quantile(sorted, 0.75) - quantile(sorted, 0.25) };
};
const pct = (value, base) => `${value >= base ? '+' : ''}${(((value - base) / base) * 100).toFixed(1)}%`;
const run = (args, options = {}) => execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...options });
const lastJson = (text) => JSON.parse(text.trim().split('\n').pop());

const dir = mkdtempSync(join(tmpdir(), 'ps-bench-probes-'));
try {
  // A dependency whose only work is the call itself: the worst case for per-call overhead.
  const tinyDir = join(dir, 'node_modules', 'bench-tiny');
  mkdirSync(tinyDir, { recursive: true });
  writeFileSync(join(tinyDir, 'package.json'), JSON.stringify({ name: 'bench-tiny', version: '1.0.0', main: 'index.js' }));
  writeFileSync(
    join(tinyDir, 'index.js'),
    [
      'exports.add = function add(a, b) { return a + b; };',
      'exports.sub = function sub(a, b) { return a - b; };',
      'exports.other = function other(a) { return String(a).length; };',
      'exports.make = function make(a, b) { return { a: a, b: b, sum: a + b }; };',
      'function inc(x) { return x + 1; }',
      'function dbl(x) { return x * 2; }',
      'function half(x) { return x / 2; }',
      'function clamp(x) { return x > 1e9 ? 0 : x; }',
      'exports.chain = function chain(x) { return clamp(half(dbl(inc(x)))); };',
      '',
    ].join('\n'),
  );

  const bundles = new Map();
  for (const workload of WORKLOADS) {
    for (const variant of VARIANTS) {
      const entry = join(dir, `entry-${WORKLOADS.indexOf(workload)}-${variant}.mjs`);
      writeFileSync(entry, entrySource(workload, variant));
      const outfile = entry.replace(/\.mjs$/, '.out.mjs');
      await build({
        entryPoints: [entry],
        bundle: true,
        platform: 'node',
        format: 'esm',
        outfile,
        nodePaths: [join(dir, 'node_modules'), join(root, 'node_modules')],
        banner: { js: NODE_REQUIRE },
        logLevel: 'silent',
        plugins: variant === 'baseline' ? [] : [probes.patchstackProbesEsbuild({ manifest: false, names: 'inline', trivialFunctions: workload.trivialFunctions })],
      });
      bundles.set(`${workload.name}|${variant}`, outfile);
    }
  }

  const callTable = (title, flags, workloads, roundsHere) => {
    const results = new Map();
    for (let round = 0; round < roundsHere; round++) {
      for (const workload of workloads) {
        for (const variant of VARIANTS) {
          const key = `${workload.name}|${variant}`;
          const { samples } = lastJson(run([...flags, bundles.get(key)]));
          if (!results.has(key)) results.set(key, []);
          results.get(key).push(...samples);
        }
      }
    }
    console.log(`${title}\n`);
    console.log('| workload | baseline | dormant | one probe on elsewhere | probe on in the hot path |');
    console.log('|---|---:|---:|---:|---:|');
    for (const workload of workloads) {
      const base = summary(results.get(`${workload.name}|baseline`));
      const cell = (variant) => {
        const s = summary(results.get(`${workload.name}|${variant}`));
        const spread = `<sub>min ${s.min.toFixed(1)}, IQR ${s.iqr.toFixed(1)}</sub>`;
        if (variant === 'baseline') return `${s.median.toFixed(1)} ${spread}`;
        return `${s.median.toFixed(1)} (${pct(s.median, base.median)}) ${spread}`;
      };
      console.log(`| ${workload.name} | ${VARIANTS.map(cell).join(' | ')} |`);
    }
    console.log('');
  };

  console.log(`Node ${process.versions.node}, ${process.platform}/${process.arch}, ${rounds} rounds of 7 batches, ns per call (median)\n`);
  callTable('Optimised (default flags)', [], WORKLOADS, rounds);
  // Iterations are scaled down: the interpreter is far slower and only the ratio matters.
  const slow = WORKLOADS.filter((w) => w.iterations >= 200_000);
  callTable('Interpreter and baseline compiler only (--max-opt=0)', ['--max-opt=0'], slow, Math.max(2, Math.floor(rounds / 2)));

  await loadTime();
  await webpackRebuild();
  await worstCase();
  await bundleSizes();
} finally {
  rmSync(dir, { recursive: true, force: true });
}

/** Start-up time and heap with the load-time hooks, on a cold plan cache and a warm one. */
async function loadTime() {
  const app = join(dir, 'load');
  mkdirSync(app, { recursive: true });
  const entry = join(app, 'entry.cjs');
  writeFileSync(
    entry,
    [
      'const t = performance.now();',
      "for (const name of ['express', 'yaml', 'ws', 'semver', 'qs', 'webpack']) require(name);",
      'const ms = performance.now() - t;',
      'globalThis.gc?.();',
      'console.log(JSON.stringify({ ms, heap: process.memoryUsage().heapUsed }));',
    ].join('\n'),
  );
  const env = { ...process.env, NODE_PATH: join(root, 'node_modules') };
  const register = join(root, 'dist', 'probes-register.js');
  const cache = join(app, 'node_modules', '.cache');
  const samples = { plain: [], cold: [], warm: [] };
  for (let i = 0; i < (quick ? 2 : 5); i++) {
    samples.plain.push(lastJson(run(['--expose-gc', entry], { cwd: app, env })));
    rmSync(cache, { recursive: true, force: true });
    samples.cold.push(lastJson(run(['--expose-gc', '--import', register, entry], { cwd: app, env })));
    samples.warm.push(lastJson(run(['--expose-gc', '--import', register, entry], { cwd: app, env })));
  }
  const med = (list, key) => summary(list.map((s) => s[key])).median;
  const base = { ms: med(samples.plain, 'ms'), heap: med(samples.plain, 'heap') };
  console.log('Load-time hooks: require express, yaml, ws, semver, qs and webpack (median)\n');
  console.log('| run | load ms | heap after load (MB) |');
  console.log('|---|---:|---:|');
  for (const [label, list] of [['no hooks', samples.plain], ['hooks, cold plan cache', samples.cold], ['hooks, warm plan cache', samples.warm]]) {
    const ms = med(list, 'ms');
    const heap = med(list, 'heap');
    const extra = list === samples.plain ? '' : ` (${pct(ms, base.ms)})`;
    const heapExtra = list === samples.plain ? '' : ` (${pct(heap, base.heap)})`;
    console.log(`| ${label} | ${ms.toFixed(0)}${extra} | ${(heap / 1048576).toFixed(1)}${heapExtra} |`);
  }
  console.log('');
}

/** A cold webpack build and a rebuild from its persistent cache after an application file changes. */
async function webpackRebuild() {
  let webpack;
  try {
    webpack = (await import('webpack')).default;
  } catch {
    console.log('webpack rebuild: skipped, webpack is not installed\n');
    return;
  }
  const app = join(dir, 'webpack');
  mkdirSync(app, { recursive: true });
  const entry = join(app, 'entry.js');
  const write = (tag) => writeFileSync(entry, `require('express'); require('yaml'); require('semver'); require('qs'); // ${tag}\n`);
  const once = (plugins, out) =>
    new Promise((resolve, reject) => {
      const t = performance.now();
      const compiler = webpack({
        mode: 'production', target: 'node', context: app, entry, optimization: { minimize: false },
        resolve: { modules: [join(root, 'node_modules')] },
        output: { path: join(app, out), filename: 'main.cjs' },
        cache: { type: 'filesystem', cacheDirectory: join(app, `.cache-${out}`) },
        plugins,
      });
      compiler.run((error, stats) => {
        const ms = performance.now() - t;
        compiler.close(() => (error || stats.hasErrors() ? reject(error ?? new Error(stats.toString())) : resolve(ms)));
      });
    });
  const loader = join(root, 'dist', 'probes-webpack-loader.cjs');
  write('warm-up');
  await once([], 'warm-up'); // the first build in a process pays for loading webpack itself
  const rows = [];
  for (const [label, make] of [['no probes', () => []], ['probes', () => [new probes.PatchstackProbesWebpackPlugin({ loader })]]]) {
    const out = label === 'no probes' ? 'plain' : 'probes';
    rmSync(join(app, `.cache-${out}`), { recursive: true, force: true });
    write('cold');
    const cold = await once(make(), out);
    const warm = [];
    for (let i = 0; i < (quick ? 2 : 4); i++) {
      write(`warm ${i}`);
      warm.push(await once(make(), out));
    }
    rows.push({ label, cold, warm: summary(warm).median });
  }
  console.log('webpack 5, express + yaml + semver + qs, persistent cache\n');
  console.log('| build | cold ms | rebuild after an app change, ms (median) |');
  console.log('|---|---:|---:|');
  for (const row of rows) {
    const extra = row === rows[0] ? ['', ''] : [` (${pct(row.cold, rows[0].cold)})`, ` (${pct(row.warm, rows[0].warm)})`];
    console.log(`| ${row.label} | ${row.cold.toFixed(0)}${extra[0]} | ${row.warm.toFixed(0)}${extra[1]} |`);
  }
  console.log('');
}

/** The slowest single check evaluation a large input can cause, with the evaluation budget in place. */
async function worstCase() {
  const file = join(dir, 'worst.mjs');
  writeFileSync(
    file,
    `
import { CHECK_LIMITS, checkProblem, compileCheck } from ${JSON.stringify(join(root, 'src', 'protect', 'probes', 'checks.js'))};
const wide = {}; for (let i = 0; i < 200_000; i++) wide['k' + i] = { v: i };
const shared = {}; for (let i = 0; i < 5_000; i++) shared['k' + i] = i;
const fan = Array.from({ length: 1_000 }, () => shared);
const deep = {}; let at = deep; for (let i = 0; i < 50_000; i++) at = at.n = {};
const cases = [
  ['deniedKeys, 1k x the same 5k-key object', { on: 'arg:0.*', type: 'deniedKeys', value: ['__proto__'] }, fan],
  ['deep_key match, 1k x the same 5k-key object', { on: 'arg:0.*', match: { type: 'deep_key', key: '__proto__' } }, fan],
  ['deniedKeys over 200k keys', { on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] }, wide],
  ['maxKeys over 200k keys', { on: 'arg:0', type: 'maxKeys', value: 100 }, wide],
  ['maxDepth on a 50k-deep chain', { on: 'arg:0', type: 'maxDepth', value: 64 }, deep],
  ['deniedKeys on a 5M-element array', { on: 'arg:0', type: 'deniedKeys', value: ['x'] }, new Array(5_000_000).fill(1)],
  ...[['64 KB', 65_536], ['1 MiB', 1_048_576], ['10 MiB', 10_485_760]].flatMap(([size, n]) => {
    const fill = (unit) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
    return [
      [\`regex /(?:^|\\\\S)\\\\s{64,}\\\\S/ on \${size} of spaces\`, { on: 'arg:0', type: 'regex', value: '/(?:^|\\\\S)\\\\s{64,}\\\\S/' }, fill(' ')],
      [\`regex /(?:^|[^\\\\/])\\\\/{1024}/ on \${size} of 1023-slash runs\`, { on: 'arg:0', type: 'regex', value: '/(?:^|[^\\\\/])\\\\/{1024}/' }, fill('/'.repeat(1023) + 'x')],
      [\`regex /-----BEGIN [A-Z ]*(PUBLIC KEY|CERTIFICATE)-----/ on \${size} of one open header\`, { on: 'arg:0', type: 'regex', value: '/-----BEGIN [A-Z ]*(PUBLIC KEY|CERTIFICATE)-----/' }, '-----BEGIN ' + fill('A').slice(11)],
      [\`regex /:\\\\w+[^\\\\/\\\\w:.(]+:\\\\w+(?![\\\\w(])/ on \${size} of ":a-:a("\`, { on: 'arg:0', type: 'regex', value: '/:\\\\w+[^\\\\/\\\\w:.(]+:\\\\w+(?![\\\\w(])/' }, fill(':a-:a(')],
    ];
  }),
  // The costliest patterns per character the linear-time screen accepts: a fixed run after a class, and
  // optional parts before a fixed run.
  ['regex /[a-z]b{64}/ on 10 MiB of 63-b runs', { on: 'arg:0', type: 'regex', value: '/[a-z]b{64}/' }, ('b'.repeat(63) + 'a').repeat(163_840)],
  ['regex /a?a?a?a?aaaab/ on 10 MiB of a', { on: 'arg:0', type: 'regex', value: '/a?a?a?a?aaaab/' }, 'a'.repeat(10_485_760)],
  ['regex on 300k characters behind 10k references (past the budget)', { on: 'arg:0', type: 'regex', value: '/x$/' }, new Array(10_000).fill('a'.repeat(300_000))],
];
const out = [];
for (const [label, check, input] of cases) {
  const problem = checkProblem(check);
  if (problem) throw new Error(label + ': ' + problem);
  const compiled = compileCheck(check);
  const times = [];
  let verdict;
  for (let i = 0; i < 5; i++) { const t = performance.now(); verdict = compiled.test([input], undefined, undefined, { left: CHECK_LIMITS.budget }); times.push(performance.now() - t); }
  times.sort((a, b) => a - b);
  out.push({ label, ms: times[2], verdict: verdict === undefined ? 'inconclusive' : String(verdict) });
}
console.log(JSON.stringify(out));
`,
  );
  const rows = lastJson(run(['--max-old-space-size=4096', file]));
  console.log('Worst inputs for one check evaluation (median of 5)\n');
  console.log('| input | ms | verdict |');
  console.log('|---|---:|---|');
  for (const row of rows) console.log(`| ${row.label.replaceAll('|', '\\|')} | ${row.ms.toFixed(2)} | ${row.verdict} |`);
  console.log('');
}

async function bundleSizes() {
  const serverEntry = join(dir, 'server.mjs');
  writeFileSync(
    serverEntry,
    "import express from 'express'; import YAML from 'yaml'; import { WebSocketServer } from 'ws'; import semver from 'semver'; import qs from 'qs';\n" +
      'console.log(typeof express, typeof YAML, typeof WebSocketServer, typeof semver, typeof qs);\n',
  );
  await sizeTable('Server bundle (express, yaml, ws, semver, qs), esbuild, minified', serverEntry, [root]);
  if (!reactModules) {
    console.log('React SSR bundle: skipped, pass --modules <dir> with react and react-dom installed\n');
    return;
  }
  const reactEntry = join(dir, 'react.mjs');
  writeFileSync(
    reactEntry,
    "import { createElement as h } from 'react'; import { renderToString } from 'react-dom/server';\n" +
      "console.log(renderToString(h('ul', null, ...Array.from({ length: 3 }, (_, i) => h('li', { key: i }, 'item ' + i)))));\n",
  );
  await sizeTable('React SSR bundle (react, react-dom/server), esbuild, minified', reactEntry, [reactModules]);
}

async function sizeTable(title, entry, paths) {
  const sizes = [];
  for (const [label, plugins] of [
    ['no probes', []],
    ['Node: names in the probe map', [probes.patchstackProbesEsbuild({ include: '*' })]],
    ['Node: + return probes', [probes.patchstackProbesEsbuild({ include: '*', returnProbes: true })]],
    ['edge: names inline, every package', [probes.patchstackProbesEsbuild({ target: 'edge', include: '*' })]],
    ['edge: default (packages with advisories)', [probes.patchstackProbesEsbuild({ target: 'edge' })]],
  ]) {
    const outdir = join(dir, 'size', `${title.split(' ')[0]}-${sizes.length}`);
    await build({
      entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', minify: true, outdir,
      nodePaths: paths.map((p) => join(p, 'node_modules')).concat(paths), logLevel: 'silent', plugins,
    });
    const file = join(outdir, entry.endsWith('react.mjs') ? 'react.js' : 'server.js');
    const bytes = readFileSync(file);
    const text = bytes.toString('utf8');
    const map = join(outdir, 'patchstack-probes.json');
    sizes.push({
      label,
      raw: bytes.length,
      gzip: gzipSync(bytes).length,
      probes: new Set(text.match(/\$ps_?[0-9a-z]{9,}/g) ?? []).size,
      manifest: existsSync(map) ? gzipSync(readFileSync(map)).length : null,
    });
  }
  const [plain] = sizes;
  console.log(`${title}\n`);
  console.log('| build | probes | raw bytes | gzip bytes | probe map, gzip |');
  console.log('|---|---:|---:|---:|---:|');
  for (const size of sizes) {
    const raw = size === plain ? `${size.raw}` : `${size.raw} (${pct(size.raw, plain.raw)})`;
    const gzip = size === plain ? `${size.gzip}` : `${size.gzip} (${pct(size.gzip, plain.gzip)})`;
    console.log(`| ${size.label} | ${size.probes} | ${raw} | ${gzip} | ${size.manifest ?? '-'} |`);
  }
  console.log('');
}
