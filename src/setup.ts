import { readFileSync } from 'node:fs';
import path from 'node:path';

import type { PackageManager } from './guide.js';
import { DEV_WRAPPER, MAP_COMMAND, MARK_BUILD_COMMAND, PACKAGE_CHANGE_SCRIPT, SCAN_COMMAND } from './own-scripts.js';
import { runProtect, runVerify } from './protect/install/index.js';
import { collectProtectLog } from './protect/install/util.js';
import type { ProtectResult, VerifyReport } from './protect/install/types.js';
import { writeProjectFileSync } from './safe-file.js';


interface PackageJson {
  scripts?: Record<string, string>;
  [key: string]: unknown;
}

/** Explicit opt-in: wrap a recognizable single dev command, not an arbitrary shell program. */
export function wireDevelopmentScript(cwd: string): { wired: boolean; changed: boolean } {
  const target = path.join(cwd, 'package.json');
  const raw = readFileSync(target, 'utf8');
  const pkg = JSON.parse(raw) as PackageJson;
  const dev = pkg.scripts?.dev;
  if (typeof dev !== 'string') return { wired: false, changed: false };
  if (dev.startsWith(DEV_WRAPPER)) return { wired: true, changed: false };
  // Windows package-manager shims need a shell. Preserve them rather than changing quoting or
  // enabling shell execution; a caller may pass an explicit Node entry to the wrapper instead.
  if (process.platform === 'win32' && !dev.startsWith('node ')) return { wired: false, changed: false };
  if (!/^(?:vite(?:\s|$)|next\s+dev(?:\s|$)|nuxt\s+dev(?:\s|$)|astro\s+dev(?:\s|$)|tsx\s+watch(?:\s|$)|node\s+--watch(?:\s|$)|nodemon(?:\s|$))/.test(dev)
    || /[^a-zA-Z0-9_./:= @,+\-]/.test(dev) || dev.includes('\n')) return { wired: false, changed: false };
  pkg.scripts!.dev = `${DEV_WRAPPER}${dev}`;
  const indent = raw.match(/^[\t ]+(?=")/m)?.[0] ?? '  ';
  writeProjectFileSync(cwd, target, `${JSON.stringify(pkg, null, indent)}${raw.endsWith('\n') ? '\n' : ''}`, { encoding: 'utf8' });
  return { wired: true, changed: true };
}

export interface WireBuildScriptsResult {
  changed: boolean;
  strategy: 'build-chain' | 'lifecycle-hooks' | 'postinstall-only';
  detail: string;
}

export interface SetupProtectionResult {
  install: ProtectResult;
  verification: VerifyReport;
  /** What the installer said while it ran, for `--verbose`. */
  log: string[];
}

/**
 * Install the runtime guard after setup has provisioned a site UUID, then inspect
 * the resulting seam. Verification is deliberately separate from the installer's
 * best-effort result: an adapter can scaffold files but still need a manual merge
 * when an existing framework seam cannot safely be overwritten.
 */
export function setupProtection(cwd: string, opts: { probes?: boolean } = {}): SetupProtectionResult {
  const { result: install, lines: log } = collectProtectLog(() => runProtect(cwd, { probes: opts.probes !== false }));
  const verification = runVerify(cwd);
  return { install, verification, log };
}

/** Add `command` after an existing lifecycle hook without duplicating it. */
function appendHook(existing: string | undefined, command: string): string {
  if (existing === undefined || existing.trim().length === 0) {
    return command;
  }
  if (existing.includes(command)) {
    return existing;
  }
  return `${existing} && ${command}`;
}

/**
 * Report after every npm command that changes the installed packages. npm skips the project's `postinstall`
 * when it adds, updates or removes a named package; `dependencies` is the script it does run then.
 */
function appendPackageChangeHook(existing: string | undefined): string {
  if (existing?.includes(SCAN_COMMAND)) return existing;
  return existing === undefined || existing.trim().length === 0
    ? PACKAGE_CHANGE_SCRIPT
    : `${existing} && ${PACKAGE_CHANGE_SCRIPT}`;
}

/** Put a cleanup command first in an `&&` lifecycle chain without duplicating it. */
function prependHook(existing: string | undefined, command: string): string {
  if (existing === undefined || existing.trim().length === 0) return command;
  const escaped = command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`^\\s*${escaped}\\s*(?:;|\\|\\|)`).test(existing)) return existing;

  // A second scan after a map upload would clear the identity the upload just stamped.
  const remaining = splitAndChain(existing)
    .filter((part) => part.trim() !== command && part.trim().length > 0);

  return [command, ...remaining].join(' && ');
}

