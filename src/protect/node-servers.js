// Node HTTP server integrations: screening WebSocket upgrades on a server, the Vite plugin that puts a
// protection in front of the dev and preview servers, and the bookkeeping that lets an early
// metadata-only `node({ inspectBody: false })` pass and a later full pass share one request.
//
// All of it fronts a Node HTTP server, so it lives apart from the runtime: the edge build
// (`scripts/build-edge.mjs`) resolves this module to `node-servers.edge.js`, which keeps the same exports
// without the code. Every byte here would otherwise ship in every Worker and edge middleware.
import { fromNodeRequest } from './engine/node.js';
import { requestField } from './engine/normalizer.js';

/**
 * A Vite plugin that screens the dev server (`vite`) and the preview server (`vite preview`).
 *
 * Each server gets its own protection, created from `options` when the server is configured and stopped
 * when its HTTP server closes. Ordinary requests are screened by `node({ inspectBody: false })` placed at
 * the front of the server's middleware stack; WebSocket upgrades by `screenUpgrades` on its HTTP server.
 * `vite build` configures no server, so it creates nothing. Vite itself is never imported.
 */
export function vitePlugin(createProtection, options = {}) {
  const attach = async (server) => {
    const protection = await createProtection(options);
    const guard = protection.node({ inspectBody: false });
    const stack = server?.middlewares?.stack;
    // Ahead of the middleware the server installs before plugins run (CORS and host validation among them).
    if (Array.isArray(stack)) stack.unshift({ route: '', handle: guard });
    else server.middlewares.use(guard);

    // In middleware mode there is no HTTP server here: the host application owns it and its upgrades.
    const httpServer = server?.httpServer;
    const removeUpgradeScreen = httpServer ? protection.screenUpgrades(httpServer) : () => {};
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      removeUpgradeScreen();
      protection.stop().catch(() => {});
    };
    httpServer?.once('close', stop);
    // The HTTP server does not close in middleware mode, or when the server never listened.
    if (typeof server?.close === 'function') {
      const close = server.close;
      server.close = function () {
        stop();
        return Reflect.apply(close, this, arguments);
      };
    }
  };
  return { name: 'patchstack-protect', configureServer: attach, configurePreviewServer: attach };
}

/**
 * The `screenUpgrades(server)` of one protection. `deps` are that protection's own pieces: how it evaluates,
 * how it decides and reports, and how a refusal is worded.
 */
export function createUpgradeScreens({ evaluate, decide, recordEvaluationSkips, reportError, blockBody, requestMeta, trustedProxy }) {
  // The `server.emit` wrapper installed by screenUpgrades, per server.
  const upgradeScreens = new WeakMap();

  // A refused upgrade gets a complete HTTP response on the raw socket, which is then closed. Nothing
  // else on the server sees the request.
  const refuseUpgrade = (socket, result) => {
    try {
      const body = JSON.stringify(blockBody(result));
      // A client that has already gone must not turn into an unhandled socket error in the host.
      socket.on('error', () => {});
      if (!socket.writable) {
        socket.destroy();
        return;
      }
      socket.once('finish', () => socket.destroy());
      socket.end('HTTP/1.1 403 Forbidden\r\n'
        + 'Connection: close\r\n'
        + 'Content-Type: application/json\r\n'
        + `Content-Length: ${new TextEncoder().encode(body).length}\r\n`
        + '\r\n'
        + body);
    } catch (err) {
      reportError(err);
      try { socket.destroy(); } catch { /* already gone */ }
    }
  };

  // Screen one upgrade request. True when it was refused and the socket answered.
  const screenUpgrade = (req, socket) => {
    let shaped;
    let result;
    try {
      // An upgrade request carries no body: whatever follows its headers belongs to the new protocol.
      shaped = fromNodeRequest(req, '', { trustedProxy });
      result = evaluate(shaped, { inspectBody: false });
      recordEvaluationSkips(result);
    } catch (err) {
      reportError(err);
      return false;
    }
    let refused = false;
    try {
      decide(
        'request',
        result,
        () => {
          refused = true;
          refuseUpgrade(socket, result);
        },
        () => {},
        () => requestMeta(req, shaped?._clientIp),
      );
    } catch (err) {
      // This runs inside the server's own event dispatch, where a throw would reach the HTTP parser.
      reportError(err);
    }
    return refused;
  };

  // Screen the `upgrade` requests of a Node HTTP server (WebSocket handshakes) before any of its
  // `upgrade` listeners runs, including listeners added later. A refused request is answered with a
  // 403 on the raw socket and none of those listeners sees it. Returns a function that removes the
  // screen. Calling it again for the same server returns the same function.
  return function screenUpgrades(server) {
    if (!server || typeof server.emit !== 'function') {
      throw new TypeError('patchstack: screenUpgrades() needs a Node HTTP server');
    }
    const existing = upgradeScreens.get(server);
    if (existing) return existing;

    // The listeners of one event cannot stop the others, so the screen sits in front of the dispatch.
    const ownEmit = Object.hasOwn(server, 'emit');
    const original = server.emit;
    let active = true;
    const emit = function (event, req, socket) {
      if (active && event === 'upgrade' && screenUpgrade(req, socket)) return true;
      return Reflect.apply(original, this, arguments);
    };
    server.emit = emit;

    const remove = () => {
      if (!active) return;
      active = false;
      upgradeScreens.delete(server);
      // Something wrapped `emit` after this screen: leave the chain intact, with this link inert.
      if (server.emit !== emit) return;
      if (ownEmit) server.emit = original;
      else delete server.emit;
    };
    upgradeScreens.set(server, remove);
    return remove;
  };
}

