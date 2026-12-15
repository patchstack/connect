// What `setup` does before its own work when the project is not ready for it: give a plain HTML folder the
// small Node project Connect needs, and add `@patchstack/connect` to a project that does not have it. Both
// exist so that setup is one command — the one a person approves once — rather than a chain of them.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { PackageManager } from './guide.js';
import { writeProjectFileSync } from './safe-file.js';

/**
 * Copies the site into `dist/` for a build, leaving out what is not part of the site. The pages stay where
 * the person keeps them; the copy is what `mark-build` stamps as the live site, so the files they edit
 * never carry the production marker.
 */
export const SITE_BUILD_SCRIPT =
  `node -e "const fs=require('fs');` +
  `const skip=new Set(['node_modules','dist','package.json','package-lock.json','patchstack']);` +
  `fs.rmSync('dist',{recursive:true,force:true});fs.mkdirSync('dist');` +
  `for(const f of fs.readdirSync('.'))if(!skip.has(f)&&!f.startsWith('.'))fs.cpSync(f,'dist/'+f,{recursive:true})"`;

/** A folder with HTML pages at its root and no package.json: a site with no Node project yet. */
export function isPlainHtmlSite(cwd: string): boolean {
  if (existsSync(path.join(cwd, 'package.json'))) return false;
  try {
    return readdirSync(cwd).some((name) => name.toLowerCase().endsWith('.html'));
  } catch {
    return false;
  }
}

/** A package name npm accepts, from the folder's name. */
function packageNameFor(cwd: string): string {
  const name = path
    .basename(cwd)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return name === '' ? 'site' : name;
}

/**
 * Write the package.json a plain HTML site needs: a name and a build script that copies the site into
 * `dist/`, and nothing else. `node_modules` and `dist` are added to `.gitignore`.
 */
