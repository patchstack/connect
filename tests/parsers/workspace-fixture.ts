/**
 * One workspace, as each package manager's lockfile records it:
 *
 *   root             dev: prettier
 *   apps/web         prod: react (→ loose-envify), @qa/shared      dev: vite (→ esbuild)
 *   apps/api         prod: esbuild, ms                             dev: semver
 *   packages/shared  prod: lodash                                  dev: picomatch
 *
 * esbuild is the package a workspace-wide scope gets wrong for apps/web: the API ships it, so the root
 * calls it production, while the web app only builds with it.
 */

export const json = (value: object) => JSON.stringify(value);

export const WEB = { name: '@qa/web', version: '1.0.0', dependencies: { react: '18.3.1', '@qa/shared': 'workspace:*' }, devDependencies: { vite: '5.4.11' } };
export const API = { name: '@qa/api', version: '1.0.0', dependencies: { esbuild: '0.21.5', ms: '2.1.3' }, devDependencies: { semver: '7.6.3' } };
export const SHARED = { name: '@qa/shared', version: '1.0.0', dependencies: { lodash: '4.17.21' }, devDependencies: { picomatch: '4.0.2' } };
export const ROOT = { name: 'qa-root', private: true, workspaces: ['apps/*', 'packages/*'], devDependencies: { prettier: '3.3.3' } };

export const MANIFESTS = {
  'package.json': json(ROOT),
  'apps/web/package.json': json(WEB),
  'apps/api/package.json': json(API),
  'packages/shared/package.json': json(SHARED),
};

export const VERSIONS: Record<string, string> = {
  esbuild: '0.21.5', 'loose-envify': '1.4.0', lodash: '4.17.21', ms: '2.1.3', picomatch: '4.0.2',
  prettier: '3.3.3', react: '18.3.1', semver: '7.6.3', vite: '5.4.11',
};
const EDGES: Record<string, string[]> = { react: ['loose-envify'], vite: ['esbuild'] };

export function pnpmLock({ web = "version: link:../../packages/shared", snapshots = {} as Record<string, string> } = {}): string {
  const dep = (name: string) => `      ${name}:\n        specifier: ${VERSIONS[name]}\n        version: ${VERSIONS[name]}`;
  const names = Object.keys(VERSIONS);
  return [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    devDependencies:',
    dep('prettier'),
    '',
    '  apps/api:',
    '    dependencies:',
    dep('esbuild'),
    dep('ms'),
    '    devDependencies:',
    dep('semver'),
    '',
    '  apps/web:',
    '    dependencies:',
    "      '@qa/shared':",
    '        specifier: workspace:*',
    `        ${web}`,
    dep('react'),
    '    devDependencies:',
    dep('vite'),
    '',
    '  packages/shared:',
    '    dependencies:',
    dep('lodash'),
    '    devDependencies:',
    dep('picomatch'),
    '',
    'packages:',
    '',
    ...names.map((name) => `  ${name}@${VERSIONS[name]}:\n    resolution: {integrity: sha512-synthetic}\n`),
    'snapshots:',
    '',
    ...names.map((name) => snapshots[name] ?? (EDGES[name]
      ? `  ${name}@${VERSIONS[name]}:\n    dependencies:\n${EDGES[name]!.map((to) => `      ${to}: ${VERSIONS[to]}`).join('\n')}\n`
      : `  ${name}@${VERSIONS[name]}: {}\n`)),
  ].join('\n');
}
export const PNPM = { ...MANIFESTS, 'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - 'packages/*'\n" };

export function npmLock(shared: object = { resolved: 'packages/shared', link: true }): string {
  // The flags npm writes: development-only for the workspace as a whole.
  const dev = new Set(['picomatch', 'prettier', 'semver', 'vite']);
  const groups = ({ dependencies, devDependencies }: { dependencies: object; devDependencies: object }) => ({ dependencies, devDependencies });
  return json({
    name: 'qa-root', lockfileVersion: 3, requires: true,
    packages: {
      '': { name: 'qa-root', workspaces: ROOT.workspaces, devDependencies: ROOT.devDependencies },
      'apps/api': { name: '@qa/api', version: '1.0.0', ...groups(API) },
      'apps/web': { name: '@qa/web', version: '1.0.0', ...groups({ ...WEB, dependencies: { ...WEB.dependencies, '@qa/shared': '*' } }) },
      'packages/shared': { name: '@qa/shared', version: '1.0.0', ...groups(SHARED) },
      'node_modules/@qa/api': { resolved: 'apps/api', link: true },
      'node_modules/@qa/shared': shared,
      'node_modules/@qa/web': { resolved: 'apps/web', link: true },
      ...Object.fromEntries(Object.entries(VERSIONS).map(([name, version]) => [`node_modules/${name}`, {
        version,
        ...(dev.has(name) ? { dev: true } : {}),
        ...(EDGES[name] ? { dependencies: Object.fromEntries(EDGES[name]!.map((to) => [to, VERSIONS[to]])) } : {}),
      }])),
    },
  });
}

export function bunLock(shared: string[] = ['@qa/shared@workspace:packages/shared']): string {
  const groups = ({ name, dependencies, devDependencies }: { name: string; dependencies?: object; devDependencies: object }) =>
    ({ name, ...(dependencies ? { dependencies } : {}), devDependencies });
  return json({
    lockfileVersion: 1,
    workspaces: { '': groups(ROOT), 'apps/api': groups(API), 'apps/web': groups(WEB), 'packages/shared': groups(SHARED) },
    packages: {
      '@qa/api': ['@qa/api@workspace:apps/api'],
      '@qa/shared': shared,
      '@qa/web': ['@qa/web@workspace:apps/web'],
      ...Object.fromEntries(Object.entries(VERSIONS).map(([name, version]) => [name, [
        `${name}@${version}`, '',
        EDGES[name] ? { dependencies: Object.fromEntries(EDGES[name]!.map((to) => [to, VERSIONS[to]])) } : {},
        'sha512-synthetic',
      ]])),
    },
  });
}
