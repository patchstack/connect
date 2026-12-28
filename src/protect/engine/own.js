export function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  });
  return value;
}

// Arrays `appendOwn` made itself. Only those grow in place: an array already under the key may be the
// caller's. Copying on each value instead is quadratic in a key repeated thousands of times.
const appended = new WeakSet();

export function appendOwn(target, key, value) {
  if (!Object.hasOwn(target, key)) return setOwn(target, key, value);
  const previous = target[key];
  if (appended.has(previous)) {
    previous.push(value);
    return previous;
  }
  const next = Array.isArray(previous) ? [...previous, value] : [previous, value];
  appended.add(next);
  return setOwn(target, key, next);
}
