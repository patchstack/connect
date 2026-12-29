// Copy the runtime-guard templates next to the built CLI so `patchstack-connect protect`
// can scaffold them. Runs AFTER tsup (post-build), so tsup's async .d.ts pass can't clobber
// the .d.ts templates (which it does if we copy via tsup's onSuccess).
import { cpSync, mkdirSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';

mkdirSync('dist/protect', { recursive: true });
cpSync('src/protect/templates', 'dist/protect/templates', { recursive: true });
console.log('copied protect templates -> dist/protect/templates');

// Ship the hand-authored declarations for the `@patchstack/connect/protect` subpath (the runtime
// is plain JS, so tsup doesn't emit these). Referenced by the "./protect" export's `types`.
copyFileSync('src/protect/protect.d.ts', 'dist/protect.d.ts');
// The same declarations under the CommonJS extension, because `exports` routes the `require` condition to
// them. TypeScript reads the declarations beside the condition it resolved, and an ESM `.d.ts` there tells
// it the target is an ES module — so it refuses the `require` (TS1479) even though the runtime works.
//
// A copy rather than a second generated file: tsup emits the root's `.d.ts` and `.d.cts` byte-identical,
// so there is nothing per-format to express.
copyFileSync('src/protect/protect.d.ts', 'dist/protect.d.cts');
console.log('copied protect types -> dist/protect.d.ts, dist/protect.d.cts');

// The listener reporter `protect --check --runtime` preloads into the app it starts. Copied rather than
// bundled: it is loaded by path into ANOTHER process, as CommonJS, so it has to exist as a file that
// `node --require` can take. The built-CLI runtime test asserts the CLI can find it after a build.
mkdirSync('dist/protect/runtime', { recursive: true });
copyFileSync('src/protect/install/runtime/report-listeners.cjs', 'dist/protect/runtime/report-listeners.cjs');
console.log('copied listener reporter -> dist/protect/runtime/report-listeners.cjs');

// The probe self-test's canary: a file of its own, which every probe path instruments like a dependency's,
// imported by the protect runtime as `@patchstack/connect/probe-canary`.
// It ships as written, so its map is the identity: each line to the same line of the source.
{
  const source = readFileSync('src/protect/probe-canary.cjs', 'utf8').replace(/\n$/, '');
  const lines = source.split('\n').length;
  writeFileSync('dist/probe-canary.cjs', `${source}\n//# sourceMappingURL=probe-canary.cjs.map\n`);
  writeFileSync('dist/probe-canary.cjs.map', JSON.stringify({
    version: 3,
    file: 'probe-canary.cjs',
    sources: ['../src/protect/probe-canary.cjs'],
    names: [],
    mappings: ['AAAA', ...Array(lines - 1).fill('AACA')].join(';'),
  }));
}
console.log('copied probe canary -> dist/probe-canary.cjs');

// Keep the loader and its ESM facade as separate files for Node resolution.
cpSync('src/hosted', 'dist/hosted', { recursive: true });
