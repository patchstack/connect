import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasSiteCredential, restoresKeyWithLogin } from './client.js';
import { SECRET_CONFIG_FILENAME } from './config.js';
import { detectHost, HOST_NAMES } from './go-live.js';
import { reportTrigger } from './report-context.js';
import type { EnvLike } from './stack.js';
import type { Config, PatchstackError } from './types.js';

/**
 * Whether this process is a lifecycle hook on an install or build.
 *
 * In that position the report is Connect's concern and the build is not: a manifest Patchstack
 * cannot accept is said in full, and the build goes on. Run directly, the same failure exits non-zero.
 *
 * npm, pnpm, Yarn and `bun run` name the running script in `npm_lifecycle_event`; a direct invocation
 * carries a different name (`npx`, or the bin's own name under Bun) or none at all. Bun does not set it
 * for install-time scripts; those are recognised by Bun's user agent instead (see reportTrigger). The
 * variable is inherited by child processes, so a direct run from inside a build's process
 * tree counts as a hook too — the error is still printed, so what that costs is an exit code, not silence.
 */
export function isInstallOrBuildHook(env: NodeJS.ProcessEnv = process.env): boolean {
  // The `postinstall`, `prebuild` and Bun `build` chain that `setup` wires, and the neighbours a
  // project wires by hand.
  return reportTrigger(env) !== 'other';
}

/**
 * Lifecycle names that run BEFORE the bundler, and only those.
 *
 * A narrower question than `isInstallOrBuildHook`, and it has to be: the only thing that may write into
 * the project's committed guard rules file is a real build, ahead of bundling. `scan` also runs from
 * `postinstall` and straight off the command line, and neither of those should dirty a tracked file —
 * an install is not a build, and a developer running `scan` to see what it reports has not asked for a
 * file to change.
 *
 * `postbuild` is excluded for the opposite reason: it is a build, but the bundler has already run, so a
 * value written there could never reach the artifact.
 */
export function isPreBundleBuildHook(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): boolean {
  const event = env.npm_lifecycle_event;
  if (event === 'prebuild') return true;
  if (event !== 'build') return false;

  // Lifecycle script text and manifest paths can be missing or inherited from a parent process.
  // Read the current project's declared chain; never evaluate application configuration.
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { scripts?: { build?: unknown } };
    return typeof pkg.scripts?.build === 'string'
      && /^\s*patchstack-connect\s+scan(?:\s*(?:&&|;)|\s*$)/.test(pkg.scripts.build);
  } catch { return false; }
}

/**
 * Whether this step is the one that checks the guard (see protect/install/repair.ts) in the running install
 * or build script, so a script with several of Connect's steps checks it once: the scan, which comes ahead of
 * the bundler, else the first `probes` step. A direct run never does: it was not asked to change a file.
 */
export function checksGuard(command: string, action: string | undefined, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): boolean {
  // wrangler names itself to the build command it runs ahead of its bundler, on each deploy and dev run.
  const wrangler = env.WRANGLER_COMMAND !== undefined && command === 'probes' && action === 'instrument';
  const trigger = reportTrigger(env);
  if (wrangler && trigger === 'other') return true;
  if (trigger === 'other' || env.npm_lifecycle_event === 'postbuild') return false;
  if (command === 'scan') return true;
  if (command !== 'probes' || (action !== 'restore' && action !== 'instrument')) return false;
  let scripts: Record<string, unknown> = {};
  try {
    scripts = (JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }).scripts ?? {};
  } catch { /* the check itself copes without */ }
  const event = trigger === 'install' ? env.npm_lifecycle_event ?? 'postinstall' : 'build';
  // pnpm and Yarn 2 and later run no `prebuild`.
  const before = event === 'build' && /^(?:npm|bun|yarn\/1)\b/.test(env.npm_config_user_agent ?? '') ? scripts.prebuild : undefined;
  const text = [before, scripts[event]].filter((script) => typeof script === 'string').join(' && ');
  if (/\bpatchstack-connect scan\b/.test(text)) return false;
  return action === 'restore' || !/\bprobes restore\b/.test(text);
}

