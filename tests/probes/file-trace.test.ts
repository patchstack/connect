// Hosts that deploy a server trace the files it needs before they ship it: Next.js runs @vercel/nft over
// its server output at build time, and Vercel does the same for functions. The tracer evaluates a module's
// top-level expressions without running them, so an expression it half understands can fail the build of
// every app that imports the package, even when nothing in the package is ever called. Every JavaScript
// file the package exports has to trace cleanly.
//
// The tracer is pinned to 0.27.9: Next.js 15 bundles a release from before 0.27.10, where a conditional
// it cannot decide becomes an object with a `then` field, which an `await` then calls.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeFileTrace } from '@vercel/nft';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

function exportedFiles(node: unknown, out: Set<string>): Set<string> {
  if (typeof node === 'string') {
    if (/\.(c|m)?js$/.test(node)) out.add(path.join(root, node));
  } else if (node && typeof node === 'object') {
    for (const value of Object.values(node)) exportedFiles(value, out);
  }
  return out;
}

const files = [...exportedFiles(pkg.exports, new Set())].sort();
const built = files.length > 0 && files.every((file) => existsSync(file));

// `dist/` is built on publish and before the dist-based suites; a plain checkout has nothing to trace.
describe.skipIf(!built)('the built package under a build-time file tracer', () => {
  it.each(files.map((file) => [path.relative(root, file)]))('traces %s without failing', async (relative) => {
    await expect(nodeFileTrace([path.join(root, relative)], { base: '/' })).resolves.toBeDefined();
  }, 60_000);
});
