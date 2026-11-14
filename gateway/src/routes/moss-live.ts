import { FastifyInstance, FastifyRequest } from 'fastify';
import { WebSocket } from 'ws';
import { resolveProvider } from './helpers.js';

const MOSS_LIVE_MODEL = 'moss-live-1.0';
const MOSS_REALTIME_PATH = '/v1/realtime';

function upstreamRealtimeUrl(baseUrl: string, user: string | undefined): string {
  const url = new URL(`${baseUrl.replace(/\/+$/, '')}${MOSS_REALTIME_PATH}`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('model', MOSS_LIVE_MODEL);
  if (user) url.searchParams.set('user', user);
  return url.toString();
}

function validCloseCode(code: number): number {
  if (code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015) return code;
  return 1000;
}

export async function mossLiveRoutes(fastify: FastifyInstance) {
  // ---------- MOSS-Live 实时对话：透明双向 WebSocket 代理 ----------
  fastify.get('/api/v1/moss/realtime', { websocket: true }, (socket, req: FastifyRequest) => {
    const pending: Array<[any, boolean]> = [];
    let upstream: WebSocket | null = null;
    let closed = false;

    const closeClient = (code: number, reason: string) => {
      try { socket.close(code, reason.slice(0, 120)); } catch { /* ignore */ }
    };
    const closeUpstream = () => {
      try { upstream?.terminate(); } catch { /* ignore */ }
    };

    socket.on('message', (data: any, isBinary: boolean) => {
      if (closed) return;
      if (upstream && upstream.readyState === WebSocket.OPEN) {
        upstream.send(data, { binary: isBinary });
      } else if (pending.length < 256) {
        pending.push([data, isBinary]);
      }
    });
    socket.on('close', () => { closed = true; closeUpstream(); });
    socket.on('error', () => { closed = true; closeUpstream(); });

    (async () => {
      // 浏览器 WS 不能带自定义头，允许 ?api_key= 或 ?token=
      if (!req.headers.authorization) {
        const query: any = req.query || {};
        const token = query.api_key || query.token;
        if (typeof token === 'string' && token.trim()) {
          req.headers.authorization = `Bearer ${token.trim()}`;
        }
      }

      const resolved = await resolveProvider(req, MOSS_LIVE_MODEL);
      if (!resolved.ok) {
        closeClient(1008, `unauthorized: ${resolved.status}`);
        return;
      }
      if (closed) return;

      const user = typeof (req.query as any)?.user === 'string' ? (req.query as any).user : undefined;
      const wsUrl = upstreamRealtimeUrl(resolved.config.baseUrl, user);
      upstream = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${resolved.config.apiKey}` }
      });

      const timer = setTimeout(() => {
        closeUpstream();
        closeClient(1011, 'upstream connect timeout');
      }, 10000);

      upstream.on('open', () => {
        clearTimeout(timer);
        while (upstream && upstream.readyState === WebSocket.OPEN && pending.length) {
          const [data, isBinary] = pending.shift()!;
          upstream.send(data, { binary: isBinary });
        }
      });

      upstream.on('message', (data: any, isBinary: boolean) => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(data, { binary: isBinary });
        }
      });

      upstream.on('close', (code: number, reason: Buffer) => {
        clearTimeout(timer);
        closeClient(validCloseCode(code), String(reason || ''));
      });

      upstream.on('error', (err) => {
        clearTimeout(timer);
        req.log.warn({ err }, 'MOSS-Live upstream websocket error');
        closeClient(1011, 'upstream error');
      });
    })().catch((err) => {
      req.log.error(err, 'MOSS-Live websocket setup failed');
      closeClient(1011, 'gateway error');
    });
  });
}
