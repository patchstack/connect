import { describe, expect, it, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProtect, runVerify } from '../../src/protect/install/index.js';
import { isPnpmWorkspaceRoot, workspacePackageDirs, workspaceRootWithSite } from '../../src/protect/install/workspaces.js';
import { isWorkspaceMember } from '../../src/workspace-patterns.js';
import { resolveWidgetShellDir } from '../../src/guide.js';
import { ensureSourceWidget, WIDGET_MARKER_ATTR } from '../../src/widget.js';

// `protect` run at a monorepo root must wire the guard into the workspace package that holds the app — the
// shape Hostinger Horizons generates (an `apps/web` React Router app under a bare workspace root). The
// prompt, and so setup, run at the root; the root is not the app, so the guard has to be placed where the
// app is, carrying the site UUID the root's `.patchstackrc.json` recorded.

const UUID = '556d8930-ae4d-4bf2-bee8-3bc53c096876';
const dirs: string[] = [];

afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A workspace repo with a React Router app in `apps/web` and a site UUID provisioned at the root. */
function makeMonorepo(opts: { rc?: boolean; pnpm?: boolean } = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), 'ps-mono-'));
  dirs.push(root);
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'monorepo-ssr', private: true, type: 'module', ...(opts.pnpm ? {} : { workspaces: ['apps/*'] }),
    devDependencies: { '@patchstack/connect': '^0.5.57' },
  }));
  // pnpm declares its workspace in pnpm-workspace.yaml alone.
  if (opts.pnpm) writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
  if (opts.rc !== false) writeFileSync(path.join(root, '.patchstackrc.json'), JSON.stringify({ siteUuid: UUID }));
  mkdirSync(path.join(root, 'apps/web/app'), { recursive: true });
  writeFileSync(path.join(root, 'apps/web/package.json'), JSON.stringify({
    name: 'web', type: 'module',
    dependencies: { 'react-router': '^7.6.0' },
    devDependencies: { '@react-router/dev': '^7.6.0', '@react-router/serve': '^7.6.0' },
  }));
  writeFileSync(path.join(root, 'apps/web/react-router.config.ts'),
    'import type { Config } from "@react-router/dev/config";\nexport default { ssr: true } satisfies Config;\n');
  writeFileSync(path.join(root, 'apps/web/app/root.tsx'),
    'import { Outlet } from "react-router";\nexport default function Root() { return <Outlet />; }\n');
  return root;
}

const read = (root: string, rel: string) => readFileSync(path.join(root, rel), 'utf8');

describe('protect in a workspace monorepo', () => {
  it('wires the guard into the workspace app, not a generic scaffold at the root', () => {
    const root = makeMonorepo();

    const result = runProtect(root);

    expect(result.status).toBe('wired');
    // No generic guard left at the root, where the app would never load it.
    expect(existsSync(path.join(root, 'patchstack/guard.js'))).toBe(false);
    // The React Router seam is wired inside the workspace package.
    expect(existsSync(path.join(root, 'apps/web/app/patchstack/guard.server.ts'))).toBe(true);
    expect(read(root, 'apps/web/app/root.tsx')).toContain('patchstackRootMiddleware');
    // Changed files are reported relative to the root the command ran in.
    if (result.status === 'wired') {
      expect(result.changed).toContain('apps/web/app/root.tsx');
      expect(result.adapter).toContain('apps/web');
    }
  });

  it('bakes the site UUID the root provisioned into the workspace guard', () => {
    const root = makeMonorepo();
    runProtect(root);
    expect(read(root, 'apps/web/app/patchstack/guard.server.ts')).toContain(`"${UUID}"`);
  });

  it('bakes the root UUID even when the workspace app has a config of its own that names no site', () => {
    const root = makeMonorepo();
    // Widget setup in the app leaves this beside the guard; it must not hide the root's site.
    writeFileSync(path.join(root, 'apps/web/.patchstackrc.json'), JSON.stringify({ widget: true }));
    runProtect(root);
    expect(read(root, 'apps/web/app/patchstack/guard.server.ts')).toContain(`"${UUID}"`);
  });

  it('prefers a site the workspace app names itself over the root one', () => {
    const own = '0b7a2f4e-3c1d-4e5f-8a9b-1c2d3e4f5a6b';
    const root = makeMonorepo();
    writeFileSync(path.join(root, 'apps/web/.patchstackrc.json'), JSON.stringify({ siteUuid: own }));
    runProtect(root);
    expect(read(root, 'apps/web/app/patchstack/guard.server.ts')).toContain(`"${own}"`);
  });

  it('wires the app of a workspace that only pnpm-workspace.yaml declares', () => {
    const root = makeMonorepo({ pnpm: true });
    expect(runProtect(root).status).toBe('wired');
    expect(existsSync(path.join(root, 'apps/web/app/patchstack/guard.server.ts'))).toBe(true);
    expect(read(root, 'apps/web/app/root.tsx')).toContain('patchstackRootMiddleware');
  });

  it('reports the workspace app as wired from the root (protect --check)', () => {
    const root = makeMonorepo();
    runProtect(root);

    const report = runVerify(root);
    expect(report.wired).toBe(true);
    expect(report.stack).toBe('React Router');
  });

  it('leaves the guard uninstalled (and no UUID baked) when nothing provisioned a site', () => {
    const root = makeMonorepo({ rc: false });
    runProtect(root);
    // Still wired — protection does not depend on the credential — but the UUID falls back to the env var.
    expect(read(root, 'apps/web/app/root.tsx')).toContain('patchstackRootMiddleware');
    expect(read(root, 'apps/web/app/patchstack/guard.server.ts')).toContain('__PATCHSTACK_SITE_UUID__');
  });
});

