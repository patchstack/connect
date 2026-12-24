// Managed Patchstack Connector tag — Connect installs it for you.
//
// After a successful scan Connect ensures the site's root HTML shell
// carries the widget's one-liner CDN tag (the canonical install form from the
// widget docs: a single <script> with `data-site-uuid`, auto-initialising on
// DOMContentLoaded). The tag carries an ownership attribute so re-runs update
// it in place instead of stacking copies, and so `uninstall` flows can find it.
// A manual/legacy install (any other reference to the widget script) is always
// left untouched — we never convert or duplicate someone's hand-rolled tag.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_ENDPOINT } from './client.js';
import { findEleventyLayouts } from './eleventy.js';
import { writeProjectFileSync } from './safe-file.js';
import type { Config } from './types.js';

export const WIDGET_SCRIPT_URL = 'https://cdn.patchstack.com/patchstack-widget.js';

/** Attribute that tags the Connect-managed widget tag so re-runs update it. */
export const WIDGET_MARKER_ATTR = 'data-patchstack-connect-widget';

/** Substring that marks any widget install (managed or manual) in HTML. */
const WIDGET_NEEDLE = 'patchstack-widget';

/**
 * Root HTML shells Connect is willing to edit, in priority order:
 * Vite/plain SPA, CRA-style, SvelteKit. A framework whose root is code rather
 * than HTML has no entry here; a JSX one is handled by `ensureSourceWidget`'s
 * fallback below, and the rest get the snippet printed by `guide`. Eleventy's
 * layouts have no fixed names and come from `findEleventyLayouts`.
 */
export const SOURCE_SHELL_CANDIDATES = ['index.html', 'public/index.html', 'src/app.html'];

/**
 * The API origin the widget tag has to name: null for Patchstack's own, which the widget calls by
 * default, and undefined for an unconfirmed endpoint, which must neither add nor remove one.
 */
export function widgetApiBase(config: Pick<Config, 'endpoint' | 'endpointTrusted'>): string | null | undefined {
  if (config.endpointTrusted === false) return undefined;
  const { origin } = new URL(config.endpoint);
  return origin === new URL(DEFAULT_ENDPOINT).origin ? null : origin;
}

function apiBaseAttr(apiBase: string | null | undefined): string {
  if (!apiBase) return '';
  const { protocol, origin } = new URL(apiBase);
  if (protocol !== 'https:' && protocol !== 'http:') return '';
  const value = origin.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return ` data-api-base="${value}"`;
}

export function buildWidgetTag(siteUuid: string, apiBase?: string | null): string {
  return `<script src="${WIDGET_SCRIPT_URL}" data-site-uuid="${siteUuid}"${apiBaseAttr(apiBase)} defer ${WIDGET_MARKER_ATTR}="true"></script>`;
}

