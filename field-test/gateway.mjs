// Serves the mock API at Patchstack's own address, for the agent's processes only.
//
// Connect names any other address it is pointed at, in its output and in the summary it writes for the
// person. An agent that reads that a setup went to 127.0.0.1 is right to replace the summary with a warning,
// so a run against a visible override cannot show whether the summary's own wording gets passed on.
//
// The gateway is an HTTPS proxy on loopback. It answers api.patchstack.com itself, with a certificate made for
// the run and trusted only by the agent's processes, and tunnels every other host unchanged, through the
// machine's own proxy where it has one. A request for that host never leaves the machine through the gateway.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

export const SERVICE_HOST = 'api.patchstack.com';
export const SERVICE_ENDPOINT = `https://${SERVICE_HOST}/monitor/pulse/manifest`;

/** A self-signed certificate for the service host, valid for two days. */
function makeCertificate(dir) {
  const config = path.join(dir, 'cert.cnf');
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  writeFileSync(config, `[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = ${SERVICE_HOST}
[ext]
subjectAltName = DNS:${SERVICE_HOST}
basicConstraints = critical, CA:TRUE
`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', config, '-keyout', key, '-out', cert], { stdio: 'pipe' });
  const pair = { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
  rmSync(key);
  return pair;
}

/** Whether the machine's NO_PROXY sends `host` direct. Names and domain suffixes only. */
export function goesDirect(host, noProxy) {
  return noProxy.split(',').map((entry) => entry.trim().replace(/^\*?\./, '').toLowerCase()).filter(Boolean)
    .some((entry) => entry === '*' || host === entry || host.endsWith(`.${entry}`));
}

/** Open a connection to host:port, through `upstream` when given. Calls back once with (error, socket, head). */
function connectTo(host, port, upstream, done) {
  if (!upstream) {
    const socket = net.connect(port, host);
    const failed = (error) => done(error);
    socket.once('error', failed);
    socket.once('connect', () => { socket.off('error', failed); done(null, socket, Buffer.alloc(0)); });
    return;
  }
  const auth = upstream.username
    ? { 'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(upstream.username)}:${decodeURIComponent(upstream.password)}`).toString('base64')}` }
    : {};
  const request = http.request({
    host: upstream.hostname, port: upstream.port || 80, method: 'CONNECT', path: `${host}:${port}`,
    headers: { Host: `${host}:${port}`, ...auth }, agent: false,
  });
  request.once('error', (error) => done(error));
  request.once('connect', (response, socket, head) => {
    if (response.statusCode === 200) return done(null, socket, head);
    socket.destroy();
    done(new Error(`proxy answered ${response.statusCode}`));
  });
  request.end();
}

/**
 * Start the gateway in front of a mock from startMockApi.
 * Returns { endpoint, env, close }: `env` is what an agent process needs to reach the mock through it.
 */
export async function startGateway(mock, hostEnv = process.env) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ca-'));
  const { key, cert } = makeCertificate(dir);
  // Tools read only one bundle, so it also carries the public roots and whatever the machine already adds.
  const hostCertificates = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'].map((name) => {
    try { return readFileSync(hostEnv[name], 'utf8'); } catch { return ''; }
  });
  const bundle = path.join(dir, 'ca-bundle.crt');
  writeFileSync(bundle, [...tls.rootCertificates, ...hostCertificates, cert].join('\n'));

  const upstreamUrl = hostEnv.HTTPS_PROXY ?? hostEnv.https_proxy ?? '';
  const upstream = upstreamUrl ? new URL(upstreamUrl) : null;
  const noProxy = hostEnv.NO_PROXY ?? hostEnv.no_proxy ?? '';
  const mockPort = Number(new URL(mock.endpoint).port);

  const sockets = new Set();
  const track = (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    return socket;
  };
  const join = (a, b) => {
    a.pipe(b).pipe(a);
    a.on('close', () => b.destroy());
    b.on('close', () => a.destroy());
  };

  const service = tls.createServer({ key, cert, ALPNProtocols: ['http/1.1'] }, (socket) => {
    join(track(socket), track(net.connect(mockPort, '127.0.0.1')));
  });
  service.on('tlsClientError', () => { /* A client that does not trust the certificate gets no answer. */ });

  const proxy = http.createServer((request, response) => {
    response.writeHead(501).end('Only HTTPS is proxied here.\n');
  });
  proxy.on('connect', (request, client, head) => {
    track(client);
    const target = /^\[?([^\]]+?)\]?:(\d+)$/.exec(request.url ?? '');
    if (!target) return void client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    const host = target[1].toLowerCase().replace(/\.$/, '');
    const accept = () => client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (host === SERVICE_HOST) {
      accept();
      if (head.length > 0) client.unshift(head);
      service.emit('connection', client);
      return;
    }
    connectTo(host, Number(target[2]), goesDirect(host, noProxy) ? null : upstream, (error, socket, early) => {
      if (error) return void client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      accept();
      if (early.length > 0) client.write(early);
      if (head.length > 0) socket.write(head);
      join(client, track(socket));
    });
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));

  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  return {
    endpoint: SERVICE_ENDPOINT,
    env: {
      HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl,
      NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
      NODE_USE_ENV_PROXY: '1',
      // Node 22 prints a warning about its proxy support on every command, which would land in Connect's output.
      NODE_OPTIONS: '--disable-warning=UNDICI-EHPA',
      NODE_EXTRA_CA_CERTS: bundle, SSL_CERT_FILE: bundle, CURL_CA_BUNDLE: bundle,
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => proxy.close(done));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Throw unless a Node process started with `env` reaches the mock at the service address.
 *
 * An older Node ignores the proxy settings and would provision a real site, so the version is checked before
 * anything is sent. The request itself goes to a path the service does not have.
 */
export async function assertGatewayReached(env, mock) {
  const probe = `/monitor/${randomUUID()}`;
  const script = `
    if (!process.allowedNodeEnvironmentFlags.has('--use-env-proxy')) process.exit(3);
    fetch('https://${SERVICE_HOST}${probe}').then(() => process.exit(0), () => process.exit(4));`;
  const status = await new Promise((resolve) => {
    const child = spawn('node', ['-e', script], { env, stdio: 'ignore', timeout: 20_000 });
    child.on('error', () => resolve(null));
    child.on('close', resolve);
  });
  if (status === 3) throw new Error('The field test needs Node 22.21 or later, or 24.5 or later: older versions ignore HTTPS_PROXY, and the agent would reach the real Patchstack service.');
  const seen = mock.requests.findIndex((request) => request.url === probe);
  if (seen === -1) throw new Error(`The agent's processes do not reach the mock Patchstack service (check exited ${status}). Not starting the agent.`);
  mock.requests.splice(seen, 1);
}
