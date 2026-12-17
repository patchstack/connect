const PRESERVED = new Set([
  'allow', 'www-authenticate', 'proxy-authenticate', 'retry-after',
  'access-control-allow-origin', 'access-control-allow-credentials', 'access-control-expose-headers',
  'content-security-policy', 'strict-transport-security', 'x-frame-options', 'referrer-policy',
]);
const MAX_ERROR_BYTES = 4096;

export function compileErrorBodies(config = {}) {
  const bodies = new Map();
  for (const [id, value] of Object.entries(config)) {
    if (!value || Array.isArray(value) || typeof value !== 'object') {
      throw new TypeError('An errorResponseBodies entry must be a JSON object');
    }
    const body = JSON.stringify(value);
    if (!body?.startsWith('{') || new TextEncoder().encode(body).length > MAX_ERROR_BYTES) {
      throw new TypeError('An errorResponseBodies entry must serialize to a JSON object of at most 4096 bytes');
    }
    bodies.set(id, body);
  }
  return bodies;
}

export function jsonErrorEligible({ status, headers = {} }) {
  const value = headers['content-type'];
  const type = (Array.isArray(value) ? value[0] : value)?.toString().split(';', 1)[0].trim().toLowerCase();
  return Number.isInteger(status) && status >= 400 && status < 600
    && (type === 'application/json' || type?.endsWith('+json'));
}

export function normalizedErrorHeaders(headers = {}) {
  return Object.fromEntries(Object.entries(headers).map(
    ([name, value]) => [name, PRESERVED.has(name) ? value : null],
  ));
}

export const NORMALIZED_ERROR_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};
