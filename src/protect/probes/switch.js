// One reading of the on/off settings (`PATCHSTACK_PROBES`, `PATCHSTACK_PROBES_LOG`, `PATCHSTACK_PROBES_RETURN`),
// wherever they are read: the build plugins, `probes instrument`, the load-time hooks and the runtime. No
// imports: it runs on edge runtimes too.

const ON = new Set(['1', 'on', 'true', 'yes']);
const OFF = new Set(['0', 'off', 'false', 'no']);
const warned = new Set();

/**
 * `true` for 1, on, true, yes; `false` for 0, off, false, no (any case, spaces around ignored); `fallback`
 * where the setting is absent or empty. Any other value is said once per setting and value, and taken as
 * `fallback`.
 */
export function switchSetting(name, value, fallback) {
  if (typeof value !== 'string' || value.trim() === '') return fallback;
  const word = value.trim().toLowerCase();
  if (ON.has(word)) return true;
  if (OFF.has(word)) return false;
  const key = `${name}=${word}`;
  if (!warned.has(key) && warned.size < 100) {
    warned.add(key);
    try {
      console.warn(`[patchstack] ${name}=${JSON.stringify(value.slice(0, 32))} is not one of 1, on, true, yes, 0, off, false, no; taken as ${fallback ? 'on' : 'off'}`);
    } catch {
      // Saying it is best effort.
    }
  }
  return fallback;
}

// A Worker's environment bindings, where its `process.env` does not hold them: shared by name, so every
// copy of this module (the guard's and the lazily loaded probe runtime's) reads the same.
const HOST_ENVIRONMENT = Symbol.for('patchstack.connect.host-environment');

/**
 * Note the environment a host hands each request (`fetch(request, env)` on Cloudflare Workers), read
 * after `process.env` for the settings here. True where this changes what `PATCHSTACK_PROBES` says.
 */
export function noteHostEnvironment(env) {
  try {
    if (env === null || typeof env !== 'object' || globalThis[HOST_ENVIRONMENT] === env) return false;
    const before = probesSwitchedOffByEnvironment();
    Object.defineProperty(globalThis, HOST_ENVIRONMENT, { value: env, writable: true, configurable: true, enumerable: false });
    return probesSwitchedOffByEnvironment() !== before;
  } catch {
    return false;
  }
}

/** The environment variable `name`, where the runtime has one, or the host's binding of that name. */
export function environmentValue(name) {
  try {
    const value = typeof process !== 'undefined' ? process.env?.[name] : undefined;
    if (typeof value === 'string') return value;
    const host = globalThis[HOST_ENVIRONMENT]?.[name];
    return typeof host === 'string' ? host : value;
  } catch {
    return undefined;
  }
}

/** Whether `PATCHSTACK_PROBES` switches probes off. */
export function probesSwitchedOffByEnvironment() {
  return switchSetting('PATCHSTACK_PROBES', environmentValue('PATCHSTACK_PROBES'), true) === false;
}
