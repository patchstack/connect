import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { instrumentOnDisk, DISK_JOURNAL_DIR } from '../../src/probes/disk.js';
import { patchstackProbesEsbuild } from '../../src/probes/esbuild.js';
import { INSTRUMENTED_HEADER, planProbes, renderPlan } from '../../src/probes/transform.js';
import { STUB_SOURCE } from '../../src/protect/probes/stub.js';
import { runNode, scratchDir } from './helpers.js';

// The registry stub as versions 0.6.1 and 0.6.2 wrote it: it looked up `Object`, `String` and
// `globalThis` in the scope of the file it was added to.
const EARLIER_STUB =
  '(function(g){var o=Object.prototype.hasOwnProperty,d=Object.defineProperty,' +
  'p=o.call(g,"__patchstack_probes")?g.__patchstack_probes:null;if(p&&typeof p=="object"&&p.v===2)return;' +
  'p={v:2,m:[],k:{},l:[],' +
  'r:function(k,c,x,f,n,h){k=String(k);var s=x+" "+c;if(o.call(this.k,k)){if(this.k[k]!==s)this.m.push([k,c,x,-1]);return}this.k[k]=s;' +
  'try{for(var i=0;i<c;i++){var q="$ps"+k+i.toString(36);if(!o.call(g,q))d(g,q,{value:0,writable:true,configurable:true})}}catch(e){return}' +
  'this.m.push([k,c,x,f|0,n,h])},' +
  'u:function(u){this.l.push(String(u))}};' +
  'try{d(g,"__patchstack_probes",{value:p,writable:true,configurable:true})}catch(e){}})(globalThis);';

// Modules that declare a name the stub could look up, as popular packages do.
const SHAPES: Record<string, { file: string; source: string; probed: boolean }> = {
  // TypeBox: an ES module exporting its own `Object`, hoisted and undefined when the stub runs.
  'esm-object': {
    file: 'index.mjs',
    source: 'function make(p) { return { type: "object", p }; }\nexport var Object = make;\nexport function keys(o) { return globalThis.Object.keys(o).join(","); }\n',
    probed: true,
  },
  // core-js: CommonJS that declares `Object` and `String` with `var`, assigned after the stub runs.
  'cjs-var-object': {
    file: 'index.js',
    source: "'use strict';\nvar Object = globalThis.Object;\nvar String = globalThis.String;\nmodule.exports.keys = function keys(o) { return String(Object.keys(o).join(',')); };\n",
    probed: true,
  },
  // A class and a `let` still in their temporal dead zone when the stub runs.
  'esm-tdz': {
    file: 'index.mjs',
    source: 'export function keys(o) { return globalThis.Object.keys(o).join(","); }\nexport class String {}\nlet Object = 1;\nexport { Object };\n',
    probed: true,
  },
  // A hoisted function declaration of `Object`.
  'cjs-function-object': {
    file: 'index.js',
    source: 'function Object() {}\nexports.keys = function keys(o) { return globalThis.Object.keys(o).join(","); };\nexports.Object = Object;\n',
    probed: true,
  },
  // global-agent: CommonJS declaring its own `globalThis`, the one name the stub looks up. Left as it is.
  'cjs-globalthis': {
    file: 'index.js',
    source: "'use strict';\nconst globalThis = { Object: Object };\nexports.keys = function keys(o) { return globalThis.Object.keys(o).join(','); };\n",
    probed: false,
  },
  // Declared with an escape in its name: the same binding, also left as it is.
  'cjs-escaped-globalthis': {
    file: 'index.js',
    source: "'use strict';\nconst globalThi\\u0073 = { Object: Object };\nexports.keys = function keys(o) { return globalThi\\u0073.Object.keys(o).join(','); };\n",
    probed: false,
  },
  // Destructured from an import: also left as it is.
  'esm-import-globalthis': {
    file: 'index.mjs',
    source: "import { default as globalThis } from 'node:process';\nexport function keys(o) { return Object.keys(o).join(',') + typeof globalThis; }\n",
    probed: false,
  },
};

function writePackage(dir: string, name: string, shape: { file: string; source: string }): string {
  const pkg = join(dir, 'node_modules', name);
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: shape.file, exports: `./${shape.file}` }));
  writeFileSync(join(pkg, shape.file), shape.source);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: Object.fromEntries(Object.keys(SHAPES).map((n) => [n, '1.0.0'])) }));
  return join(pkg, shape.file);
}

/** Import every shape in a fresh process; each answers `keys({a,b})`, or the error it threw. */
function loadAll(dir: string, names: string[]): { results: Record<string, string>; registered: number } {
  const entry = join(dir, 'entry.mjs');
  writeFileSync(
    entry,
    [
      'const results = {};',
      `for (const name of ${JSON.stringify(names)}) {`,
      '  try { results[name] = (await import(name)).keys({ a: 1, b: 2 }); } catch (e) { results[name] = `${e.name}: ${e.message}`; }',
      '}',
      'const p = globalThis.__patchstack_probes;',
      'console.log(JSON.stringify({ results, registered: p ? p.m.length : 0 }));',
    ].join('\n'),
  );
  return JSON.parse(runNode([entry], { cwd: dir }).trim());
}