/** Only standalone commands may be reordered; quoted text and shell groups stay intact. */
function splitAndChain(source: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote = '';
  const groups: {close: string; quote: string}[] = [];
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (char === '\\' && quote !== "'") { i++; continue; }
    if (quote === "'" || quote === '`') {
      if (char === quote) quote = quote === '`' ? groups.pop()!.quote : '';
      continue;
    }
    if (char === '`') { groups.push({close:'`',quote}); quote = '`'; continue; }
    if (char === '$' && (source[i + 1] === '(' || source[i + 1] === '{')) {
      groups.push({close:source[++i] === '(' ? ')' : '}',quote});
      quote = '';
      continue;
    }
    if (quote) { if (char === quote) quote = ''; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '#' && (i === 0 || /\s/.test(source[i - 1]!))) {
      const newline = source.indexOf('\n', i);
      if (newline === -1) break;
      i = newline;
      continue;
    }
    if (char === '(' || char === '{') groups.push({close:char === '(' ? ')' : '}',quote:''});
    if (char === groups.at(-1)?.close) quote = groups.pop()!.quote;
    if (groups.length === 0 && char === '&' && source[i + 1] === '&') {
      parts.push(source.slice(start, i).trim());
      start = ++i + 1;
    }
  }
  parts.push(source.slice(start).trim());
  return parts;
}

/** A prebuild without the scan and map steps, which the build runs itself; undefined when nothing else is left. */
function withoutScanAndMap(prebuild: string | undefined): string | undefined {
  if (prebuild === undefined) return undefined;
  const parts = splitAndChain(prebuild);
  const kept = parts.filter((part) => part !== SCAN_COMMAND && part !== MAP_COMMAND);
  if (kept.length === parts.length) return prebuild;
  return kept.length > 0 ? kept.join(' && ') : undefined;
}

/** Map after source-generating prebuild commands, including when an older map step came first. */
function finishWithMap(existing: string): string {
  if (/(?:^|&&|;)\s*patchstack-connect map --upload\s*$/.test(existing)) return existing;
  return `${existing} && ${MAP_COMMAND}`;
}

/** A literal bundler step can be preceded by code generation inside the build script itself. */
function mapBeforeBundler(source: string): string | null {
  const parts = splitAndChain(source);
  const builders = parts.flatMap((part, index) => /^(?:next|vite|astro|nuxt)\s+build(?:\s|$)/.test(part.trim()) ? [index] : []);
  if (builders.length !== 1) return null;
  const index = builders[0]!;
  if (parts[index - 1]?.trim() !== MAP_COMMAND) parts.splice(index, 0, MAP_COMMAND);
  return parts.join(' && ');
}

/**
 * Wire a scan after dependency installs and around the project's build without
 * invoking a shell. npm also gets a scan after each package change; other managers have no such script.
 * Only npm is assumed to run pre/post build hooks. Other managers get a direct build chain, independent of their version and lifecycle settings. Existing
 * commands are preserved and the operation is idempotent.
 */
