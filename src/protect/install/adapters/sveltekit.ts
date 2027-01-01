// Adapter: SvelteKit. Wires the guard as a server hook (`src/hooks.server.ts` → `handle`).
import { hasDependency } from '../util.js';
import { wireSeam, verifySeam, type SeamSpec } from '../seam.js';
import { buildsWithoutServer } from '../../../architecture.js';
import type { Adapter, WireOptions, WireResult, VerifyResult } from '../types.js';

const SPEC: SeamSpec = {
  templateName: 'sveltekit-hooks.ts',
  candidates: ['src/hooks.server.ts', 'src/hooks.server.js'],
  target: 'src/hooks.server.ts',
  marker: 'patchstack-sveltekit',
  planHint: 'add the guard to your `handle` (compose with `sequence()` from "@sveltejs/kit/hooks"), then: npx @patchstack/connect protect --check',
  seamLabel: 'SvelteKit server hook',
};

function detect(cwd: string): boolean {
  // A static build runs its hooks at prerender time only; a server beside it is what needs the guard.
  return hasDependency(cwd, '@sveltejs/kit') && buildsWithoutServer(cwd, 'sveltekit') === null;
}

function wire(cwd: string, opts: WireOptions): WireResult {
  return wireSeam(cwd, opts, SPEC);
}

function verify(cwd: string): VerifyResult {
  return verifySeam(cwd, SPEC);
}

export const sveltekitAdapter: Adapter = {
  name: 'sveltekit',
  label: 'SvelteKit',
  detect,
  wire,
  verify,
};
