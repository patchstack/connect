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
  const changes = Object.fromEntries(Object.keys(headers).filter((name) => !PRESERVED.has(name)).map((name) => [name, null]));
  changes['content-type'] = 'application/json; charset=utf-8';
  changes['cache-control'] = 'no-store';
  changes['x-content-type-options'] = 'nosniff';
  return changes;
}
