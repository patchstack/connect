// fetch's redirect step, marked in undici's own source while its names are still there.
//
// The egress guard takes credentials off a redirect that undici's `fetch` follows to another origin. It
// tells fetch's follow from a request the application makes itself (after `redirect: 'manual'`) by the
// step that makes it, `httpRedirectFetch`, read from the call stack by name. A bundle minified after the
// build renames that function. The build plugins see undici's source before any minifier does, so they
// insert a wrapper under the step's name that runs the step, renamed, through the function the guard
// keeps under a global symbol; where no guard holds one, the step runs as it is. A minifier renames
// both functions but keeps what they do, so the guard still knows when the step is running. Only this
// declaration, matched exactly once in undici's fetch file (5.x to 7.x), is changed: nothing else in
// undici or the application is.
import type { Insertion } from './transform.js';

/** undici's fetch implementation: `lib/fetch/index.js` before 6.21, `lib/web/fetch/index.js` from then. */
const FETCH_FILES = new Set(['lib/fetch/index.js', 'lib/web/fetch/index.js']);

/** The step's declaration as undici writes it, `async` in early 5.x. */
const STEP = /\b(?:async\s+)?function\s+httpRedirectFetch(?=\s*\(\s*fetchParams\s*,\s*response\s*\)\s*\{)/g;

/** The step's own name once marked. A file that has it was marked already. */
const RENAMED = 'httpRedirectFetch$psStep';

const STEP_KEY = '@patchstack/connect.undiciRedirectStep';

/** Whether a package file is undici's fetch implementation. */
export function isUndiciFetchFile(found: { name: string; rel: string } | null): boolean {
  return found !== null && found.name === 'undici' && FETCH_FILES.has(found.rel.replace(/\\/g, '/'));
}

/**
 * The insertions that mark fetch's redirect step in `code`, or null where the declaration is not found
 * exactly once, or the file was marked already: then the file is left as it is.
 */
export function undiciRedirectMark(code: string): Insertion[] | null {
  if (code.includes(RENAMED)) return null;
  const found = [...code.matchAll(STEP)];
  if (found.length !== 1) return null;
  const at = found[0]!.index!;
  const nameEnd = at + found[0]![0].length;
  const wrapper =
    'function httpRedirectFetch (fetchParams, response) { ' +
    `const step = globalThis[Symbol.for(${JSON.stringify(STEP_KEY)})]; ` +
    `return typeof step === 'function' ? step(${RENAMED}, this, arguments) : ${RENAMED}.apply(this, arguments) } `;
  return [
    { pos: at, text: wrapper },
    { pos: nameEnd, text: RENAMED.slice('httpRedirectFetch'.length), before: true },
  ];
}
