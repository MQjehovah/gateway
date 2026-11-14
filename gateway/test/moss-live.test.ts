import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import Fastify from 'fastify';
import { WebSocket, WebSocketServer } from 'ws';
import { buildApp } from '../src/app.js';

let gateway: Fastify.FastifyInstance;
let admin: Fastify.FastifyInstance;
let upstream: WebSocketServer;
let upstreamPort = 0;
let seenAuth = '';
let seenUrl = '';

function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('waitFor timeout'));
      }
    }, 20);
  });
}

function gatewayUrl(path: string): string {
  const address = gateway.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return `ws://127.0.0.1:${port}${path}`;
}

before(async () => {
  process.env.INTERNAL_SECRET = 'test-secret';
  process.env.ADMIN_API_URL = 'http://127.0.0.1:3983';

  upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(upstream, 'listening');
  upstreamPort = (upstream.address() as any).port;
  upstream.on('connection', (ws, req) => {
    seenAuth = String(req.headers.authorization || '');
    seenUrl = String(req.url || '');
    ws.send(JSON.stringify({ action: 'session_attached', data: { session_id: 's1' } }));
    ws.on('message', (data, isBinary) => {
      const text = data.toString();
      if (!isBinary && text.includes('"close_me"')) {
        ws.close(1000, 'done');
        return;
      }
      ws.send(data, { binary: isBinary });
    });
  });

  admin = Fastify();
  admin.post('/internal/models/resolve', async (req, reply) => {
    const { apiKey, model } = req.body as any;
    if (apiKey !== 'test-key') return reply.status(401).send({ error: 'Invalid key' });
    if (model !== 'moss-live-1.0') return reply.status(404).send({ error: `Model not found: ${model}` });
    return {
      model: 'moss-live-1.0',
      providerType: 'MOSS',
      baseUrl: `http://127.0.0.1:${upstreamPort}`,
      path: '/v1/audio/transcriptions',
      pricing: { inputPrice: 0, outputPrice: 0, cachePrice: 0 },
      providerId: 7,
      authType: 'bearer',
      apiKey: 'sk-moss'
    };
  });
  await admin.listen({ port: 3983, host: '127.0.0.1' });

  gateway = await buildApp();
  await gateway.listen({ port: 0, host: '127.0.0.1' });
});

after(async () => {
  gateway.server.closeAllConnections?.();
  await gateway.close();
  await admin.close();
  await new Promise<void>(resolve => upstream.close(() => resolve()));
});

test('MOSS-Live: 鉴权、user 透传、文本和二进制双向转发', async () => {
  const ws = new WebSocket(gatewayUrl('/api/v1/moss/realtime?api_key=test-key&user=customer_1'));
  const messages: Array<{ data: Buffer; isBinary: boolean }> = [];
  ws.on('message', (data, isBinary) => {
    messages.push({ data: Buffer.from(data as Buffer), isBinary });
  });

  await once(ws, 'open');
  await waitFor(() => messages.some(m => !m.isBinary && m.data.toString().includes('session_attached')));

  assert.equal(seenAuth, 'Bearer sk-moss');
  assert.ok(seenUrl.includes('/v1/realtime'));
  assert.ok(seenUrl.includes('model=moss-live-1.0'));
  assert.ok(seenUrl.includes('user=customer_1'));

  ws.send(JSON.stringify({ action: 'attach_session', session_id: null }));
  ws.send(Buffer.from([1, 2, 3, 4]));

  await waitFor(() => messages.some(m => !m.isBinary && m.data.toString().includes('attach_session')));
  await waitFor(() => messages.some(m => m.isBinary && m.data.equals(Buffer.from([1, 2, 3, 4]))));

  ws.close();
  await once(ws, 'close');
});

test('MOSS-Live: 无效 Key 以 1008 关闭', async () => {
  const ws = new WebSocket(gatewayUrl('/api/v1/moss/realtime?api_key=bad-key'));
  const [code] = await once(ws, 'close');
  assert.equal(code, 1008);
});

test('MOSS-Live: 上游关闭时客户端收到关闭', async () => {
  const ws = new WebSocket(gatewayUrl('/api/v1/moss/realtime?api_key=test-key'));
  await once(ws, 'open');
  await waitFor(() => seenUrl.includes('model=moss-live-1.0'));
  ws.send(JSON.stringify({ action: 'close_me' }));
  const [code] = await once(ws, 'close');
  assert.equal(code, 1000);
});
