import { monotonicNow } from '../engine/rule-request.js';

/**
 * The request header that asks the guard to fetch its rules now, during that request. Patchstack sends it
 * to the live app after the site's rules change, so the change applies without waiting for the interval.
 * It only moves the time of the guard's ordinary authenticated fetch, at most once per `forceGapMs`.
 */
export const SYNC_HEADER = 'x-patchstack-sync';

/**
 * Request-triggered refresh complements timers on hosts which freeze between requests.
 *
 * Two deadlines. Past `intervalMs` the rules are stale: the request waits for the fetch, because on a host
 * that freezes between requests nothing else will run it. Past `backgroundMs` (shorter) the rules are only
 * worth re-checking: the fetch starts but no request waits for it, and the caller hands it to the host to
 * finish (`waitUntil`) where it can. A background check the host cuts off is caught by the stale deadline,
 * which is why a failed background check backs off only the background deadline: counting it against the
 * stale one would let a host that cuts every one of them off (no `waitUntil`) hold stale rules for 8 times
 * the interval.
 *
 * `check()` returns null when nothing is due, or `{promise, wait}`: `wait` says whether this request
 * should hold for `promise`.
 *
 * A host that ends a request's work with its response (a Worker) ends the timer below with it, so a fetch
 * older than its timeout is given up here too, at the next request, instead of being waited for forever.
 *
 * Deadlines are kept on a monotonic clock, so a wall-clock step back neither postpones a refresh by the size
 * of the step nor, stepped forward, makes every request wait.
 */
export function requestRefresh(tick, {intervalMs, backgroundMs = 0, timeoutMs, forceGapMs = 15_000, now = monotonicNow} = {}) {
  let due = now() + intervalMs;
  let backgroundDue = now() + backgroundMs;
  let lastForced = -Infinity;
  let inflight = null;
  let failures = 0;
  let backgroundFailures = 0;
  let stopped = false;
  function note(ok) {
    failures = ok ? 0 : Math.min(failures + 1, 3);
    backgroundFailures = ok ? 0 : backgroundFailures;
    due = now() + intervalMs * (2 ** failures);
    backgroundDue = now() + backgroundMs * (2 ** failures);
  }
  // A background check that succeeded counts like any refresh; one that failed or was cut off moves only
  // its own deadline, so the stale deadline still arrives on time.
  function noteBackground(ok) {
    if (ok) return note(true);
    backgroundFailures = Math.min(backgroundFailures + 1, 3);
    backgroundDue = now() + backgroundMs * (2 ** backgroundFailures);
  }
  function start(background = false) {
    const settle = background ? noteBackground : note;
    const current = {background, startedAt: now(), promise: null};
    let timer;
    const work = Promise.resolve().then(tick).then(result => { if (result?.interrupted !== true) settle(result?.ok !== false); }, () => { settle(false); });
    // A broken transport or custom store must not hold an application request indefinitely.
    const bounded = new Promise(resolve => { timer = setTimeout(() => { if (inflight === current) settle(false); resolve(); }, timeoutMs); });
    current.promise = Promise.race([work, bounded]).finally(() => { clearTimeout(timer); if (inflight === current) inflight = null; });
    inflight = current;
    return current.promise;
  }
  /** Give up on a fetch its host ended. One a request waited for leaves its deadline, so this request fetches. */
  function dropLost() {
    if (inflight === null || now() - inflight.startedAt <= timeoutMs) return;
    const {background} = inflight;
    inflight = null;
    if (background) noteBackground(false);
  }
  // `force` (a sync request) skips the interval and any backoff, but not the gap between forced fetches,
  // so the header cannot be used to make the guard ask more often than that.
  function check(force = false) {
    if (stopped || !(intervalMs > 0)) return null;
    dropLost();
    const forced = force && now() - lastForced >= forceGapMs;
    const stale = forced || now() >= due;
    if (inflight) return {promise: inflight.promise, wait: stale};
    if (stale) {
      if (forced) lastForced = now();
      return {promise: start(), wait: true};
    }
    if (backgroundMs > 0 && backgroundMs < intervalMs && now() >= backgroundDue) {
      return {promise: start(true), wait: false};
    }
    return null;
  }
  // The next request fetches: what a boot the host froze never got.
  const expire = () => { due = now(); };
  return {check, note, expire, stop:()=>{stopped=true;}};
}