describe('a guard left without its site', () => {
  it('fails protect --check when the project records a site the guard does not carry', () => {
    const root = makeMonorepo();
    runProtect(root);
    const guard = path.join(root, 'apps/web/app/patchstack/guard.server.ts');
    writeFileSync(guard, read(root, 'apps/web/app/patchstack/guard.server.ts').replace(`"${UUID}"`, '"__PATCHSTACK_SITE_UUID__"'));

    const report = runVerify(root);
    expect(report.wired).toBe(false);
    const check = report.checks.find((c) => c.label.includes("carries this project's Patchstack site"));
    expect(check?.ok).toBe(false);
    expect(check?.hint).toContain('app/patchstack/guard.server.ts');
  });

  it('passes once protect fills the site in again', () => {
    const root = makeMonorepo();
    runProtect(root);
    const guard = path.join(root, 'apps/web/app/patchstack/guard.server.ts');
    writeFileSync(guard, read(root, 'apps/web/app/patchstack/guard.server.ts').replace(`"${UUID}"`, '"__PATCHSTACK_SITE_UUID__"'));

    runProtect(root);
    expect(read(root, 'apps/web/app/patchstack/guard.server.ts')).toContain(`"${UUID}"`);
    expect(runVerify(root).wired).toBe(true);
  });

  it('does not ask for a site when the project records none', () => {
    const root = makeMonorepo({ rc: false });
    runProtect(root);
    expect(runVerify(root).checks.some((c) => c.label.includes("carries this project's Patchstack site"))).toBe(false);
  });
});

