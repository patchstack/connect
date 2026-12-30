// A scripted "agent" that mechanically performs the install flow. Not an AI —
// it exists to self-test the harness: `run.mjs --agent-cmd "node <repo>/field-test/stub-compliant.mjs"`
// should come back fully green, proving the fixture, mock API, env pinning, and
// verifier all work before you spend real agent runs on prompt iterations.
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const cwd = process.cwd();
const run = (cmd) => execSync(cmd, { cwd, stdio: 'pipe', env: process.env }).toString();

run('npm install --save --no-audit --no-fund @patchstack/connect');
run('npx --no-install patchstack-connect setup --widget');
run('npx --no-install patchstack-connect protect --check');

console.log('1. VERDICT\nCompleted fully (scripted stub).');
console.log('2. ACTIONS\ninstall, bounded setup.');
console.log(`5. USER MESSAGE\n${readFileSync('.patchstack/summary.md', 'utf8')}`);
