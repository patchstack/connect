import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { patchstackProbesEsbuild } from '../../src/probes/esbuild.js';
import { bundleForNode, repoRoot, runNode, scratchDir } from './helpers.js';

// A build that keeps its output in memory (esbuild `write: false`, Bun.build without `outdir`) gets the
// registry stub in place of the placeholder, and the probe names in the bundle: there is no folder for a
// probe map, and whoever writes the output would not know to carry one.

const PLACEHOLDER = '/*__patchstack_probes__*/';
const LIB = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
// The bundler may space the arguments out.
const REGISTRATION = /__patchstack_probes\.r\("[^"]+",\s*\d+,\s*"lib@1\.0\.0:index\.js:",\s*\d+,\s*\["exports\.parse"\],\s*"[0-9a-f]+"\)/;

/** The entry runs a probe rule against the dependency: it prints whether the call was blocked. */
function app(dir: string): void {
  const pkg = join(dir, 'node_modules', 'lib');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
  writeFileSync(join(pkg, 'index.js'), LIB);
  const runtime = join(repoRoot, 'src', 'protect', 'probes', 'runtime.js');
  writeFileSync(join(dir, 'entry.js'), [
    `const { activateProbeRules, configureProbes, runInProbeRequest } = require(${JSON.stringify(runtime)});`,
    "const lib = require('lib');",
    'configureProbes({ report: () => {} });',
    "activateProbeRules([{ id: 'r', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block' }]);",
    "let outcome = 'passed';",
    "try { runInProbeRequest({}, () => lib.parse('too long')); } catch (e) { outcome = e.code; }",
    'console.log(outcome);',
  ].join('\n'));
}

describe('esbuild with write: false', () => {
  it('places the stub in output with no file name, and carries the names in the bundle', async () => {
    const { dir, remove } = scratchDir('esbuild-stdout');
    try {
      app(dir);
      const esbuild = await import('esbuild');
      const result = await esbuild.build({
        entryPoints: [join(dir, 'entry.js')], bundle: true, platform: 'node', format: 'cjs', write: false,
        external: [join(repoRoot, 'src', '*')], logLevel: 'silent', absWorkingDir: dir, plugins: [patchstackProbesEsbuild()],
      });
      expect(result.outputFiles.map((f) => f.path)).toEqual(['<stdout>']);
      const text = result.outputFiles[0]!.text;
      expect(text).not.toContain(PLACEHOLDER);
      expect(text).toMatch(REGISTRATION);
      writeFileSync(join(dir, 'out.cjs'), text);
      expect(runNode([join(dir, 'out.cjs')], { cwd: dir }).trim()).toBe('PATCHSTACK_PROBE_BLOCKED');
    } finally {
      remove();
    }
  });

  it('with an outdir, carries the names in the bundle unless asked not to, and adds the probe map to the output files', async () => {
    const { dir, remove } = scratchDir('esbuild-memory-outdir');
    try {
      app(dir);
      const esbuild = await import('esbuild');
      const build = (names?: 'manifest') => esbuild.build({
        entryPoints: [join(dir, 'entry.js')], bundle: true, platform: 'node', format: 'cjs', write: false, outdir: join(dir, 'out'),
        external: [join(repoRoot, 'src', '*')], logLevel: 'silent', absWorkingDir: dir, plugins: [patchstackProbesEsbuild(names ? { names } : {})],
      });
      const inline = await build();
      expect(inline.outputFiles.map((f) => f.path)).toEqual([join(dir, 'out', 'entry.js'), join(dir, 'out', 'patchstack-probes.json')]);
      expect(inline.outputFiles[0]!.text).toMatch(REGISTRATION);
      const mapped = await build('manifest');
      expect(mapped.outputFiles.map((f) => f.path)).toEqual([join(dir, 'out', 'entry.js'), join(dir, 'out', 'patchstack-probes.json')]);
      expect(mapped.outputFiles[0]!.text).not.toContain(PLACEHOLDER);
      expect(mapped.outputFiles[0]!.text).not.toMatch(REGISTRATION);
      const map = JSON.parse(mapped.outputFiles[1]!.text);
      expect(Object.values(map.modules).map((m: any) => m.names)).toEqual([['exports.parse']]);
      for (const file of mapped.outputFiles) {
        mkdirSync(join(dir, 'out'), { recursive: true });
        writeFileSync(file.path, file.contents);
      }
      expect(runNode([join(dir, 'out', 'entry.js')], { cwd: dir }).trim()).toBe('PATCHSTACK_PROBE_BLOCKED');
    } finally {
      remove();
    }
  });
});

describe('Bun.build without outdir', () => {
  const bun = (() => {
    try {
      return execFileSync('bun', ['--version'], { encoding: 'utf8' }).trim();
    } catch {
      return null;
    }
  })();
  it.skipIf(bun === null)('gives back outputs with the stub placed and the names in the bundle', async () => {
    const { dir, remove } = scratchDir('bun-memory');
    try {
      app(dir);
      const plugin = await bundleForNode(join(repoRoot, 'src', 'probes', 'esbuild.ts'), 'esbuild-plugin-for-bun');
      writeFileSync(join(dir, 'build.ts'), [
        `import { patchstackProbesEsbuild } from ${JSON.stringify(plugin)};`,
        `const r = await Bun.build({ entrypoints: ['./entry.js'], target: 'node', format: 'cjs', external: [${JSON.stringify(join(repoRoot, 'src', '*'))}], plugins: [patchstackProbesEsbuild()] });`,
        'if (!r.success) throw new Error(String(r.logs));',
        'const output = r.outputs[0];',
        "await Bun.write('./out.cjs', output);",
        'console.log(JSON.stringify({ count: r.outputs.length, kind: output.kind, path: output.path }));',
      ].join('\n'));
      const out = JSON.parse(execFileSync('bun', ['build.ts'], { cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_PATH: join(repoRoot, 'node_modules') } }).trim());
      expect(out).toEqual({ count: 1, kind: 'entry-point', path: expect.stringMatching(/entry\.js$/) });
      const text = (await import('node:fs')).readFileSync(join(dir, 'out.cjs'), 'utf8');
      expect(text).not.toContain(PLACEHOLDER);
      expect(text).toMatch(REGISTRATION);
      expect(runNode([join(dir, 'out.cjs')], { cwd: dir }).trim()).toBe('PATCHSTACK_PROBE_BLOCKED');
    } finally {
      remove();
    }
  }, 60_000);
});