const API_BASE_ATTR_RE = /\s+data-api-base\s*=\s*(["'])(.*?)\1/i;

/** Set or drop only the API origin, so anything else added to the tag stays. */
function withApiBase(tag: string, apiBase: string | null | undefined): string {
  if (apiBase === undefined) return tag;
  const attr = apiBaseAttr(apiBase);
  if (API_BASE_ATTR_RE.test(tag)) return tag.replace(API_BASE_ATTR_RE, () => attr);
  return tag.replace(/data-site-uuid="[^"]*"/, (uuidAttr) => `${uuidAttr}${attr}`);
}

export type WidgetEnsureAction =
  /** No widget present — the managed tag was inserted before </body>. */
  | 'added'
  /** A managed tag named a different UUID or API origin — updated in place. */
  | 'updated'
  /** The managed tag is already present and current. */
  | 'unchanged'
  /** A manual (non-managed) widget install exists — left untouched. */
  | 'manual'
  /** The document has no </body> to anchor on — nothing was changed. */
  | 'no-body';

export interface WidgetEnsureResult {
  html: string;
  action: WidgetEnsureAction;
}

const MANAGED_TAG_RE = new RegExp(
  `<script[^>]*${WIDGET_MARKER_ATTR}[^>]*>\\s*</script>`,
  'i',
);

/**
 * Ensure a single HTML document carries the managed widget tag. Idempotent:
 * updates the managed tag in place, adopts (leaves alone) manual installs, and
 * only ever inserts immediately before </body>.
 */
export function ensureWidgetInHtml(html: string, siteUuid: string, apiBase?: string | null): WidgetEnsureResult {
  const tag = buildWidgetTag(siteUuid, apiBase);

  const managed = html.match(MANAGED_TAG_RE);
  if (managed !== null) {
    const next = managed[0].includes(`data-site-uuid="${siteUuid}"`) ? withApiBase(managed[0], apiBase) : tag;
    if (next === managed[0]) {
      return { html, action: 'unchanged' };
    }
    return { html: html.replace(MANAGED_TAG_RE, () => next), action: 'updated' };
  }

  if (html.includes(WIDGET_NEEDLE)) {
    return { html, action: 'manual' };
  }

  const bodyClose = html.match(/([ \t]*)<\/body>/i);
  if (bodyClose === null || bodyClose.index === undefined) {
    return { html, action: 'no-body' };
  }
  const indent = bodyClose[1] ?? '';
  const insertion = `${indent}  ${tag}\n${indent}</body>`;
  return {
    html: html.slice(0, bodyClose.index) + insertion + html.slice(bodyClose.index + bodyClose[0].length),
    action: 'added',
  };
}

/** The project's editable HTML shell or Eleventy layout, or null when there is none. */
export function findSourceShell(cwd: string): string | null {
  const roots = SOURCE_SHELL_CANDIDATES.filter((candidate) => existsSync(path.join(cwd, candidate)));
  const eleventy = findEleventyLayouts(cwd);
  if (eleventy === null) {
    return roots[0] ?? null;
  }
  // An Eleventy page without </body> takes its document from a layout.
  return (
    eleventy.shell ??
    roots.find((candidate) => /<\/body>/i.test(readFileSync(path.join(cwd, candidate), 'utf8'))) ??
    null
  );
}

export interface SourceWidgetResult {
  /** Project-relative path of the shell that was inspected, or null. */
  shell: string | null;
  action: WidgetEnsureAction | 'no-shell';
}

/**
 * Ensure the managed widget tag in the project's root shell. Edits at most that one file; returns
 * what happened so the caller can report it.
 *
 * `jsxShell` is the framework's root component, used only when the project has no plain HTML shell —
 * a server-rendered app (TanStack Start, Next, Remix) never produces one, and until this fallback
 * existed those projects were told to paste the tag themselves. That instruction was reliably missed:
 * a hosted builder's agent runs setup, reads "add this yourself", finishes, and the published site
 * carries no widget at all. Nothing downstream can tell that apart from a site that was never set up.
 *
 * The same tag works in both places. JSX reads `<script src="…" defer data-…="true" />` as an
 * element with a boolean `defer`, which is exactly what the HTML form means — and it is already the
 * snippet `guide` prints for these roots, so this inserts what a person following the instructions
 * would have typed.
 *
 * Deliberately NOT behind the production gate the marker uses. The marker claims the site is live;
 * the widget is how an owner claims the site in the first place, and that happens in the preview.
 */
export function ensureSourceWidget(
  cwd: string,
  siteUuid: string,
  jsxShell: string | null = null,
  apiBase?: string | null,
): SourceWidgetResult {
  // A real HTML shell always wins: it is the document the build actually serves, and on a stack that
  // has one the JSX hint would point at a component that merely renders into it.
  const shell = findSourceShell(cwd) ?? jsxShell;
  if (shell === null) {
    return { shell: null, action: 'no-shell' };
  }
  const file = path.join(cwd, shell);
  if (!existsSync(file)) {
    return { shell: null, action: 'no-shell' };
  }
  const before = readFileSync(file, 'utf8');
  const { html, action } = ensureWidgetInHtml(before, siteUuid, apiBase);
  if (html !== before) {
    writeProjectFileSync(cwd, file, html, { encoding: 'utf8' });
  }
  return { shell, action };
}

export type WidgetRemoveAction =
  /** The managed tag was taken out. */
  | 'removed'
  /** A manual (non-managed) widget install exists — left untouched. */
  | 'manual'
  /** No widget tag in the shell. */
  | 'absent'
  | 'no-shell';

/**
 * Take the managed widget tag out of the project's root shell, or out of any Eleventy template. Only the
 * tag Connect wrote is removed; a widget somebody added by hand is theirs, and is reported rather than edited.
 */
export function removeSourceWidget(cwd: string, jsxShell: string | null = null): { shell: string | null; action: WidgetRemoveAction } {
  const eleventy = findEleventyLayouts(cwd);
  const shell = findSourceShell(cwd) ?? jsxShell;
  // Which layout Eleventy settles on can change after the tag is written, so every template is checked.
  const files = (eleventy === null ? [shell] : [...new Set([shell, ...SOURCE_SHELL_CANDIDATES, ...eleventy.files])])
    .filter((file): file is string => file !== null && existsSync(path.join(cwd, file)));
  if (files.length === 0) return { shell: null, action: 'no-shell' };

  const line = new RegExp(`[ \\t]*${MANAGED_TAG_RE.source}[ \\t]*\\r?\\n?`, 'i');
  const removed: string[] = [];
  let manual: string | null = null;
  for (const name of files) {
    const file = path.join(cwd, name);
    const before = readFileSync(file, 'utf8');
    if (line.test(before)) {
      writeProjectFileSync(cwd, file, before.replace(line, ''), { encoding: 'utf8' });
      removed.push(name);
    } else if (before.includes(WIDGET_NEEDLE)) {
      manual ??= name;
    }
  }
  if (removed.length > 0) return { shell: removed.join(', '), action: 'removed' };
  return manual !== null ? { shell: manual, action: 'manual' } : { shell: files[0]!, action: 'absent' };
}
