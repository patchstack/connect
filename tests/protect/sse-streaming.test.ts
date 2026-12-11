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
type BodyFactory = (lastEventId: string | string[] | undefined) => ReadableStream<Uint8Array>;
const encoder = new TextEncoder();
const serialize = createSseSerializer();

function createFeed() {
  const cancel = vi.fn();
  let publisher!: ReadableStreamDefaultController<SseFrame>;
  const frames = new ReadableStream<SseFrame>({
    start(controller) { publisher = controller; },
    cancel,
  });
  const body = frames.pipeThrough(new TransformStream<SseFrame, Uint8Array>({
    transform(frame, controller) { controller.enqueue(encoder.encode(serialize(frame))); },
  }));
  return { body, publish: (frame: SseFrame) => publisher.enqueue(frame), cancel };
}

async function startExpress(body: BodyFactory) {
  const app = express();
  app.get('/events', async (request, response) => {
    response.set(headers);
    try {
      await pipeline(Readable.fromWeb(body(request.get('last-event-id'))), response);
    } catch (error) {
      // Once delivery has failed and the socket is closed, there is no response to replace.
      if (!response.destroyed) throw error;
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
  app.get('/events', (request, reply) => reply.send(new Response(body(request.headers['last-event-id']), { headers })));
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

describe.each([
  ['Express with a Node stream', startExpress],
  ['Fastify with a Fetch response', startFastify],
] as const)('SSE over HTTP through %s', (_name, start) => {
  it('streams normal events and cancels the producer on disconnect', async () => {
    const feed = createFeed();
    const server = await start(() => feed.body);
    const client = new EventSource(server.url);
    const onMessage = vi.fn();
    client.addEventListener('message', onMessage);
    try {
      const first = nextMessage(client, 'update');
      feed.publish({ comment: 'heartbeat\r\nready' });
      feed.publish({ event: 'update', id: 'item-1', data: 'café\r\nstatus: ready\r\n' });
      await expect(first).resolves.toMatchObject({ data: 'café\nstatus: ready\n', lastEventId: 'item-1' });
      expect(onMessage).not.toHaveBeenCalled();

      const second = nextMessage(client, 'message');
      feed.publish({ id: '', data: '{"status":"complete"}' });
      await expect(second).resolves.toMatchObject({ data: '{"status":"complete"}', lastEventId: '' });
      expect(onMessage).toHaveBeenCalledOnce();

      client.close();
      await vi.waitFor(() => expect(feed.cancel).toHaveBeenCalledOnce());
    } finally {
      client.close();
      await server.close();
    }
  });

  it('resumes with Last-Event-ID and clears that header after an empty ID', async () => {
    const frames = [
      { data: 'first', id: 'item-1', retry: 25 },
      { data: 'second', id: '' },
      { data: 'third' },
    ];
    const resumeIds: (string | string[] | undefined)[] = [];
    const server = await start(lastEventId => {
      const frame = frames[resumeIds.length]!;
      resumeIds.push(lastEventId);
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(serialize(frame)));
          if (resumeIds.length < frames.length) controller.close();
        },
      });
    });
    const client = new EventSource(server.url);
    const received: string[] = [];
    client.addEventListener('message', event => { received.push(event.data); });
    try {
      await vi.waitFor(() => expect(received).toEqual(['first', 'second', 'third']));
      expect(resumeIds).toEqual([undefined, 'item-1', undefined]);
    } finally {
      client.close();
      await server.close();
    }
  });

  it('cancels the producer when an invalid frame ends an open response', async () => {
    const feed = createFeed();
    const server = await start(() => feed.body);
    const client = new EventSource(server.url);
    const onMessage = vi.fn();
    client.addEventListener('message', onMessage);
    try {
      const first = nextMessage(client, 'message');
      feed.publish({ data: 'first' });
      await expect(first).resolves.toMatchObject({ data: 'first' });
      const disconnected = vi.fn();
      client.addEventListener('error', disconnected, { once: true });
      feed.publish({ data: 'outside the frame limit'.repeat(4_000) });
      await vi.waitFor(() => {
        expect(disconnected).toHaveBeenCalledOnce();
        expect(feed.cancel).toHaveBeenCalledExactlyOnceWith(expect.any(RangeError));
      });
      expect(onMessage).toHaveBeenCalledOnce();
    } finally {
      client.close();
      await server.close();
    }
  });
});