describe('workspaceRootWithSite', () => {
  it('points a workspace package at the root that records the site', () => {
    const root = makeMonorepo();
    expect(workspaceRootWithSite(path.join(root, 'apps/web'))).toBe(root);
  });

  it('ignores a package config that names no site', () => {
    const root = makeMonorepo();
    writeFileSync(path.join(root, 'apps/web/.patchstackrc.json'), JSON.stringify({ widget: true }));
    expect(workspaceRootWithSite(path.join(root, 'apps/web'))).toBe(root);
  });

  it('leaves a package that names its own site where it is', () => {
    const root = makeMonorepo();
    writeFileSync(path.join(root, 'apps/web/.patchstackrc.json'), JSON.stringify({ siteUuid: '0b7a2f4e-3c1d-4e5f-8a9b-1c2d3e4f5a6b' }));
    expect(workspaceRootWithSite(path.join(root, 'apps/web'))).toBeNull();
  });

  it('does nothing when the root records no site, or for the root itself', () => {
    const bare = makeMonorepo({ rc: false });
    expect(workspaceRootWithSite(path.join(bare, 'apps/web'))).toBeNull();
    const root = makeMonorepo();
    expect(workspaceRootWithSite(root)).toBeNull();
  });

  it('does nothing for a folder that is not a declared package', () => {
    const root = makeMonorepo();
    mkdirSync(path.join(root, 'tools/script'), { recursive: true });
    expect(workspaceRootWithSite(path.join(root, 'tools/script'))).toBeNull();
  });

  describe('a root it would run in, that is not plainly this user’s own repository', () => {
    const unix = typeof process.getuid === 'function';

    it('adopts a root that is itself the repository, but never one above a repository', () => {
      const root = makeMonorepo();
      mkdirSync(path.join(root, '.git'));
      expect(workspaceRootWithSite(path.join(root, 'apps/web'))).toBe(root);
      mkdirSync(path.join(root, 'apps/web/.git'));
      expect(workspaceRootWithSite(path.join(root, 'apps/web'))).toBeNull();
    });

    it.skipIf(!unix)('refuses a root that others can write to', () => {
      const root = makeMonorepo();
      chmodSync(root, 0o777);
      expect(workspaceRootWithSite(path.join(root, 'apps/web'))).toBeNull();
    });

    it.skipIf(!unix)('refuses a root whose site config others can write to', () => {
      const root = makeMonorepo();
      chmodSync(path.join(root, '.patchstackrc.json'), 0o666);
      expect(workspaceRootWithSite(path.join(root, 'apps/web'))).toBeNull();
    });

    it.skipIf(!unix)('refuses a root owned by another user', () => {
      const root = makeMonorepo();
      const uid = statSync(root).uid;
      vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
      try {
        expect(workspaceRootWithSite(path.join(root, 'apps/web'))).toBeNull();
      } finally {
        vi.restoreAllMocks();
      }
      expect(workspaceRootWithSite(path.join(root, 'apps/web'))).toBe(root);
    });

    it('keeps the repository boundary where the platform has no user ids', () => {
      const root = makeMonorepo();
      const getuid = Object.getOwnPropertyDescriptor(process, 'getuid');
      Object.defineProperty(process, 'getuid', { value: undefined, configurable: true });
      try {
        expect(workspaceRootWithSite(path.join(root, 'apps/web'))).toBe(root);
        mkdirSync(path.join(root, 'apps/web/.git'));
        expect(workspaceRootWithSite(path.join(root, 'apps/web'))).toBeNull();
      } finally {
        if (getuid) Object.defineProperty(process, 'getuid', getuid);
        else delete (process as { getuid?: unknown }).getuid;
      }
    });
  });
});

describe('widget injection in a workspace monorepo', () => {
  // A React Router root with a document shell (a <body> to inject before), as a real app has.
  const SHELL = `import { Outlet, Scripts } from "react-router";
export function Layout({ children }: { children: React.ReactNode }) {
  return (<html><head></head><body>{children}<Scripts /></body></html>);
}
export default function Root() { return <Outlet />; }
`;

  function makeMonorepoWithShell(): string {
    const root = mkdtempSync(path.join(tmpdir(), 'ps-mono-w-'));
    dirs.push(root);
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'mono', private: true, workspaces: ['apps/*'] }));
    mkdirSync(path.join(root, 'apps/web/app'), { recursive: true });
    writeFileSync(path.join(root, 'apps/web/package.json'), JSON.stringify({ name: 'web', devDependencies: { '@react-router/dev': '^7.6.0' } }));
    writeFileSync(path.join(root, 'apps/web/app/root.tsx'), SHELL);
    return root;
  }

  it('resolves the workspace app as the widget shell directory', () => {
    const root = makeMonorepoWithShell();
    expect(path.relative(root, resolveWidgetShellDir(root, 'react-router'))).toBe('apps/web');
  });

  it('finds the workspace app shell when the root declares no framework, as a real workspace root does', () => {
    const root = makeMonorepoWithShell();
    writeFileSync(path.join(root, 'apps/web/package.json'), JSON.stringify({
      name: 'web', dependencies: { 'react-router': '^8.3.0' }, devDependencies: { '@react-router/dev': '^8.3.0' },
    }));
    expect(path.relative(root, resolveWidgetShellDir(root, null))).toBe('apps/web');
  });

  it('injects the widget into the workspace app shell, not the root', () => {
    const root = makeMonorepoWithShell();
    const appDir = resolveWidgetShellDir(root, 'react-router');

    const result = ensureSourceWidget(appDir, UUID, 'app/root.tsx');

    expect(result.action).toBe('added');
    const shell = read(root, 'apps/web/app/root.tsx');
    expect(shell).toContain('cdn.patchstack.com/patchstack-widget.js');
    expect(shell).toContain(`data-site-uuid="${UUID}"`);
    expect(shell).toContain(WIDGET_MARKER_ATTR);
    // Nothing is written at the root.
    expect(existsSync(path.join(root, 'index.html'))).toBe(false);
  });

  it('falls back to the root when the shell is there (a single-package project)', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'ps-single-w-'));
    dirs.push(root);
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'single' }));
    writeFileSync(path.join(root, 'index.html'), '<html><body></body></html>');
    expect(resolveWidgetShellDir(root, null)).toBe(root);
  });
});

