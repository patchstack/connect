// Preload for the Next.js integration test: the Next.js preload from source, then the test's rules, and
// the probe status written to a file as the server runs.
import { writeFileSync } from 'node:fs';
import '../../src/probes/next.js';
import { activateProbeRules, configureProbes, probeStatus } from '../../src/protect/probes/runtime.js';

const events: unknown[] = [];
configureProbes({ report: (event) => events.push(event) });
if (process.env.PS_TEST_RULES) activateProbeRules(JSON.parse(process.env.PS_TEST_RULES));
const out = process.env.PS_TEST_STATUS;
if (out) {
  setInterval(() => {
    try {
      writeFileSync(out, JSON.stringify({ status: probeStatus(), events: events.slice(-20) }));
    } catch {
      // The next tick writes it.
    }
  }, 100).unref();
}
