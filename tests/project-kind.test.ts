import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { detectOtherProject } from '../src/project-kind.js';

describe('detectOtherProject', () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(path.join(tmpdir(), 'ps-kind-'));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it.each([
    ['requirements.txt', 'Python'],
    ['pyproject.toml', 'Python'],
    ['composer.json', 'PHP'],
    ['Gemfile', 'Ruby'],
    ['go.mod', 'Go'],
    ['wp-config.php', 'WordPress'],
  ])('recognises %s as %s', (marker, name) => {
    writeFileSync(path.join(cwd, marker), '');
    expect(detectOtherProject(cwd)).toEqual({ name, marker, javaScriptFolders: [] });
  });

  it('calls a WordPress site WordPress, not PHP', () => {
    for (const file of ['composer.json', 'index.php', 'wp-load.php']) writeFileSync(path.join(cwd, file), '');
    expect(detectOtherProject(cwd)?.name).toBe('WordPress');
  });

  it('leaves a project with a package.json, a plain HTML site and an empty folder alone', () => {
    expect(detectOtherProject(cwd)).toBeNull();
    writeFileSync(path.join(cwd, 'index.html'), '<html></html>');
    expect(detectOtherProject(cwd)).toBeNull();
    writeFileSync(path.join(cwd, 'composer.json'), '{}');
    writeFileSync(path.join(cwd, 'package.json'), '{}');
    expect(detectOtherProject(cwd)).toBeNull();
  });

  it('names the folders that hold a package.json, not dependency folders', () => {
    writeFileSync(path.join(cwd, 'composer.json'), '{}');
    for (const dir of ['web', 'admin', 'vendor', 'node_modules', '.cache', 'docs']) mkdirSync(path.join(cwd, dir));
    for (const dir of ['web', 'admin', 'vendor', 'node_modules', '.cache']) writeFileSync(path.join(cwd, dir, 'package.json'), '{}');
    expect(detectOtherProject(cwd)?.javaScriptFolders).toEqual(['admin', 'web']);
  });
});
