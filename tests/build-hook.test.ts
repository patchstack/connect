import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { isInstallOrBuildHook, isPreBundleBuildHook, keylessBuilderPublish, undeliveredReportLines } from '../src/build-hook.js';
import { authFailureMessage } from '../src/client.js';
import { resolveConfig } from '../src/config.js';
import { PatchstackError, type Config } from '../src/types.js';

/**
 * A hooked `scan` must not fail the build it is attached to, and must say why the report did not land.
 *
 * The hook is recognised by the lifecycle name the package manager exports, so these pin which names
 * count: the ones `setup` wires and their neighbours, and none of the names a person or an assistant
 * produces by running the command directly. The messages are pinned because the error's own remedy —
 * run `login` — is the wrong one in a build environment, and that text is what the build log shows.
 */
describe('isInstallOrBuildHook', () => {
  it('recognises the install and build lifecycle names', () => {
    for (const event of ['preinstall', 'install', 'postinstall', 'prepare', 'dependencies', 'prebuild', 'build', 'postbuild']) {
      expect(isInstallOrBuildHook({ npm_lifecycle_event: event })).toBe(true);
    }
  });

  it('does not recognise a direct invocation', () => {
    // `npx` names its event `npx`, `bun <bin>` names it after the bin, a project script after itself, and a
    // bare `node` sets nothing.
    for (const event of ['npx', 'patchstack-connect', 'scan', 'dev', 'start', 'test', '']) {
      expect(isInstallOrBuildHook({ npm_lifecycle_event: event })).toBe(false);
    }
    expect(isInstallOrBuildHook({})).toBe(false);
  });
});

describe('build-chain lifecycle metadata', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir,{recursive:true,force:true})));
  function manifest(contents: string) {
    const cwd = mkdtempSync(join(tmpdir(),'ps-hook-metadata-'));
    dirs.push(cwd);
    const file = join(cwd,'package.json');
    writeFileSync(file,contents);
    return file;
  }
  it.each([undefined, 'node unrelated-parent.cjs'])('reads the current manifest when script metadata is %s', script => {
    const file = manifest(JSON.stringify({scripts:{build:'patchstack-connect scan && patchstack-connect map --upload && vite build'}}));
    expect(isPreBundleBuildHook({npm_lifecycle_event:'build',npm_package_json:'unrelated-parent/package.json',npm_lifecycle_script:script},dirname(file))).toBe(true);
    for (const event of ['dev','postinstall','postbuild']) {
      expect(isPreBundleBuildHook({npm_lifecycle_event:event,npm_package_json:file},dirname(file))).toBe(false);
    }
  });
  it.each(['{','{}','{"scripts":{"build":true}}','{"scripts":{"build":"vite build && patchstack-connect scan"}}'])('refuses unproven build metadata: %s', contents => {
    expect(isPreBundleBuildHook({npm_lifecycle_event:'build',npm_lifecycle_script:'patchstack-connect scan && vite build'},dirname(manifest(contents)))).toBe(false);
  });
});