describe('the probe prologue in files that declare its names', () => {
  it('plans probes for files declaring Object or String, and none for a file declaring globalThis', () => {
    for (const [name, shape] of Object.entries(SHAPES)) {
      const plan = planProbes(shape.source, { file: `/app/node_modules/${name}/${shape.file}`, package: { name, version: '1.0.0', dir: `/app/node_modules/${name}` } });
      expect(plan !== null, name).toBe(shape.probed);
    }
  });

  it('every shape loads and works once instrumented, and the probed ones register', () => {
    const { dir, remove } = scratchDir('prologue');
    try {
      for (const [name, shape] of Object.entries(SHAPES)) writePackage(dir, name, shape);
      const names = Object.keys(SHAPES);
      const before = loadAll(dir, names);
      expect(Object.values(before.results).every((r) => r.startsWith('a,b'))).toBe(true);
      expect(instrumentOnDisk(dir, { include: '*' })).toMatchObject({ instrumented: names.filter((n) => SHAPES[n]!.probed).length, failed: [] });
      const after = loadAll(dir, names);
      expect(after.results).toEqual(before.results);
      expect(after.registered).toBe(names.filter((n) => SHAPES[n]!.probed).length);
    } finally {
      remove();
    }
  });

  it('updates files an earlier version instrumented with its stub, from their kept originals', () => {
    const { dir, remove } = scratchDir('prologue-repair');
    try {
      const names = Object.keys(SHAPES);
      const files = Object.fromEntries(names.map((name) => [name, writePackage(dir, name, SHAPES[name]!)]));
      instrumentOnDisk(dir, { include: '*' });
      const root = join(dir, 'node_modules');
      for (const name of names) {
        const file = files[name]!;
        const now = readFileSync(file, 'utf8');
        if (SHAPES[name]!.probed) {
          // The earlier stub in place of this one, as those versions left the file.
          expect(now).toContain(STUB_SOURCE);
          writeFileSync(file, now.replace(STUB_SOURCE, EARLIER_STUB));
          continue;
        }
        // Not planned now: write it as those versions did, with its original kept and journaled.
        const original = Buffer.from(SHAPES[name]!.source);
        const hash = createHash('sha256').update(original).digest('hex');
        mkdirSync(join(root, DISK_JOURNAL_DIR, 'originals'), { recursive: true });
        writeFileSync(join(root, DISK_JOURNAL_DIR, 'originals', `${hash}.gz`), gzipSync(original));
        writeFileSync(join(root, DISK_JOURNAL_DIR, 'journal.ndjson'), `${JSON.stringify({ file: `${name}/${SHAPES[name]!.file}`, hash, patchSites: true, returnProbes: false })}\n`, { flag: 'a' });
        const directive = SHAPES[name]!.source.startsWith("'use strict';") ? "'use strict';" : '';
        writeFileSync(file, `${directive}${INSTRUMENTED_HEADER};${EARLIER_STUB};${SHAPES[name]!.source.slice(directive.length)}`);
      }
      const broken = loadAll(dir, names).results;
      expect(Object.values(broken).some((r) => !r.startsWith('a,b'))).toBe(true);

      const result = instrumentOnDisk(dir, { include: '*' });
      expect(result.repaired).toBe(names.length);
      const after = loadAll(dir, names);
      expect(Object.values(after.results).every((r) => r.startsWith('a,b'))).toBe(true);
      expect(after.registered).toBe(names.filter((n) => SHAPES[n]!.probed).length);
      for (const name of names) {
        const text = readFileSync(files[name]!, 'utf8');
        expect(text).not.toContain(EARLIER_STUB);
        if (!SHAPES[name]!.probed) expect(text).toBe(SHAPES[name]!.source);
      }
      expect(instrumentOnDisk(dir, { include: '*' })).toMatchObject({ repaired: 0, instrumented: 0 });
    } finally {
      remove();
    }
  });

  it('repairs no journaled file outside node_modules', () => {
    const { dir, remove } = scratchDir('prologue-outside');
    try {
      writePackage(dir, 'esm-object', SHAPES['esm-object']!);
      instrumentOnDisk(dir, { include: '*' });
      const root = join(dir, 'node_modules');
      // A journal line pointing out of node_modules, with a kept original under its hash.
      const original = Buffer.from('exports.x = 1;\n');
      const hash = createHash('sha256').update(original).digest('hex');
      mkdirSync(join(root, DISK_JOURNAL_DIR, 'originals'), { recursive: true });
      writeFileSync(join(root, DISK_JOURNAL_DIR, 'originals', `${hash}.gz`), gzipSync(original));
      writeFileSync(join(root, DISK_JOURNAL_DIR, 'journal.ndjson'), `${JSON.stringify({ file: '../outside/x.js', hash, patchSites: true, returnProbes: false })}\n`, { flag: 'a' });
      mkdirSync(join(dir, 'outside'), { recursive: true });
      const outside = join(dir, 'outside', 'x.js');
      const text = `${INSTRUMENTED_HEADER};${EARLIER_STUB};exports.x = 1;\n`;
      writeFileSync(outside, text);

      instrumentOnDisk(dir, { include: '*' });
      expect(readFileSync(outside, 'utf8')).toBe(text);
    } finally {
      remove();
    }
  });

  it('updates an earlier stub in place where the kept original is gone', () => {
    const { dir, remove } = scratchDir('prologue-swap');
    try {
      const names = Object.keys(SHAPES);
      const files = Object.fromEntries(names.map((name) => [name, writePackage(dir, name, SHAPES[name]!)]));
      instrumentOnDisk(dir, { include: '*' });
      for (const name of names) {
        const file = files[name]!;
        const shape = SHAPES[name]!;
        if (shape.probed) {
          writeFileSync(file, readFileSync(file, 'utf8').replace(STUB_SOURCE, EARLIER_STUB));
        } else {
          const directive = shape.source.startsWith("'use strict';") ? "'use strict';" : '';
          writeFileSync(file, `${directive}${INSTRUMENTED_HEADER};${EARLIER_STUB};${shape.source.slice(directive.length)}`);
        }
      }
      // No originals, and no journal to find them by.
      rmSync(join(dir, 'node_modules', DISK_JOURNAL_DIR), { recursive: true, force: true });
      expect(Object.values(loadAll(dir, names).results).some((r) => !r.startsWith('a,b'))).toBe(true);

      expect(instrumentOnDisk(dir, { include: '*' })).toMatchObject({ repaired: names.length, failed: [] });
      const after = loadAll(dir, names);
      expect(Object.values(after.results).every((r) => r.startsWith('a,b'))).toBe(true);
      expect(after.registered).toBe(names.filter((n) => SHAPES[n]!.probed).length);
      for (const name of names) expect(readFileSync(files[name]!, 'utf8')).toContain(STUB_SOURCE);
    } finally {
      remove();
    }
  });

  it('a bundle whose modules declare globalThis at its top level loads with the banner', async () => {
    const { dir, remove } = scratchDir('prologue-bundle');
    try {
      // A probed module that does not read the global `globalThis`: one that did would have esbuild rename
      // the declared one.
      writePackage(dir, 'lib', { file: 'index.mjs', source: 'export function keys(o) { return Object.keys(o).join(","); }\n' });
      const own = join(dir, 'node_modules', 'own-global');
      mkdirSync(own, { recursive: true });
      writeFileSync(join(own, 'package.json'), JSON.stringify({ name: 'own-global', version: '1.0.0', exports: './index.mjs' }));
      writeFileSync(join(own, 'index.mjs'), "export var globalThis = { tag: 'mine' };\nexport function bump(x) { return x + 1; }\n");
      writeFileSync(join(dir, 'entry.mjs'), "import { globalThis as G, bump } from 'own-global';\nimport { keys } from 'lib';\nconsole.log(JSON.stringify([G.tag, bump(1), keys({ a: 1, b: 2 })]));\n");
      const esbuild = await import('esbuild');
      for (const format of ['esm', 'cjs'] as const) {
        const outfile = join(dir, 'out', `entry.${format === 'esm' ? 'mjs' : 'cjs'}`);
        await esbuild.build({
          entryPoints: [join(dir, 'entry.mjs')], bundle: true, platform: 'node', format, outfile,
          logLevel: 'silent', absWorkingDir: dir, plugins: [patchstackProbesEsbuild()],
        });
        expect(readFileSync(outfile, 'utf8')).toContain(STUB_SOURCE);
        expect(JSON.parse(runNode([outfile], { cwd: dir }).trim())).toEqual(['mine', 2, 'a,b']);
      }
    } finally {
      remove();
    }
  });

  it('a stub in a chunk that imports a binding named globalThis leaves that object alone', () => {
    const { dir, remove } = scratchDir('prologue-import');
    try {
      writeFileSync(join(dir, 'other.mjs'), 'export const globalThis = {};\n');
      writeFileSync(join(dir, 'chunk.mjs'), `import { globalThis } from './other.mjs';\n${STUB_SOURCE}\nconsole.log(Object.keys(Object.getOwnPropertyDescriptors(globalThis)).join(','));\n`);
      expect(runNode([join(dir, 'chunk.mjs')]).trim()).toBe('');
    } finally {
      remove();
    }
  });

  it('renders a stub that looks up no name but globalThis', () => {
    const source = SHAPES['cjs-var-object']!.source;
    const plan = planProbes(source, { file: '/app/node_modules/x/index.js', package: { name: 'x', version: '1.0.0', dir: '/app/node_modules/x' } });
    const code = renderPlan(source, plan!, { prelude: 'inline' }).code;
    expect(code).toContain(STUB_SOURCE);
    expect(STUB_SOURCE).not.toMatch(/(?<![\w$."])(?:Object|String|Function|Symbol|Reflect)(?![\w$])/);
  });
});
