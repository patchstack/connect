// Whether the dependency code on disk still carries the probes `probes instrument` gave it.
//
// `probes instrument` leaves an inventory beside its journal (`node_modules/.patchstack-probes/
// inventory.json`): each instrumented package's folder and version, and the application's direct
// dependencies at the time, with the application folders in a workspace. A package installed since at another version, or removed, is stale; a direct
// dependency added since, which that run's settings would have instrumented, is missing. Either means the
// install or build that should have instrumented it did not, and probe rules do not reach that code.
//
// Node only, read once per process in the background, at most MAX_PACKAGES package manifests. Null where
// there is no inventory: nothing was instrumented on disk (a build plugin or the load-time hooks add
// probes as the code loads, so there is nothing on disk to fall behind).
const INVENTORY = ['.patchstack-probes', 'inventory.json'];
const MAX_PACKAGES = 5000;
const UP = 6;
const RESULT = Symbol.for('@patchstack/connect.probeStaleness');

/** The staleness this process found, or null before it is known (or where there is nothing to compare). */
export function recordedStaleness() {
  const found = globalThis[RESULT];
  return found && typeof found === 'object' ? found : null;
}

async function nodeModules() {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  return { fs, path };
}

/**
 * Compare the inventory nearest `cwd` with what is installed: `{ stale, missing, names, connect }`, where
 * `names` lists up to ten of them and `connect` the Connect version that instrumented. Null where there is
 * no inventory or no file system.
 */
export async function checkStaleness(cwd) {
  if (typeof cwd !== 'string') return null;
  let fs;
  let path;
  try {
    ({ fs, path } = await nodeModules());
  } catch {
    return null;
  }
  let root = null;
  let inventory = null;
  for (let dir = path.resolve(cwd), i = 0; i < UP; i++, dir = path.dirname(dir)) {
    try {
      const found = JSON.parse(await fs.readFile(path.join(dir, 'node_modules', ...INVENTORY), 'utf8'));
      if (found && typeof found === 'object' && found.packages && typeof found.packages === 'object') {
        root = path.join(dir, 'node_modules');
        inventory = found;
        break;
      }
    } catch {
      // None here: one folder up.
    }
    if (path.dirname(dir) === dir) break;
  }
  if (root === null) return null;
  const version = async (folder) => {
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(root, ...folder.split('/'), 'package.json'), 'utf8'));
      return typeof manifest.name === 'string' && typeof manifest.version === 'string' ? `${manifest.name}@${manifest.version}` : null;
    } catch {
      return null;
    }
  };
  const names = [];
  let stale = 0;
  let checked = 0;
  for (const [folder, recorded] of Object.entries(inventory.packages)) {
    if (++checked > MAX_PACKAGES) break;
    if (typeof folder !== 'string' || folder.includes('..')) continue;
    const now = await version(folder);
    if (now === recorded) continue;
    stale++;
    if (names.length < 10) names.push(now ?? `${recorded} (removed)`);
  }
  let missing = 0;
  if (inventory.everyDependency === true && Array.isArray(inventory.dependencies)) {
    const known = new Set(inventory.dependencies);
    // The applications the run instrumented for (in a workspace, not the root), else the folder holding
    // node_modules.
    const apps = Array.isArray(inventory.apps)
      ? inventory.apps.filter((app) => typeof app === 'string' && !app.split('/').includes('..') && !path.isAbsolute(app)).slice(0, 100)
      : ['.'];
    const current = new Set();
    for (const app of apps) {
      try {
        const manifest = JSON.parse(await fs.readFile(path.join(path.dirname(root), ...app.split('/'), 'package.json'), 'utf8'));
        for (const name of [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.optionalDependencies ?? {})]) current.add(name);
      } catch {
        // No manifest there: nothing to compare.
      }
    }
    for (const name of [...current].slice(0, MAX_PACKAGES)) {
      if (known.has(name) || name === '@patchstack/connect' || name === 'typescript') continue;
      const now = await version(name);
      if (now === null) continue;
      missing++;
      if (names.length < 10) names.push(now);
    }
  }
  return { stale, missing, names, connect: typeof inventory.connect === 'string' ? inventory.connect : null };
}

/** Run `checkStaleness` once for the process and keep its result; resolves to it. */
export async function startStalenessCheck(cwd) {
  const known = recordedStaleness();
  if (known !== null) return known;
  let found = null;
  try {
    found = await checkStaleness(cwd);
  } catch {
    found = null;
  }
  if (found !== null && recordedStaleness() === null) {
    try {
      Object.defineProperty(globalThis, RESULT, { value: found, configurable: true });
    } catch {
      // Reported by the next guard instead.
    }
  }
  return found;
}
