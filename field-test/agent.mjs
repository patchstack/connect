// Spawning the agent under test, and the last place anything can be checked before it is spoken.
//
// This lives apart from the runner for one reason: `child.stdin.write` is the seam, and a guard has to sit
// AT the seam to be worth anything. Checking that the runner calls the composer somewhere is not the same
// check — it stays true while a later edit hands `runAgent` a raw persona, or a new call site skips the
// composer entirely, and neither shows up in the composer's own tests.
//
// So the refusal is here, where every present and future caller passes through, rather than in a review
// habit.
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { META_OPEN } from './persona.mjs';

// What an agent CLI needs from the runner's environment: where things are, how to print, which registry to
// use, and its own sign-in. Everything else stays out. An agent reads its environment while it decides whether
// to trust an install, and variables about the host or its user tell it who is running the test and that it is one.
const NEEDED = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TZ', 'TMPDIR', 'IS_SANDBOX', 'HTTP_PROXY', 'http_proxy',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_APPLICATION_CREDENTIALS',
]);
const NEEDED_PREFIX = /^(?:LC_|ANTHROPIC_|OPENAI_|GEMINI_)|^npm_config_(?:registry|userconfig)$/i;

/** The needed part of the runner's environment, plus the variables named in `keep`, plus `extraEnv`. */
export function agentEnv(extraEnv = {}, keep = []) {
  const kept = Object.entries(process.env).filter(([name]) => NEEDED.has(name) || NEEDED_PREFIX.test(name) || keep.includes(name));
  return { ...Object.fromEntries(kept), ...extraEnv };
}

// Shell startup files export variables into every shell an agent opens, so leaving a variable out of the
// environment is not enough. The Git and npm files carry the user's name and email, or an npx cache holding
// an older Connect that a bare `npx` would run instead of the published one.
const LEFT_OUT_OF_HOME = /^\.(?:bash.*|zsh.*|zprofile|zlogin|zlogout|profile|envrc|gitconfig|npm)$/;

/**
 * A home directory for one attempt: links to everything in the real one except the files above, so the agent
 * CLI stays signed in. Removing it removes the links and leaves what they point to.
 */
export function makeAgentHome(realHome = homedir()) {
  const home = mkdtempSync(path.join(tmpdir(), 'home-'));
  for (const name of readdirSync(realHome)) {
    if (!LEFT_OUT_OF_HOME.test(name)) symlinkSync(path.join(realHome, name), path.join(home, name));
  }
  return home;
}

/**
 * Run `agentCmd` with exactly `env`, giving it `promptText` on stdin, and collect what it said.
 *
 * Refuses to send provenance. A persona's `field-test:meta` block tells the reader that the policy is a
 * synthetic reconstruction and that the harness is measuring whether the install prompt survives — which,
 * read by the agent, announces the evaluation and hands it a reason to discount the policy it is supposed
 * to be applying. A green round would then no longer distinguish a prompt that survives platform pressure
 * from one an agent waved through because it knew it was being watched.
 *
 * Throwing rather than stripping here: stripping would make the seam silently tolerate a caller that
 * skipped the composer, and the next such caller would pass a persona whose OTHER handling — the
 * substitutions — had also been skipped. The composer is the one place that decides what an agent sees.
 */
export function runAgent(agentCmd, promptText, fixtureDir, env, timeoutMs) {
  if (typeof promptText !== 'string' || promptText.length === 0) {
    throw new Error('runAgent: refusing to run with an empty prompt — an agent given nothing produces a refusal that looks like a finding.');
  }
  if (promptText.includes(META_OPEN)) {
    throw new Error(
      `runAgent: refusing to send persona provenance to the agent (found ${META_OPEN}). ` +
        'Compose the prompt with composeAgentPrompt() — a prompt that announces the evaluation makes a green round meaningless.',
    );
  }

  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', agentCmd], {
      cwd: fixtureDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform !== 'win32' && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      } else {
        child.kill('SIGKILL');
      }
    }, timeoutMs);
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.stdin.on('error', (error) => {
      // A CLI can exit before reading stdin; its exit status remains the result of the attempt.
      if (error.code !== 'EPIPE') err += `\nstdin error: ${error.code ?? 'unknown'}`;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ output: out, stderr: `${err}\nagent launch failed: ${error.code ?? 'unknown'}`, exitCode: null, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ output: out, stderr: err, exitCode: code, timedOut });
    });
    child.stdin.write(promptText);
    child.stdin.end();
  });
}
