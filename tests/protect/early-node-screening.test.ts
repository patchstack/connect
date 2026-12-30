import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

it('preserves Node body bytes and applies the part of each rule request metadata can decide', async () => {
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

    const benign = await send('/upload?mode=other', 'allow');
    expect(benign.status).toBe(200);
    expect(await benign.json()).toEqual({ hadParsedBody: false, body: '00ff800a42' });

    const exempt = await send('/exempt?mode=check', 'allow');
    expect(exempt.status).toBe(200);
    expect(await exempt.json()).toEqual({ hadParsedBody: false, body: '00ff800a42' });

    const denied = await send('/upload?mode=other', 'deny');
    expect(denied.status).toBe(403);
    await denied.arrayBuffer();

    // The query condition of a rule that also names a body field decides it on its own.
    const query = await send('/upload?mode=check', 'allow');
    expect(query.status).toBe(403);
    await query.arrayBuffer();

    expect(forwarded).toBe(2);
    expect(protection.coverage().skipped['request:body-inspection-disabled']).toBe(4);
  } finally {
    await protection.stop();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

it('screens the query part of a bundled rule that also names body fields when the body is left to the app', async () => {
  const bundled = JSON.parse(await readFile(new URL('../../src/protect/templates/rules.json', import.meta.url), 'utf8'));
  const traversal = bundled.firewall.find((rule: { id: string }) => rule.id === 'ps-fallback-path-traversal');
  expect(traversal.rule_v2[0].parameter).toEqual(expect.arrayContaining(['get.file', 'post.file']));
  const protection = await createProtection({ ...localOptions, rules: { firewall: [traversal], whitelists: [] } });
  const guard = protection.node({ inspectBody: false });
  const server = createServer((req, res) => guard(req, res, () => res.end('reached')));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const blocked = await fetch(`http://127.0.0.1:${port}/?file=../../etc/passwd`);
    expect(blocked.status).toBe(403);
    await blocked.arrayBuffer();
    const plain = await fetch(`http://127.0.0.1:${port}/?file=report.pdf`);
    expect(plain.status).toBe(200);
    expect(await plain.text()).toBe('reached');
  } finally {
    await protection.stop();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

it('leaves out an inclusive group a body condition belongs to, and keeps the conditions that stand alone', async () => {
  const protection = await createProtection({
    ...localOptions,
    rules: {
      firewall: [
        { id: 'together', rule_v2: [
          { ...equals('get.mode', 'check'), inclusive: true },
          { ...equals('post.mode', 'check'), inclusive: true },
        ] },
        { id: 'alone', rule_v2: [
          { ...equals('get.a', '1'), inclusive: true },
          { ...equals('post.a', '1'), inclusive: true },
          equals('server.HTTP_X_POLICY', 'deny'),
        ] },
      ],
      whitelists: [],
    },
  });
  const guard = protection.node({ inspectBody: false });
  const server = createServer((req, res) => guard(req, res, () => res.end('reached')));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const status = async (path: string, policy = 'allow') => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { 'x-policy': policy } });
      await response.arrayBuffer();
      return response.status;
    };
    expect(await status('/?mode=check&a=1')).toBe(200);
    expect(await status('/', 'deny')).toBe(403);
  } finally {
    await protection.stop();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
