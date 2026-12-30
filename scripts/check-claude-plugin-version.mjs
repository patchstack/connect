#!/usr/bin/env node
// Fails when the Claude plugin changed without a higher `version` in its manifest.
//
// Claude Code and Anthropic's plugin directory tell an update apart by `version` in
// claude-plugin/.claude-plugin/plugin.json. A change merged under the version already released does not
// reach people who installed the plugin, and nothing else in CI notices.
//
// "Changed" is measured from the merge base, so commits that landed on the base branch meanwhile do not
// count. The version is compared with the base branch's tip, so two pull requests that each bump to the same
// number cannot both merge with it.
//
// Usage:  node scripts/check-claude-plugin-version.mjs [--base <ref>]     (default: origin/main)
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = 'claude-plugin';
const MANIFEST = `${PLUGIN}/.claude-plugin/plugin.json`;
const argBase = process.argv.indexOf('--base');
const base = argBase !== -1 ? process.argv[argBase + 1] : process.env.BASE_REF || 'origin/main';

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

const changed = git('diff', '--name-only', `${base}...HEAD`, '--', PLUGIN).split('\n').filter(Boolean);
if (changed.length === 0) {
  console.log(`${PLUGIN}/ is unchanged since ${base}; no version bump required.`);
  process.exit(0);
}

let before;
try {
  before = JSON.parse(git('show', `${base}:${MANIFEST}`)).version;
} catch {
  console.log(`${MANIFEST} does not exist at ${base}; the plugin is new, so there is nothing to bump from.`);
  process.exit(0);
}
const after = JSON.parse(readFileSync(join(root, MANIFEST), 'utf8')).version;

const parse = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v ?? '');
  if (!m) {
    console.error(`::error file=${MANIFEST}::version ${JSON.stringify(v)} is not MAJOR.MINOR.PATCH.`);
    process.exit(1);
  }
  return m.slice(1).map(Number);
};
const [a, b] = [parse(before), parse(after)];
const higher = b[0] !== a[0] ? b[0] > a[0] : b[1] !== a[1] ? b[1] > a[1] : b[2] > a[2];

if (!higher) {
  console.error(`::error file=${MANIFEST}::The Claude plugin changed (${changed.join(', ')}) but its version is ${after}, not higher than ${before} on ${base}. Raise "version" in ${MANIFEST}, or the change will not reach people who installed the plugin.`);
  process.exit(1);
}
console.log(`Claude plugin changed and its version moved from ${before} to ${after}.`);
