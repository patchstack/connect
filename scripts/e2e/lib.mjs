// Helpers for the weekly end-to-end run (scripts/e2e/run.mjs): a local stand-in for the rules service, and
// the checks it makes on an app. Nothing here talks to Patchstack.

import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** The string every instrumented file carries. */
export const PROBE_MARKER = '__patchstack_probes';

/** Files under `dir` that carry probes, as paths relative to `dir`. A missing folder holds none. */
export function filesWithProbes(dir) {
  const found = [];
  const walk = (at, rel) => {
    let entries;
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(at, entry.name);
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path, name);
      else if (entry.isFile() && statSync(path).size < 50_000_000 && readFileSync(path).includes(PROBE_MARKER)) found.push(name);
    }
  };
  walk(dir, '');
  return found.sort();
}

/**
 * The probe self-test result in an app's log: `working`, `not_instrumented` or `hooks_missing`, or null
 * where the log has no self-test line (a Connect release before the self-test).
 */
export function selfTestFromLog(text) {
  const m = /self-test\W+(working|not_instrumented|hooks_missing)\b/i.exec(text);
  return m ? m[1].toLowerCase() : null;
}

/** A site key of the form the guard reads, split as the token request sends it. */
export function keyParts(key) {
  const at = key.lastIndexOf('-');
  return { secret: key.slice(0, at), id: key.slice(at + 1) };
}

const body = (req) => new Promise((resolve) => {
  let data = '';
  req.on('data', (chunk) => { data += chunk; });
  req.on('end', () => resolve(data));
});

/**
 * A local rules service for one site: a token for the site key, and the site's rules with the probe rules
 * `set()` gives it. Every rules request is recorded, with the probe-rule state the guard reports in its
 * headers. Everything else (the manifest a `protect` or `setup` run may send) is answered 200 and kept.
 */
export async function startRulesService({ siteUuid, key, port = 0 }) {
  const tokens = new Set();
  let probes = [];
  let firewall = [];
  let version = 0;
  const polls = [];
  const other = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    const send = (status, value, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === '/monitor/pulse/token' && req.method === 'POST') {
      let sent = {};
      try { sent = JSON.parse(await body(req)); } catch { /* not JSON */ }
      const { secret, id } = keyParts(key);
      if (sent.client_secret !== secret || String(sent.client_id) !== id) return send(401, { error: 'invalid_client' });
      const token = `local-${randomBytes(8).toString('hex')}`;
      tokens.add(token);
      return send(200, { access_token: token, token_type: 'Bearer', expires_in: 3600 });
    }
    const rules = /^\/monitor\/pulse\/rules\/([^/]+)$/.exec(url.pathname);
    if (rules && req.method === 'GET') {
      const auth = req.headers.authorization ?? '';
      const allowed = auth.startsWith('Bearer ') && tokens.has(auth.slice(7));
      const reads = typeof req.headers['x-patchstack-probes'] === 'string';
      const bundle = { firewall, whitelists: [], whitelist_keys: {}, enforcement: 'block', ...(reads ? { probes } : {}), ...(reads && probes.length > 0 ? { site: { hosts: ['127.0.0.1', 'localhost'] } } : {}) };
      const etag = `"${createHash('sha256').update(JSON.stringify(bundle)).digest('hex').slice(0, 32)}"`;
      const status = !allowed ? 401 : decodeURIComponent(rules[1]) !== siteUuid ? 404 : 200;
      polls.unshift({ at: Date.now(), status, version, rules: req.headers['x-patchstack-probe-rules'] ?? null, coverage: req.headers['x-patchstack-probe-coverage'] ?? null });
      polls.length = Math.min(polls.length, 100);
      return send(status, status === 200 ? bundle : { error: status }, { ETag: etag, Vary: 'X-Patchstack-Probes, X-Patchstack-Egress' });
    }
    other.push({ method: req.method, path: url.pathname, length: (await body(req)).length });
    return send(200, {});
  });
  server.listen(port, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    port: server.address().port,
    /** Serve these probe rules from now on; returns the version the next answers carry. */
    set(next) {
      probes = next;
      return ++version;
    },
    /** Serve these request (firewall) rules from now on; returns the version the next answers carry. */
    setFirewall(next) {
      firewall = next;
      return ++version;
    },
    polls: () => polls.slice(),
    other: () => other.slice(),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Whether a rules request at or after `version` reports the probe rule `id` active. */
export function ruleActive(polls, version, id) {
  return polls.some((poll) => poll.version >= version && poll.status === 200 && new RegExp(`active=[^;]*\\b${id}\\b`).test(poll.rules ?? ''));
}
