import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { EventSource } from 'eventsource';
import express from 'express';
import fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createSseSerializer, type SseFrame } from '@patchstack/connect/protect';

const headers = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' };
type BodyFactory = () => ReadableStream<Uint8Array>;

async function startExpress(body: BodyFactory) {
  const app = express();
  app.get('/events', async (_request, response) => {
    response.set(headers);
    try {
      await pipeline(Readable.fromWeb(body()), response);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error;
    }
  });
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/events`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

async function startFastify(body: BodyFactory) {
  const app = fastify({ forceCloseConnections: true });
  app.get('/events', (_request, reply) => reply.send(new Response(body(), { headers })));
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  return { url: `${origin}/events`, close: () => app.close() };
}

function nextMessage(client: EventSource, name: string) {
  return new Promise<MessageEvent<string>>((resolve, reject) => {
    const onError = () => {
      client.removeEventListener(name, onMessage);
      reject(new Error('EventSource disconnected before the expected message'));
    };
    const onMessage = (event: Event) => {
      client.removeEventListener('error', onError);
      resolve(event as MessageEvent<string>);
    };
    client.addEventListener('error', onError, { once: true });
    client.addEventListener(name, onMessage, { once: true });
  });
}

describe('SSE over HTTP through the built package', () => {
  it.each([
    ['Express with a Node stream', startExpress],
    ['Fastify with a Fetch response', startFastify],
  ] as const)('streams normal events and cancels the producer on disconnect in %s', async (_name, start) => {
    const serialize = createSseSerializer();
    const encoder = new TextEncoder();
    const cancel = vi.fn();
    let publish!: ReadableStreamDefaultController<SseFrame>;
    const updates = new ReadableStream<SseFrame>({
      start(controller) { publish = controller; },
      cancel,
    });
    const server = await start(() => updates.pipeThrough(new TransformStream({
      transform(frame, controller) { controller.enqueue(encoder.encode(serialize(frame))); },
    })));
    const client = new EventSource(server.url);
    const onMessage = vi.fn();
    client.addEventListener('message', onMessage);
    try {
      const first = nextMessage(client, 'update');
      publish.enqueue({ comment: 'heartbeat\r\nready' });
      publish.enqueue({ event: 'update', id: 'item-1', data: 'café\r\nstatus: ready\r\n' });
      await expect(first).resolves.toMatchObject({ data: 'café\nstatus: ready\n', lastEventId: 'item-1' });
      expect(onMessage).not.toHaveBeenCalled();

      const second = nextMessage(client, 'message');
      publish.enqueue({ id: '', data: '{"status":"complete"}' });
      await expect(second).resolves.toMatchObject({ data: '{"status":"complete"}', lastEventId: '' });
      expect(onMessage).toHaveBeenCalledOnce();

      client.close();
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    } finally {
      client.close();
      await server.close();
    }
  });
});