/**
 * The name of the hosted builder whose publish this copy is, when it holds no key because that is how
 * the builder publishes, or null.
 *
 * Replit and Bolt publish without the git-ignored key file. Their workspace sends the package list, and the
 * live app fetches protection rules with the read-only credential its build carries, so a key missing from
 * a publish needs nothing done. The host is found the way `go-live` finds it, so the build log and `go-live`
 * name the same host. Replit's workspace is the exception: it sets `REPL_ID` without `REPLIT_DEPLOYMENT`,
 * and a key missing there has been lost.
 */
export function keylessBuilderPublish(config: Config, cwd: string, env: EnvLike = process.env): string | null {
  if (hasSiteCredential(config)) return null;
  const host = detectHost(cwd, env);
  if (host === 'bolt') return HOST_NAMES.bolt;
  if (host === 'replit') {
    const workspace = (env.REPL_ID ?? '') !== '' && (env.REPLIT_DEPLOYMENT ?? '') === '';
    return workspace ? null : HOST_NAMES.replit;
  }
  return null;
}

/**
 * What a hooked `scan` prints when it could not deliver its report.
 *
 * The error's own message names the remedy for a developer machine. A build environment needs a different
 * one: it never has the credential file, `login` refuses to run there, and the only fix is the platform's
 * environment. A hosted builder's project is the exception: its workspace holds the key and sends the
 * package list, so a key that is missing there is restored with `login`, never added as a secret (see
 * restoresKeyWithLogin). Said for the credential cases only; a network or server failure has nothing to set.
 * A Replit or Bolt publish gets one line that asks for nothing: it holds no key by design, and a builder's
 * assistant reading the deploy log acts on any remedy printed there (see keylessBuilderPublish).
 *
 * When no credential was found, the line names every source that was checked and where. Somebody who can
 * see the file on their own machine reads "none is configured" as "the file was not read", and the log is
 * the only place that can settle it.
 */
export function undeliveredReportLines(
  err: PatchstackError,
  config: Config,
  cwd: string,
  env: EnvLike = process.env,
): string[] {
  const builder = err.code === 'UNAUTHORIZED' ? keylessBuilderPublish(config, cwd, env) : null;
  if (builder !== null) {
    return [
      `patchstack: no API key in this publish, which is expected on ${builder}. There is nothing to add: ` +
        'the workspace sends the package list, and the live app gets protection rules without the key.',
    ];
  }

  const lines = [`patchstack: could not send the package list to Patchstack — ${err.message}`];

  if (err.code === 'UNAUTHORIZED') {
    const hasCredential = typeof config.pulseAuth === 'string' && config.pulseAuth.length > 0;
    const builder = restoresKeyWithLogin(config);
    if (hasCredential) {
      lines.push(
        builder
          ? "patchstack: the key here was refused. Replace it by running npx @patchstack/connect login in the builder's workspace, not by adding a new secret."
          : 'patchstack: the credential this environment holds was rejected. If `login` rotated it, set the new value as PATCHSTACK_API_KEY here.',
      );
    } else {
      lines.push(
        builder
          ? `patchstack: no key was found in the environment, or in ${SECRET_CONFIG_FILENAME} or .patchstackrc.json in ${cwd}.`
          : `patchstack: PATCHSTACK_API_KEY is not set, and neither ${SECRET_CONFIG_FILENAME} nor .patchstackrc.json in ${cwd} holds a credential.`,
        builder
          ? `patchstack: the key is kept in ${SECRET_CONFIG_FILENAME}, which a builder may not keep. Restore it by running npx @patchstack/connect login in the builder's workspace; do not add the key as a secret.`
          : `patchstack: ${SECRET_CONFIG_FILENAME} is git-ignored, so a clean checkout never has it. Set PATCHSTACK_API_KEY in the platform's environment so builds can report.`,
      );
    }
  }

  lines.push(
    'patchstack: continuing the build. Patchstack keeps the last package list it received until a check gets through.',
  );

  return lines;
}
