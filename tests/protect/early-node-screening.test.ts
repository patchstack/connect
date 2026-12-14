import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createViteServer } from 'vite';
import { expect, it } from 'vitest';
import { createProtection } from '../../src/protect/runtime.js';

const localOptions = {
  mode: 'block',
  reportDetections: false,
  reportFirewallLog: false,
  activationCheck: false,
};

const equals = (parameter: string, value: string) => ({
  parameter, match: { type: 'equals', value },
});

it('screens a real Vite module request before internal middleware', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchstack-dev-'));
  const protection = await createProtection({
    ...localOptions,
    rules: { firewall: [{
      id: 'preview-policy',
      when: { path: '/demo.js' },
      rule_v2: [equals('get.preview', 'disabled')],
    }] },
  });
  let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
  try {
    await writeFile(join(root, 'index.html'), '<script type="module" src="/demo.js"></script>');
    await writeFile(join(root, 'demo.js'), 'export const message = "preview module";\n');
    server = await createViteServer({
      root,
      configFile: false,
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true },
      server: { host: '127.0.0.1', port: 0 },
      plugins: [{
        name: 'early-preview-screening',
        apply: 'serve',
        enforce: 'pre',
        configureServer(vite) {
          vite.middlewares.use(protection.node({ inspectBody: false }));
        },
      }],
    });
    await server.listen(0);
    const { port } = server.httpServer!.address() as AddressInfo;
    const origin = `http://127.0.0.1:${port}`;
    const html = await fetch(origin);
    expect(html.status).toBe(200);
    expect(await html.text()).toContain('/demo.js');

    const module = await fetch(`${origin}/demo.js?preview=enabled`);
    expect(module.status).toBe(200);
    expect(await module.text()).toContain('preview module');

    const blocked = await fetch(`${origin}/demo.js?preview=disabled`);
    expect(blocked.status).toBe(403);
    expect(await blocked.text()).not.toContain('preview module');

    const client = await fetch(`${origin}/@vite/client`);
    expect(client.status).toBe(200);
    await client.arrayBuffer();
  } finally {
    try {
      await server?.close();
    } finally {
      await protection.stop();
      await rm(root, { force: true, recursive: true });
    }
  }
});

it('preserves Node body bytes and applies only rules decidable from request metadata', async () => {
  const protection = await createProtection({
    ...localOptions,
    rules: {
      firewall: [
        { id: 'scoped-exemption', when: { path: '/exempt' }, rule_v2: [equals('get.mode', 'check')] },
        { id: 'nested-mixed', when: { path: '/upload' }, rule_v2: [{
          parameter: 'rules',
          rules: [equals('get.mode', 'check'), equals('post.mode', 'check')],
        }] },
        { id: 'metadata-only', when: { path: '/upload' }, rule_v2: [equals('server.HTTP_X_POLICY', 'deny')] },
      ],
      whitelists: [{ rule_id: 'scoped-exemption', rule_v2: [equals('post.mode', 'check')] }],
    },
  });
  const guard = protection.node({ inspectBody: false });
  let forwarded = 0;
  const server = createServer((req, res) => guard(req, res, () => {
    forwarded++;
    const hadParsedBody = Object.hasOwn(req, 'body');
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ hadParsedBody, body: Buffer.concat(chunks).toString('hex') }));
    });
  }));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${port}`;
    const body = Uint8Array.of(0, 0xff, 0x80, 0x0a, 0x42);
    const send = (path: string, policy: string) => fetch(origin + path, {
      method: 'POST',
      headers: { 'x-policy': policy, 'content-type': 'application/octet-stream' },
      body,
    });

    const benign = await send('/upload?mode=check', 'allow');
    expect(benign.status).toBe(200);
    expect(await benign.json()).toEqual({ hadParsedBody: false, body: '00ff800a42' });

    const exempt = await send('/exempt?mode=check', 'allow');
    expect(exempt.status).toBe(200);
    expect(await exempt.json()).toEqual({ hadParsedBody: false, body: '00ff800a42' });

    const denied = await send('/upload?mode=check', 'deny');
    expect(denied.status).toBe(403);
    await denied.arrayBuffer();

    expect(forwarded).toBe(2);
    expect(protection.coverage().skipped['request:body-inspection-disabled']).toBe(3);
  } finally {
    await protection.stop();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