describe('workspacePackageDirs', () => {
  function makeRoot(workspaces: unknown, packages: string[]): string {
    const root = mkdtempSync(path.join(tmpdir(), 'ps-ws-'));
    dirs.push(root);
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', workspaces }));
    for (const pkg of packages) {
      mkdirSync(path.join(root, pkg), { recursive: true });
      writeFileSync(path.join(root, pkg, 'package.json'), JSON.stringify({ name: pkg }));
    }
    return root;
  }

  it('expands a single trailing wildcard (apps/*)', () => {
    const root = makeRoot(['apps/*'], ['apps/web', 'apps/admin']);
    expect(workspacePackageDirs(root).map((d) => path.relative(root, d)).sort()).toEqual(['apps/admin', 'apps/web']);
  });

  it('accepts the object form ({ packages: [...] }) and exact paths', () => {
    const root = makeRoot({ packages: ['packages/ui'] }, ['packages/ui']);
    expect(workspacePackageDirs(root).map((d) => path.relative(root, d))).toEqual(['packages/ui']);
  });

  it('skips folders that are not packages and deeper globs it cannot safely expand', () => {
    const root = makeRoot(['apps/*', 'libs/**'], ['apps/web']);
    mkdirSync(path.join(root, 'apps/empty'), { recursive: true }); // no package.json → not a package
    expect(workspacePackageDirs(root).map((d) => path.relative(root, d))).toEqual(['apps/web']);
  });

  it('reads pnpm-workspace.yaml alone, and together with package.json workspaces', () => {
    const root = makeRoot(undefined, ['apps/web', 'tools/cli', 'libs/a/b', 'libs/c', 'other']);
    writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n  - tools/cli\n  - 'libs/**'\n  - '!other'\n  - '../outside'\n");
    const rel = () => workspacePackageDirs(root).map((d) => path.relative(root, d)).sort();
    expect(rel()).toEqual(['apps/web', 'libs/a/b', 'libs/c', 'tools/cli']);
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', workspaces: ['other'] }));
    expect(rel()).toEqual(['apps/web', 'libs/a/b', 'libs/c', 'other', 'tools/cli']);
  });

  it('takes out what a negation matches, in the file that declares it', () => {
    const root = makeRoot(undefined, ['apps/web', 'apps/legacy', 'libs/a', 'libs/a/test/fixture', 'libs/b']);
    writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n  - 'libs/**'\n  - '!apps/legacy'\n  - '!**/test/**'\n");
    const rel = () => workspacePackageDirs(root).map((d) => path.relative(root, d).split(path.sep).join('/')).sort();
    expect(rel()).toEqual(['apps/web', 'libs/a', 'libs/b']);
    // package.json's own negations apply to its own patterns.
    writeFileSync(path.join(root, 'pnpm-workspace.yaml'), '');
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', workspaces: ['apps/*', '!apps/web'] }));
    expect(rel()).toEqual(['apps/legacy']);
  });

  it('returns nothing for a project with no workspaces', () => {
    const root = makeRoot(undefined, []);
    expect(workspacePackageDirs(root)).toEqual([]);
  });

  it('reads `@` in a directory name as itself, in a pattern and in an exclusion', () => {
    const root = makeRoot(['packages/@scope/*', '!packages/@scope/x', 'apps/@web'], ['packages/@scope/a', 'packages/@scope/x', 'packages/other', 'apps/@web']);
    const rel = () => workspacePackageDirs(root).map((d) => path.relative(root, d).split(path.sep).join('/')).sort();
    expect(rel()).toEqual(['apps/@web', 'packages/@scope/a']);
    // The same in pnpm-workspace.yaml.
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root' }));
    writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/@scope/*'\n  - '!packages/@scope/x'\n");
    expect(rel()).toEqual(['packages/@scope/a']);
  });
});

describe('isWorkspaceMember', () => {
  it('matches a scoped directory layout, and its exclusions', () => {
    const patterns = ['packages/@scope/*', '!packages/@scope/x'];
    expect(isWorkspaceMember(patterns, 'packages/@scope/a')).toBe(true);
    expect(isWorkspaceMember(patterns, 'packages/@scope/x')).toBe(false);
    expect(isWorkspaceMember(patterns, 'packages/other')).toBe(false);
    expect(isWorkspaceMember(['packages/a+b', 'tools/!x'], 'packages/a+b')).toBe(true);
    expect(isWorkspaceMember(['packages/a+b', 'tools/!x'], 'tools/!x')).toBe(true);
  });

  it('matches nothing for glob syntax it does not read', () => {
    for (const pattern of ['packages/@(a|b)', 'packages/+(a)', 'packages/!(b)', 'packages/{a,b}', 'packages/[ab]', 'packages/?'])
      expect(isWorkspaceMember([pattern], 'packages/a'), pattern).toBe(false);
    // An exclusion it cannot read takes nothing out.
    expect(isWorkspaceMember(['packages/*', '!packages/@(a|b)'], 'packages/a')).toBe(true);
  });
});

describe('a pnpm workspace', () => {
  /** A root with a pnpm-workspace.yaml and one package in each of `members`. */
  function makePnpmWorkspace(yaml: string, members: string[]): string {
    const root = mkdtempSync(path.join(tmpdir(), 'ps-pnpm-'));
    dirs.push(root);
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'mono', private: true }));
    writeFileSync(path.join(root, 'pnpm-workspace.yaml'), yaml);
    for (const member of members) {
      mkdirSync(path.join(root, member), { recursive: true });
      writeFileSync(path.join(root, member, 'package.json'), JSON.stringify({ name: path.basename(member) }));
    }
    return root;
  }
  const members = (root: string) =>
    workspacePackageDirs(root).map((dir) => path.relative(root, dir).split(path.sep).join('/')).sort();

  it('reads the packages from pnpm-workspace.yaml, leaving out `!` patterns', () => {
    const root = makePnpmWorkspace(
      'packages:\n  - "apps/*"\n  - \'libs/**\' # nested\n  - tools\n  - "!apps/legacy"\n  - "!**/test/**"\nallowBuilds:\n  esbuild: true\n',
      ['apps/web', 'apps/legacy', 'libs/a', 'libs/group/b', 'libs/a/test/fixture', 'libs/a/node_modules/dep', 'tools', 'other'],
    );

    expect(members(root)).toEqual(['apps/web', 'libs/a', 'libs/group/b', 'tools']);
  });

  it('has no packages when the file holds only settings', () => {
    const root = makePnpmWorkspace('onlyBuiltDependencies:\n  - esbuild\n', ['apps/web']);

    expect(members(root)).toEqual([]);
    expect(isPnpmWorkspaceRoot(root)).toBe(false);
  });

  it('puts the widget in the app package, as in an npm workspace', () => {
    const root = makePnpmWorkspace('packages: ["apps/*"]\n', ['apps/web']);
    writeFileSync(path.join(root, 'apps/web/index.html'), '<html><body></body></html>');

    expect(resolveWidgetShellDir(root, null)).toBe(path.join(root, 'apps/web'));
    expect(isPnpmWorkspaceRoot(root)).toBe(true);
  });

  it('adopts the root site from inside a package', () => {
    const root = makePnpmWorkspace('packages:\n- apps/*\n', ['apps/web']);
    writeFileSync(path.join(root, '.patchstackrc.json'), JSON.stringify({ siteUuid: UUID }));

    expect(workspaceRootWithSite(path.join(root, 'apps/web'))).toBe(root);
  });
});