export function wireBuildScripts(
  cwd: string,
  packageManager: PackageManager,
): WireBuildScriptsResult {
  const target = path.join(cwd, 'package.json');
  const raw = readFileSync(target, 'utf8');
  const pkg = JSON.parse(raw) as PackageJson;
  const scripts = pkg.scripts ?? {};
  const build = scripts.build;
  const installScripts: Record<string, string> = {
    postinstall: appendHook(scripts.postinstall, SCAN_COMMAND),
    ...(packageManager === 'npm' ? { dependencies: appendPackageChangeHook(scripts.dependencies) } : {}),
  };
  const installWired = Object.entries(installScripts).every(([name, command]) => scripts[name] === command);

  if (build === undefined || build.trim().length === 0) {
    if (installWired) {
      return {
        changed: false,
        strategy: 'postinstall-only',
        detail: 'dependency-install scan already wired; no build script to integrate.',
      };
    }
    Object.assign(scripts, installScripts);
  } else if (packageManager !== 'npm') {
    let nextBuild = prependHook(build, SCAN_COMMAND);
    const ordered = mapBeforeBundler(nextBuild);
    if (ordered !== null) {
      nextBuild = ordered;
    } else if (!/^\s*patchstack-connect scan\s*&&\s*patchstack-connect map --upload(?:\s*(?:&&|;)|\s*$)/.test(nextBuild)) {
      nextBuild = nextBuild.replace(SCAN_COMMAND, `${SCAN_COMMAND} && ${MAP_COMMAND}`);
    }
    if (!nextBuild.includes(MARK_BUILD_COMMAND)) {
      nextBuild = `${nextBuild} && ${MARK_BUILD_COMMAND}`;
    }
    if (nextBuild === build && installWired) {
      return {
        changed: false,
        strategy: 'build-chain',
        detail: 'dependency-install scan and build chain already wired.',
      };
    }
    Object.assign(scripts, installScripts);
    scripts.build = nextBuild;
  } else {
    // The scan and map run once a build. Where the build script runs steps of its own before the bundler
    // (a code generator), they go inline: scan first, map immediately before the bundler. Otherwise they
    // go in prebuild, the scan ahead of any existing prebuild command, which may create and upload the
    // map the bundled guard should retain. The probe steps the installer added do not make the build a
    // chain of its own, and wherever a previous run put them, they stay.
    const inline = build.includes(SCAN_COMMAND) || (!scripts.prebuild?.includes(SCAN_COMMAND)
      && splitAndChain(build).filter((part) => !/^\s*patchstack-connect probes (?:instrument|restore)\b/.test(part)).length > 1);
    const chained = inline ? mapBeforeBundler(prependHook(build, SCAN_COMMAND)) : null;
    const nextBuild = chained ?? build;
    const prebuild = chained !== null ? withoutScanAndMap(scripts.prebuild) : finishWithMap(prependHook(scripts.prebuild, SCAN_COMMAND));
    const postbuild = appendHook(scripts.postbuild, MARK_BUILD_COMMAND);
    if (
      prebuild === scripts.prebuild &&
      postbuild === scripts.postbuild &&
      installWired
      && nextBuild === build
    ) {
      return {
        changed: false,
        strategy: 'lifecycle-hooks',
        detail: 'dependency-install, package-change, prebuild, and postbuild hooks are already wired.',
      };
    }
    Object.assign(scripts, installScripts);
    scripts.build = nextBuild;
    if (prebuild === undefined) delete scripts.prebuild;
    else scripts.prebuild = prebuild;
    scripts.postbuild = postbuild;
  }

  pkg.scripts = scripts;
  const indentMatch = raw.match(/^[\t ]+(?=")/m)?.[0];
  const indent = indentMatch?.includes('\t') ? '\t' : indentMatch?.length ?? 2;
  const trailingNewline = raw.endsWith('\n') ? '\n' : '';
  writeProjectFileSync(cwd, target, `${JSON.stringify(pkg, null, indent)}${trailingNewline}`, { encoding: 'utf8' });

  if (build === undefined || build.trim().length === 0) {
    return {
      changed: true,
      strategy: 'postinstall-only',
      detail: 'added a dependency-install scan; package.json has no build script.',
    };
  }

  return packageManager !== 'npm'
    ? {
        changed: true,
        strategy: 'build-chain',
        detail: 'added a dependency-install scan and chained scan/map-upload/mark-build around the build.',
      }
    : {
        changed: true,
        strategy: 'lifecycle-hooks',
        detail: 'added scans to postinstall/dependencies/prebuild, map upload before bundling, and mark-build to postbuild.',
      };
}
