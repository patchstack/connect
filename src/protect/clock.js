// The time in milliseconds since the epoch, read from `performance` where the runtime has it.
//
// A probe hit and its report can run inside a framework's prerender: Next.js with Cache Components fails a
// build, or stops refreshing a cached page, that reads `Date.now()` or `new Date()` while it prerenders,
// and allows `performance`. `performance.timeOrigin + performance.now()` is the same clock.
export function wallClock() {
  try {
    const p = globalThis.performance;
    if (p && typeof p.now === 'function' && typeof p.timeOrigin === 'number' && Number.isFinite(p.timeOrigin)) return p.timeOrigin + p.now();
  } catch {
    // The clock below.
  }
  return Date.now();
}