describe('undeliveredReportLines', () => {
  const config = (over: Partial<Config> = {}): Config => ({
    siteUuid: '11111111-1111-4111-8111-111111111111',
    apiKey: null,
    pulseAuth: null,
    endpoint: 'https://api.test/monitor/pulse/manifest',
    timeoutMs: 5_000,
    environment: 'production',
    widget: true,
    ...over,
  });

  it('points a build environment with no credential at the env var, not at login', () => {
    const said = undeliveredReportLines(new PatchstackError('none configured', 'UNAUTHORIZED'), config(), '/srv/app').join('\n');

    expect(said).toContain('none configured');
    expect(said).toContain('PATCHSTACK_API_KEY');
    expect(said).toContain('continuing the build');
  });

  it('names every source it checked, and where, when no credential was found', () => {
    // The question a build log has to settle is whether the file was read at all. Naming both files and
    // the directory is what turns "none is configured" into an answer.
    const said = undeliveredReportLines(new PatchstackError('none configured', 'UNAUTHORIZED'), config(), '/srv/app').join('\n');

    expect(said).toContain('.patchstackrc.local.json');
    expect(said).toContain('.patchstackrc.json');
    expect(said).toContain('/srv/app');
    expect(said).toContain('git-ignored');
  });

  it('says a held credential was rejected rather than missing', () => {
    const held = config({ apiKey: 'a-secret', pulseAuth: 'a-secret' });
    const said = undeliveredReportLines(new PatchstackError('rejected', 'UNAUTHORIZED'), held, '/srv/app').join('\n');

    expect(said).toContain('rejected');
    expect(said).toContain('PATCHSTACK_API_KEY');
    expect(said).not.toContain('never has');
    expect(said).not.toContain('/srv/app');
  });

  it("points a hosted builder's copy at login, not at a secret", () => {
    // The direct `scan` an agent runs in a builder's workspace prints these lines too, so "set
    // PATCHSTACK_API_KEY in the platform's environment" there sends it to the builder's secrets form.
    const lovable = config({ hostedBuilder: 'lovable', environmentSource: 'builder' });
    const missing = undeliveredReportLines(new PatchstackError('none configured', 'UNAUTHORIZED'), lovable, '/srv/app').join('\n');
    const refused = undeliveredReportLines(
      new PatchstackError('rejected', 'UNAUTHORIZED'),
      { ...lovable, apiKey: 'a-secret', pulseAuth: 'a-secret' },
      '/srv/app',
    ).join('\n');

    for (const said of [missing, refused]) {
      expect(said).toContain('npx @patchstack/connect login');
      expect(said).toContain('not');
      expect(said).not.toContain("Set PATCHSTACK_API_KEY in the platform's environment");
      expect(said).not.toContain('set the new value as PATCHSTACK_API_KEY');
      expect(said).toContain('continuing the build');
    }
    // Still names where it looked, so a missing file can be told from an unread one.
    expect(missing).toContain('/srv/app');
  });

  describe('in a Replit or Bolt publish with no key', () => {
    const dirs: string[] = [];
    afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
    const project = (marker: string): string => {
      const dir = mkdtempSync(join(tmpdir(), 'ps-publish-'));
      dirs.push(dir);
      writeFileSync(join(dir, 'package.json'), '{"name":"app"}');
      if (marker === '.bolt') mkdirSync(join(dir, '.bolt'));
      else writeFileSync(join(dir, marker), '');
      return dir;
    };
    const refusal = new PatchstackError("Patchstack needs this project's API key, and none is set here.", 'UNAUTHORIZED');

    it('says in one line that nothing is needed, and names no key to set or command to run', () => {
      // A builder's assistant reads the deploy log and acts on any remedy in it, so the publish, which
      // holds no key by design, must not print one.
      for (const [marker, env, name] of [
        ['.bolt', {}, 'Bolt'],
        ['.replit', { REPL_ID: 'r', REPLIT_DEPLOYMENT: '1' }, 'Replit'],
        ['.replit', {}, 'Replit'],
      ] as const) {
        const lines = undeliveredReportLines(refusal, config(), project(marker), env);

        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(`expected on ${name}`);
        expect(lines[0]).not.toContain('PATCHSTACK_API_KEY');
        expect(lines[0]).not.toContain('login');
        expect(lines[0]).not.toContain('Secrets');
      }
    });

    it("keeps the full lines in Replit's workspace, where a missing key was lost", () => {
      const lines = undeliveredReportLines(refusal, config(), project('.replit'), { REPL_ID: 'r' });

      expect(lines.length).toBeGreaterThan(1);
      expect(lines.join('\n')).toContain('.patchstackrc.local.json');
    });

    it("points Replit's workspace and Bolt at login, never at a secret", async () => {
      // Through the resolved config, because Replit and Bolt can leave no dependency that names them.
      // A CI runner names itself as a platform outside the builder, so its variables are cleared.
      const clean = () => { for (const name of ['PATCHSTACK_API_KEY', 'GITHUB_ACTIONS', 'GITLAB_CI']) vi.stubEnv(name, undefined); };
      clean();
      for (const [marker, env] of [['.replit', { REPL_ID: 'r' }], ['.bolt', {}]] as const) {
        for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
        const dir = project(marker);
        const resolved = await resolveConfig({ cwd: dir });
        const said = [
          authFailureMessage(401, resolved),
          ...(marker === '.replit' ? undeliveredReportLines(refusal, resolved, dir, env) : []),
        ].join('\n');

        expect(said, marker).toContain('npx @patchstack/connect login');
        expect(said, marker).not.toMatch(/[Ss]et PATCHSTACK_API_KEY/);
        vi.unstubAllEnvs();
        clean();
      }
      vi.unstubAllEnvs();
    });

    it('keeps the full lines when a key is held and refused, or the failure is not about the key', () => {
      const dir = project('.bolt');
      const held = config({ apiKey: 'a-secret', pulseAuth: 'a-secret' });

      expect(undeliveredReportLines(new PatchstackError('rejected', 'UNAUTHORIZED'), held, dir, {}).join('\n')).toContain('rejected');
      expect(undeliveredReportLines(new PatchstackError('offline', 'NETWORK_ERROR'), config(), dir, {})[0]).toContain('offline');
    });

    it('leaves other hosts as they were', () => {
      const dir = project('.bolt');
      writeFileSync(join(dir, 'netlify.toml'), '');

      expect(keylessBuilderPublish(config(), dir, {})).toBeNull();
      expect(undeliveredReportLines(refusal, config(), dir, {}).join('\n')).toContain('PATCHSTACK_API_KEY');
    });
  });

  it('adds no credential advice to a failure that is not about credentials', () => {
    // The control: a network failure with credential advice attached would send someone to set a variable
    // that changes nothing.
    for (const code of ['NETWORK_ERROR', 'NETWORK_TIMEOUT', 'SERVER_ERROR', 'SITE_NOT_FOUND', 'VALIDATION_ERROR'] as const) {
      const lines = undeliveredReportLines(new PatchstackError(`failed: ${code}`, code), config(), '/srv/app');

      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain(`failed: ${code}`);
      expect(lines.join('\n')).not.toContain('PATCHSTACK_API_KEY');
      expect(lines[1]).toContain('continuing the build');
    }
  });

  it('never prints the credential itself', () => {
    const held = config({ apiKey: 'the-secret-value-0001', pulseAuth: 'the-secret-value-0001' });
    const said = undeliveredReportLines(new PatchstackError('rejected', 'UNAUTHORIZED'), held, '/srv/app').join('\n');

    expect(said).not.toContain('the-secret-value-0001');
  });
});
