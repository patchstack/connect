import { monotonicNow } from './rule-request.js';

// How late a tick is before the process is taken to have stood still, not merely been busy.
const STOOD_STILL_MS = 1_000;

/**
 * A timeout that knows when the process stood still.
 *
 * A hosted function is frozen between requests. A fetch under way then "times out" the moment the process
 * thaws, on a connection that is likely gone, though the service did nothing wrong. This clock ticks while
 * the fetch runs: a tick that comes far too late sets `interrupted` and counts only as the tick it was.
 * After more than `tolerated` of them the fetch is given up at once. `signal` aborts then, and once the time
 * is used up; `stop()` ends the clock.
 */
export function activeClock(ms, tolerated = 0) {
  const controller = new AbortController();
  const step = Math.min(250, ms);
  let left = ms;
  let standstills = 0;
  let timer;
  const now = () => [monotonicNow(), Date.now()];
  const tick = () => {
    const due = Math.min(step, left);
    const [mono, wall] = now();
    timer = setTimeout(() => {
      // Some hosts stop the monotonic clock with the process: the wall clock shows the gap there.
      const [monoNow, wallNow] = now();
      const late = Math.max(monoNow - mono, wallNow - wall) - due;
      if (late > STOOD_STILL_MS) standstills++;
      left -= late > STOOD_STILL_MS ? due : Math.max(due, monoNow - mono);
      if (left > 0 && standstills <= tolerated) tick();
      else controller.abort(Object.assign(new Error('Request timed out'), { name: 'TimeoutError' }));
    }, due);
    timer?.unref?.();
  };
  tick();

  return {
    signal: controller.signal,
    remaining: () => Math.max(0, Math.ceil(left)),
    interrupted: () => standstills > 0,
    stop: () => clearTimeout(timer),
  };
}