/**
 * The detections a metadata-only `node({ inspectBody: false })` pass reported on a request and let
 * through (dry-run), and the `passOver` that keeps a later pass of the same protection from reporting
 * them again. `ruleMode(rule)` is that protection's mode for a rule.
 */
export function createMetadataReports(ruleMode) {
  // The detections a metadata-only `node({ inspectBody: false })` pass reported on a request and let
  // through (dry-run), each with the rule, the mode it was handled under and what the request looked like
  // when it was screened. A later pass of this protection on the same request evaluates every rule again,
  // against the request as it is by then, and enforces what it finds. It steps past a rule only when that
  // rule was already reported for an identical request under the same, non-blocking mode: the report
  // would be a repeat, and the rule would not block.
  const metadataReports = new WeakMap();

  // What a rule can read of a request before its body: method, target, headers and peer. A middleware
  // that rewrites any of them between two passes makes the second pass's request a different one.
  const requestFingerprint = (req) => {
    try {
      return JSON.stringify([
        requestField(req, 'method'),
        requestField(req, 'url'),
        // The target as received. Express fills in `originalUrl` from `url` when it first sees a request,
        // which changes nothing a rule reads; a rewrite of either changes this or `url` above.
        requestField(req, 'originalUrl') ?? requestField(req, 'url'),
        requestField(req, 'headers'),
        req?.socket?.remoteAddress,
      ]);
    } catch {
      return null; // never equal to another fingerprint: the rule is evaluated and reported as usual
    }
  };

  const recordMetadataReport = (req, rule, reportedMode) => {
    if (req === null || typeof req !== 'object' || !rule) return;
    const fingerprint = requestFingerprint(req);
    if (fingerprint === null) return;
    const reports = metadataReports.get(req);
    const entry = { rule, mode: reportedMode, fingerprint };
    if (reports) reports.push(entry);
    else metadataReports.set(req, [entry]);
  };

  // The `passOver` for a later evaluation of `req`, or undefined when there is nothing to step past.
  const alreadyReportedFor = (req) => {
    const reports = req !== null && typeof req === 'object' ? metadataReports.get(req) : undefined;
    if (!reports) return undefined;
    let fingerprint;
    return (rule) => {
      const effectiveMode = ruleMode(rule);
      if (effectiveMode === 'block') return false;
      fingerprint ??= requestFingerprint(req);
      if (fingerprint === null) return false;
      return reports.some((r) => r.rule === rule && r.mode === effectiveMode && r.fingerprint === fingerprint);
    };
  };

  return { recordMetadataReport, alreadyReportedFor };
}
