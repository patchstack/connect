import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createSiteProject, heldBuildsMessage, installArgs, isPlainHtmlSite, lockfileRestoreMessage, pnpmHeldBuilds, restoreLockfileAfterFailedAdd, SITE_BUILD_SCRIPT, snapshotBeforeAdd } from '../src/bootstrap.js';

describe('bootstrap', () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(path.join(tmpdir(), 'ps-bootstrap-'));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('recognises a folder of pages with no package.json, and nothing else', () => {
    expect(isPlainHtmlSite(cwd)).toBe(false);
    writeFileSync(path.join(cwd, 'index.html'), '<html></html>');
    expect(isPlainHtmlSite(cwd)).toBe(true);
    writeFileSync(path.join(cwd, 'package.json'), '{}');
    expect(isPlainHtmlSite(cwd)).toBe(false);
  });

  it('writes a package.json named after the folder, in the format npm writes', () => {
    const site = path.join(cwd, 'My Pet Shop!');
    mkdirSync(site);
    createSiteProject(site);
    const text = readFileSync(path.join(site, 'package.json'), 'utf8');
    expect(JSON.parse(text)).toEqual({ name: 'my-pet-shop', version: '1.0.0', private: true, scripts: { build: SITE_BUILD_SCRIPT } });
    expect(text).toBe(`${JSON.stringify(JSON.parse(text), null, 2)}\n`);
  });

  it('adds node_modules and dist to an existing .gitignore without repeating what is there', () => {
    writeFileSync(path.join(cwd, '.gitignore'), '.env\n/dist');
    createSiteProject(cwd);
    expect(readFileSync(path.join(cwd, '.gitignore'), 'utf8')).toBe('.env\n/dist\nnode_modules\n');
  });

  it('builds a copy of the site in dist/, without the project files', () => {
    for (const file of ['index.html', 'style.css', 'script.js', '.patchstackrc.json', 'package-lock.json']) writeFileSync(path.join(cwd, file), file);
    mkdirSync(path.join(cwd, 'images'));
    writeFileSync(path.join(cwd, 'images', 'logo.svg'), 'svg');
    mkdirSync(path.join(cwd, 'node_modules'));
    createSiteProject(cwd);

    const script = (JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { scripts: { build: string } }).scripts.build;
    execFileSync('/bin/sh', ['-c', script], { cwd });

    for (const kept of ['index.html', 'style.css', 'script.js', 'images/logo.svg']) expect(existsSync(path.join(cwd, 'dist', kept)), kept).toBe(true);
    for (const left of ['package.json', 'package-lock.json', '.patchstackrc.json', 'node_modules', '.gitignore']) expect(existsSync(path.join(cwd, 'dist', left)), left).toBe(false);
  });

  it('uses each package manager’s own add command', () => {
    expect(installArgs('npm', '@patchstack/connect@1.2.3')).toEqual(['install', '--save', '@patchstack/connect@1.2.3']);
    expect(installArgs('bun', '@patchstack/connect')).toEqual(['add', '@patchstack/connect']);
    expect(installArgs('pnpm', '@patchstack/connect')).toEqual(['add', '@patchstack/connect']);
    expect(installArgs('pnpm', '@patchstack/connect', true)).toEqual(['add', '--workspace-root', '@patchstack/connect']);
    expect(installArgs('bun', '@patchstack/connect', true)).toEqual(['add', '@patchstack/connect']);
  });
  it('reads the packages pnpm is holding from its refusal, and nothing from any other failure', () => {
    const refusal = [
      'Error: ERR_PNPM_IGNORED_BUILDS',
      '',
      '  × adding a new package',
      '  ╰─▶ Ignored build scripts: esbuild@0.25.12, @scope/native@1.2.3,',
      '      sharp@0.34.0',
      '  help: Run "pnpm approve-builds" to pick which dependencies should be allowed',
      '        to run scripts.',
    ].join('\n');
    expect(pnpmHeldBuilds(refusal)).toEqual(['esbuild@0.25.12', '@scope/native@1.2.3', 'sharp@0.34.0']);
    expect(pnpmHeldBuilds('Error: ERR_PNPM_IGNORED_BUILDS')).toEqual([]);
    expect(pnpmHeldBuilds('ERR_PNPM_NO_MATURE_MATCHING_VERSION')).toBeNull();
    // pnpm versions that only warn about skipped build scripts did not refuse the install.
    expect(pnpmHeldBuilds('Ignored build scripts: esbuild@0.25.12')).toBeNull();
  });

  it('names the held packages and pnpm\'s approval command, never the install that would fail again', () => {
    const named = heldBuildsMessage(['esbuild@0.25.12']);
    expect(named).toContain('these packages may run their build scripts: esbuild@0.25.12');
    expect(named.split('\n').at(-1)).toBe('  pnpm approve-builds');
    expect(named).not.toContain('pnpm add');
    expect(heldBuildsMessage([])).toContain('some packages may run their build scripts');
  });

  it('puts pnpm-lock.yaml back when an add changed it and left package.json alone', () => {
    const manifest = path.join(cwd, 'package.json');
    const lockfile = path.join(cwd, 'pnpm-lock.yaml');
    writeFileSync(manifest, '{"name":"shop"}');
    writeFileSync(lockfile, "lockfileVersion: '9.0'\n");
    const before = snapshotBeforeAdd(cwd);

    expect(restoreLockfileAfterFailedAdd(cwd, before)).toBe('unchanged');

    writeFileSync(lockfile, "lockfileVersion: '9.0'\npackages:\n  '@patchstack/connect@1.2.3': {}\n");
    expect(restoreLockfileAfterFailedAdd(cwd, before)).toBe('restored');
    expect(readFileSync(lockfile, 'utf8')).toBe("lockfileVersion: '9.0'\n");
  });

  it('removes a pnpm-lock.yaml the add created, since the project had none', () => {
    writeFileSync(path.join(cwd, 'package.json'), '{"name":"shop"}');
    const before = snapshotBeforeAdd(cwd);
    writeFileSync(path.join(cwd, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");

    expect(restoreLockfileAfterFailedAdd(cwd, before)).toBe('restored');
    expect(existsSync(path.join(cwd, 'pnpm-lock.yaml'))).toBe(false);
  });

  it('says so when pnpm-lock.yaml cannot be put back, since pnpm will still reject the project', () => {
    writeFileSync(path.join(cwd, 'package.json'), '{"name":"shop"}');
    writeFileSync(path.join(cwd, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
    const before = snapshotBeforeAdd(cwd);
    // Setup does not write through a link, so a lockfile that is now one stays as pnpm left it.
    rmSync(path.join(cwd, 'pnpm-lock.yaml'));
    writeFileSync(path.join(cwd, 'elsewhere.yaml'), 'changed\n');
    symlinkSync(path.join(cwd, 'elsewhere.yaml'), path.join(cwd, 'pnpm-lock.yaml'));

    expect(restoreLockfileAfterFailedAdd(cwd, before)).toBe('failed');
    expect(readFileSync(path.join(cwd, 'elsewhere.yaml'), 'utf8')).toBe('changed\n');
    expect(lockfileRestoreMessage('unchanged')).toBeNull();
    expect(lockfileRestoreMessage('restored')).toContain('put pnpm-lock.yaml back as it was');
    expect(lockfileRestoreMessage('failed')).toContain('could not put it back');
    expect(lockfileRestoreMessage('failed')).toContain('ERR_PNPM_OUTDATED_LOCKFILE');
  });

  it('leaves pnpm-lock.yaml alone when package.json changed too, because the two may agree', () => {
    const lockfile = path.join(cwd, 'pnpm-lock.yaml');
    writeFileSync(path.join(cwd, 'package.json'), '{"name":"shop"}');
    writeFileSync(lockfile, "lockfileVersion: '9.0'\n");
    const before = snapshotBeforeAdd(cwd);
    writeFileSync(path.join(cwd, 'package.json'), '{"name":"shop","dependencies":{"@patchstack/connect":"1.2.3"}}');
    writeFileSync(lockfile, 'changed\n');

    expect(restoreLockfileAfterFailedAdd(cwd, before)).toBe('unchanged');
    expect(readFileSync(lockfile, 'utf8')).toBe('changed\n');
  });
});