export function createSiteProject(cwd: string): void {
  const manifest = { name: packageNameFor(cwd), version: '1.0.0', private: true, scripts: { build: SITE_BUILD_SCRIPT } };
  // The format `npm` itself writes, so a later `npm install` does not reformat the file.
  writeProjectFileSync(cwd, path.join(cwd, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8' });

  const ignoreFile = path.join(cwd, '.gitignore');
  const existing = existsSync(ignoreFile) ? readFileSync(ignoreFile, 'utf8') : '';
  const lines = new Set(existing.split('\n').map((line) => line.trim()));
  const missing = ['node_modules', 'dist'].filter((entry) => !lines.has(entry) && !lines.has(`/${entry}`));
  if (missing.length > 0) {
    const separator = existing === '' || existing.endsWith('\n') ? '' : '\n';
    writeProjectFileSync(cwd, ignoreFile, `${existing}${separator}${missing.join('\n')}\n`, { encoding: 'utf8' });
  }
}

/** The package manager's own add command, as argv. */
export function installArgs(pm: PackageManager, spec: string): string[] {
  return pm === 'npm' ? ['install', '--save', spec] : ['add', spec];
}

/**
 * Add `@patchstack/connect` to the project with its own package manager, at the version that is running,
 * so the project gets the code the person just approved. With no version, the package manager picks the
 * newest one it allows. Like any install, the package manager runs the project's own install scripts. Its
 * output goes straight to the terminal unless `quiet` is set; then it is held back and returned, so the
 * caller can read why an install failed and decide how much of it to show.
 */
export function installSelf(cwd: string, pm: PackageManager, version: string | null, options: { quiet?: boolean } = {}): { ok: boolean; command: string; output: string | null } {
  const spec = version !== null && /^\d+\.\d+\.\d+/.test(version) ? `@patchstack/connect@${version}` : '@patchstack/connect';
  const args = installArgs(pm, spec);
  const quiet = options.quiet === true;
  const result = spawnSync(pm, args, { cwd, stdio: quiet ? 'pipe' : 'inherit', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, shell: process.platform === 'win32' });
  const output = quiet ? `${result.stdout ?? ''}${result.stderr ?? ''}`.trimEnd() : null;
  return { ok: result.status === 0, command: [pm, ...args].join(' '), output };
}

/**
 * The end of a held-back install log: enough to say why it failed. A long log can push setup's own
 * summary out of what an assistant gets to read.
 */
export function installFailureLines(output: string): string[] {
  return output.split('\n').slice(-INSTALL_FAILURE_LINES);
}

const INSTALL_FAILURE_LINES = 20;

/**
 * The packages pnpm named when it refused an install because their build scripts have not been allowed
 * or denied yet, or null when the install failed for another reason. pnpm refuses every install in the
 * project until that is decided, so running the same install again cannot succeed.
 */
export function pnpmHeldBuilds(output: string): string[] | null {
  if (!output.includes('ERR_PNPM_IGNORED_BUILDS')) return null;
  // The list can wrap over several lines; it ends where pnpm's own advice starts.
  const listed = /Ignored build scripts:([\s\S]*?)(?:\n\s*help:|\n\s*\n|$)/.exec(output)?.[1] ?? '';
  return listed.split(/[\s,]+/).filter((name) => /^@?[\w.-]+(?:\/[\w.-]+)?(?:@[\w.+-]+)?$/.test(name));
}

/** What setup says when pnpm is holding installs for a decision about build scripts. */
export function heldBuildsMessage(packages: string[]): string {
  const which = packages.length > 0 ? `these packages may run their build scripts: ${packages.join(', ')}` : 'some packages may run their build scripts';
  return [
    `pnpm will not install anything in this project until someone decides whether ${which}`,
    'That choice belongs to the project\'s owner, so setup did not make it and did not finish. Run this, choose, then run setup again:',
    '  pnpm approve-builds',
  ].join('\n');
}

/** `package.json` and `pnpm-lock.yaml` as they are before an add; null for a file that is not there. */
export interface AddSnapshot {
  manifest: Buffer | null;
  lockfile: Buffer | null;
}

function readOrNull(file: string): Buffer | null {
  try {
    return readFileSync(file);
  } catch {
    return null;
  }
}

export function snapshotBeforeAdd(cwd: string): AddSnapshot {
  return { manifest: readOrNull(path.join(cwd, 'package.json')), lockfile: readOrNull(path.join(cwd, 'pnpm-lock.yaml')) };
}

/**
 * Put `pnpm-lock.yaml` back as it was before an add that pnpm did not complete. pnpm can record the new
 * package in the lockfile and still leave `package.json` without it, and its frozen-lockfile installs,
 * the one inside `pnpm approve-builds` among them, refuse a project whose two files disagree. Nothing is
 * touched when `package.json` changed, because the lockfile may then be the one that matches it.
 * `failed` means the lockfile still disagrees with `package.json`, so the caller has to say so.
 */
export function restoreLockfileAfterFailedAdd(cwd: string, before: AddSnapshot): 'unchanged' | 'restored' | 'failed' {
  const manifest = readOrNull(path.join(cwd, 'package.json'));
  if (before.manifest === null || manifest === null || !manifest.equals(before.manifest)) return 'unchanged';
  const file = path.join(cwd, 'pnpm-lock.yaml');
  const lockfile = readOrNull(file);
  if (lockfile === null || (before.lockfile !== null && lockfile.equals(before.lockfile))) return 'unchanged';
  try {
    if (before.lockfile === null) rmSync(file);
    else writeProjectFileSync(cwd, file, before.lockfile);
    return 'restored';
  } catch {
    return 'failed';
  }
}

/** What setup says about `pnpm-lock.yaml` after a failed add, or null when the add left it as it was. */
export function lockfileRestoreMessage(outcome: 'unchanged' | 'restored' | 'failed'): string | null {
  if (outcome === 'unchanged') return null;
  const changed = 'pnpm changed pnpm-lock.yaml without adding Patchstack to package.json';
  return outcome === 'restored'
    ? `${changed}, so setup put pnpm-lock.yaml back as it was.`
    : `${changed}, and setup could not put it back. Until the two files agree, pnpm commands that check the lockfile, \`pnpm approve-builds\` among them, can end with ERR_PNPM_OUTDATED_LOCKFILE. A choice made there is saved all the same, and running setup again fixes the lockfile.`;
}

/** The CLI of the `@patchstack/connect` installed in this project, or null when there is none to run. */
export function installedCli(cwd: string): string | null {
  const dir = path.join(cwd, 'node_modules', '@patchstack', 'connect');
  try {
    const { bin } = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { bin?: unknown };
    const entry = typeof bin === 'string' ? bin : (bin as Record<string, unknown> | undefined)?.['patchstack-connect'];
    return typeof entry === 'string' ? path.join(dir, entry) : null;
  } catch {
    return null;
  }
}

/**
 * Finish setup with the version installed in the project rather than the one running, so the files setup
 * writes match the package the app imports. Runs that package's own CLI with the same arguments, in the
 * same directory, with this process's environment and output.
 */
export function runInstalledSetup(cli: string, args: string[], cwd: string): number {
  return spawnSync(process.execPath, [cli, ...args], { cwd, stdio: 'inherit' }).status ?? 1;
}
