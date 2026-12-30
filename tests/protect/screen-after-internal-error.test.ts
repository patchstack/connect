import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { createProtection } from '../../src/protect/runtime.js';
import { ACTIVATION_HEADER } from '../../src/protect/activation.js';

// Whatever fails before the screen runs is reported, and the request is screened all the same.
const rules = { firewall: [{ id: 'traversal', rule_v2: [{ parameter: 'get.file', match: { type: 'contains', value: '../' } }] }] };

describe('a request is screened after an error before the screen', () => {
  it('on the Fetch path, when answering an activation check throws', async () => {
    const errors: unknown[] = [];
    const protection: any = await createProtection({ rules, mode: 'block', cache: false, reportDetections: false, pulseAuth: 'secret', onError: (e: unknown) => errors.push(e) });
    try {
      const request = new Request('http://app.test/?file=../../etc/passwd');
      const get = request.headers.get.bind(request.headers);
      (request.headers as any).get = (name: string) => {
        if (name.toLowerCase() === ACTIVATION_HEADER.toLowerCase()) throw new Error('headers broke');
        return get(name);
      };
      const response = await protection.fetch(() => new Response('ok'))(request);
      expect(response.status).toBe(403);
      expect(errors.length).toBeGreaterThan(0);
    } finally {
      await protection.stop();
    }
  });

  it('on the Node path, when the body stream errors', async () => {
    const protection: any = await createProtection({ rules, mode: 'block', cache: false, reportDetections: false, onError: () => {} });
    try {
      const req: any = Object.assign(new EventEmitter(), { method: 'POST', url: '/?file=../../etc/passwd', headers: { host: 'app.test', 'content-type': 'text/plain' } });
      const outcome = await new Promise<string>((resolve) => {
        const res: any = { statusCode: 200, setHeader() {}, end: () => resolve(`status ${res.statusCode}`) };
        protection.node()(req, res, () => resolve('passed'));
        req.emit('data', Buffer.from('a'));
        req.emit('error', new Error('aborted'));
      });
      expect(outcome).toBe('status 403');
    } finally {
      await protection.stop();
    }
  });
});
