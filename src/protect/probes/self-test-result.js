// The probe self-test's result, kept for the process: apart from the test itself (`self-test.js`), as the
// probe runtime corrects it too.
const RESULT = Symbol.for('@patchstack/connect.probeSelfTest');

/** The self-test result this process recorded, or null before one ran. */
export function recordedSelfTest() {
  const found = globalThis[RESULT];
  return typeof found === 'string' ? found : null;
}

/** Record the result once for the process; true when this call recorded it. */
export function recordSelfTest(result) {
  if (result === null || recordedSelfTest() !== null) return false;
  try {
    Object.defineProperty(globalThis, RESULT, { value: result, configurable: true });
  } catch {
    return false;
  }
  return true;
}

/**
 * Where the self-test said `working` and the guard finds packages without probes afterwards (a probe rule
 * that arrived for a package already loaded): `partial` from now on, said once in the log.
 */
export function partialSelfTest(note) {
  if (recordedSelfTest() !== 'working') return false;
  try {
    Object.defineProperty(globalThis, RESULT, { value: 'partial', configurable: true });
  } catch {
    return false;
  }
  console.info(`[patchstack] probe self-test: partial (${note})`);
  return true;
}
