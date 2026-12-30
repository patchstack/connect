'use strict';

// The probe self-test's canary. Connect's own files are never instrumented, except this one: every path
// that adds probes to dependencies (`probes instrument`, the build plugins and the load-time hooks) adds
// them here as well, so the guard can call it once at startup and see whether a probe in it reaches the
// probe runtime (`probes/self-test.js`). It reads nothing and changes nothing.
function patchstackProbeCanary(value) {
  const text = String(value);
  return text.length > 0 ? text.split('').reverse().join('') : '';
}

exports.patchstackProbeCanary = patchstackProbeCanary;
