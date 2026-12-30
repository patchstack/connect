// Whether the app's own Content-Security-Policy leaves the Patchstack widget out.
//
// A policy that does not allow the widget's two origins makes the browser block it, and nothing on the page
// says so: the tag is in the HTML, so the widget reads as added. Read from the project's files only, and
// nothing is evaluated, so a policy assembled at runtime somewhere else is not found.

import { readFileSync } from 'node:fs';
import path from 'node:path';

/** The origin the widget loads from, and the one it calls unless its tag names another. */
const SCRIPT_ORIGIN = 'https://cdn.patchstack.com';
const API_ORIGIN = 'https://api.patchstack.com';

/** Files that set response headers for the frameworks and hosts Connect sets up. */
const HEADER_CONFIGS = [
  'next.config.js',
  'next.config.mjs',
  'next.config.cjs',
  'next.config.ts',
  'middleware.ts',
  'middleware.js',
  'src/middleware.ts',
  'src/middleware.js',
  'proxy.ts',
  'proxy.js',
  'src/proxy.ts',
  'src/proxy.js',
  'vercel.json',
  'netlify.toml',
  '_headers',
  'public/_headers',
];

/** Where an Express-style server configures helmet. */
const SERVER_ENTRIES = [
  'server.js',
  'server.ts',
  'app.js',
  'app.ts',
  'index.js',
  'index.ts',
  'src/server.js',
  'src/server.ts',
  'src/app.js',
  'src/app.ts',
  'src/index.js',
  'src/index.ts',
];

const CSP_META_RE = /<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy\b[^>]*>/i;

export interface BlockingCsp {
  /** The file that sets the policy, from the app directory, or `helmet` when the dependency sets it. */
  source: string;
  helmet: boolean;
}

function readText(dir: string, rel: string): string | null {
  try {
    return readFileSync(path.join(dir, rel), 'utf8');
  } catch {
    return null;
  }
}

function namesWidgetOrigins(text: string, apiOrigin: string): boolean {
  return [SCRIPT_ORIGIN, apiOrigin].every((origin) => text.includes(new URL(origin).host));
}

function dependsOnHelmet(dir: string): boolean {
  const text = readText(dir, 'package.json');
  if (text === null) return false;
  try {
    const pkg = JSON.parse(text) as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
    return 'helmet' in (pkg.dependencies ?? {}) || 'helmet' in (pkg.devDependencies ?? {});
  } catch {
    return false;
  }
}

/**
 * The Content-Security-Policy this app sets that does not yet allow the widget, or null.
 *
 * Looks at the page shell's CSP meta tag, then the header configs above, then `helmet` among the app's
 * dependencies (helmet sends a policy by default). A policy whose text already names both Patchstack
 * origins is left alone, so a second run does not repeat the warning once the entries are in.
 */
export function findBlockingCsp(appDir: string, shell: string | null, apiBase?: string | null): BlockingCsp | null {
  const apiOrigin = apiBase ?? API_ORIGIN;
  if (shell !== null) {
    const meta = readText(appDir, shell)?.match(CSP_META_RE)?.[0];
    if (meta !== undefined && !namesWidgetOrigins(meta, apiOrigin)) return { source: shell, helmet: false };
  }

  for (const file of HEADER_CONFIGS) {
    const text = readText(appDir, file);
    if (text !== null && /content-security-policy/i.test(text) && !namesWidgetOrigins(text, apiOrigin)) {
      return { source: file, helmet: false };
    }
  }

  if (dependsOnHelmet(appDir)) {
    const allowed = SERVER_ENTRIES.some((file) => {
      const text = readText(appDir, file);
      return text !== null && namesWidgetOrigins(text, apiOrigin);
    });
    if (!allowed) return { source: 'helmet', helmet: true };
  }

  return null;
}

/** What to add, one line each: the directives, then helmet's own form of them when helmet sets the policy. */
export function widgetCspHint(found: BlockingCsp, apiBase?: string | null): string[] {
  const apiOrigin = apiBase ?? API_ORIGIN;
  const lines = [
    `  script-src 'self' ${SCRIPT_ORIGIN}`,
    `  connect-src 'self' ${apiOrigin}`,
  ];
  if (found.helmet) {
    lines.push(
      'With helmet, pass them as directives; helmet keeps its other defaults:',
      '  helmet({ contentSecurityPolicy: { directives: {',
      `    "script-src": ["'self'", "${SCRIPT_ORIGIN}"],`,
      `    "connect-src": ["'self'", "${apiOrigin}"],`,
      '  } } })',
    );
  }
  return lines;
}

/** Where the policy is set, as the report names it. */
export function cspSourceLabel(found: BlockingCsp): string {
  return found.helmet ? 'helmet (in package.json)' : found.source;
}
