import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, describe, expect, it } from 'vitest';
import { createProtection } from '../../src/protect/runtime.js';
import { POLLUTION_RULE } from './fixtures/capability-rules.js';

/**
 * Where each Node guard goes relative to an Express body parser, measured rather than assumed, and the
 * install guide held to it.
 *
 * `.express()` (the Express guard `protect` writes) reads the `req.body` a parser produced and never
 * reads the stream. `.node()` (the generic guard) reads the stream itself. So the Express guard belongs
 * after the body parser, and the generic guard before it.
 */

const servers: Array<{ close: () => void }> = [];
afterAll(() => {
  for (const server of servers) server.close();
});

async function status(order: 'guard-first' | 'parser-first', adapter: 'express' | 'node'): Promise<number> {
  const protection: any = await createProtection({ mode: 'block', rules: { firewall: [POLLUTION_RULE], whitelists: [] } });
  const guard = protection[adapter]();
  const app = express();
  if (order === 'guard-first') app.use(guard, express.json());
  else app.use(express.json(), guard);
  app.post('/api', (_req, res) => {
    res.status(200).end('reached');
  });
  const server = app.listen(0);
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/api`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"user":{"__proto__":{"isAdmin":true}}}',
  });
  return response.status;
}

describe('Express registration order', () => {
  it('the Express guard sees the body only after the body parser', async () => {
    expect(await status('parser-first', 'express')).toBe(403);
    expect(await status('guard-first', 'express')).toBe(200);
  });

  it('the generic Node guard sees the body before the body parser', async () => {
    expect(await status('guard-first', 'node')).toBe(403);
  });

  it('the install guide never tells an agent to put the Express guard before its body parser', () => {
    const guide = readFileSync(new URL('../../AGENT-INSTALL.md', import.meta.url), 'utf8');
    const expressRow = guide.split('\n').find((line) => /^\s*\|\s*Express or Connect\s*\|/.test(line));
    expect(expressRow, 'the generic wiring table has an Express row').toBeDefined();
    // The row has to say which guard file it means, and place the Express one after the parser.
    expect(expressRow).toMatch(/generic guard/i);
    expect(expressRow).toMatch(/Express guard[^|]*after/i);
  });
});
