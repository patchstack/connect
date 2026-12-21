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

/** The environment variable `name`, where the runtime has one. */
export function environmentValue(name) {
  try {
    return typeof process !== 'undefined' ? process.env?.[name] : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `PATCHSTACK_PROBES` switches probes off. */
export function probesSwitchedOffByEnvironment() {
  return switchSetting('PATCHSTACK_PROBES', environmentValue('PATCHSTACK_PROBES'), true) === false;
}
