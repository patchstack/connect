// Run by server-seam.test.ts in a child process of its own. A `scope: "caller"` rule blocks calls whose
// callers do not catch: in a timer and in an event listener, outside any request. The process must keep
// running, report what it contained, and still end as Node would on any other uncaught error.
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { runInThisContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { transformProbes } from '../../dist/probes.js';
import { activateProbeRules, configureProbes, probeStatus } from '../../dist/protect.js';

const dir = '/app/node_modules/lib';
const out = transformProbes('exports.parse = function parse(s) { return String(s); };', {
  file: `${dir}/index.js`, package: { name: 'lib', version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true,
});
const module = { exports: {} };
runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
const lib = module.exports;

const errors = [];
configureProbes({ report: () => {}, onError: (error) => errors.push(error.message) });
activateProbeRules([{
  id: 'R1', kind: 'probe', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 },
  action: 'block', mode: 'block', scope: 'caller', outsideRequest: 'block',
}]);

if (process.argv[2] === 'other') {
  // A block arms the guard; an unrelated error in the same turn must still end the process.
  setTimeout(() => {
    try {
      lib.parse('too-long');
    } catch {
      // Caught by its caller.
    }
    throw new Error('plain failure');
  }, 1);
} else {
  let timerBlocked = false;
  setTimeout(() => {
    timerBlocked = true;
    lib.parse('too-long');
  }, 1);
  const emitter = new EventEmitter();
  emitter.on('packet', (packet) => lib.parse(packet));
  setTimeout(() => emitter.emit('packet', 'too-long as well'), 5);
  setTimeout(() => {
    const other = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'other'], { encoding: 'utf8', timeout: 15_000 });
    const otherErrorEndsProcess = other.status !== 0 && other.stderr.includes('plain failure');
    console.log(JSON.stringify({ alive: true, contained: probeStatus().stats.contained, timerBlocked, otherErrorEndsProcess, errors }));
  }, 100);
}
