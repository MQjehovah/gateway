import { FastifyInstance, FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import FormData from 'form-data';
import { Agent, fetch, request as undiciRequest } from 'undici';
import { WebSocket } from 'ws';
import { resolveProvider } from './helpers.js';

const ASR_MODEL = 'voice-asr';
const ASR_STREAM_MODEL = 'voice-asr-moss';
const TTS_MODEL = 'voice-tts';
const ASR_UPSTREAM_MODEL = 'qwen3-asr-0.6b';
const ASR_UPSTREAM_MODELS: Record<string, string> = {
  [ASR_MODEL]: ASR_UPSTREAM_MODEL,
  [ASR_STREAM_MODEL]: 'moss-transcribe-diarize'
};
const MOSS_MODEL = 'moss-transcribe-diarize-pro';
const MOSS_ASR_PATH = '/v1/audio/transcriptions';
const LEGACY_MAX_FILE_BYTES = 30 * 1024 * 1024;
const UPSTREAM_ASR_PATH = '/v1/audio/transcriptions';
const UPSTREAM_ASR_STREAM_PATH = '/v1/audio/transcriptions/stream';
const UPSTREAM_TTS_PATH = '/v1/audio/speech';
const UPSTREAM_TTS_STREAM_PATH = '/v1/audio/speech/stream';

// 会议转写可能持续几十分钟；关闭 undici 的 5 分钟 body/headers 超时。
const ASR_DISPATCHER = new Agent({
  connect: { timeout: 120000 },
  headersTimeout: 0,
  bodyTimeout: 0,
  keepAliveTimeout: 60000,
  keepAliveMaxTimeout: 120000
});

function gatewayModel(req: FastifyRequest, fallback: string): string {
  const q = (req.query as any)?.model;
  if (typeof q === 'string' && q.trim()) return q.trim();
  const h = req.headers['x-gateway-model'];
  if (typeof h === 'string' && h.trim()) return h.trim();
  const b = (req.body as any)?.model;
  if (typeof b === 'string' && b.trim()) return b.trim();
  return fallback;
}

function upstreamUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${path}`;
}

function authHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}` };
}

function proxyError(reply: any, status: number, message: string) {
  return reply.status(status).send({
    error: { message, type: 'proxy_error', code: 'audio_proxy_failed' }
  });
}

async function sendUpstreamText(reply: any, response: any) {
  const text = await response.text();
  reply.status(response.status);
  reply.header('content-type', response.headers.get('content-type') || 'application/json');
  return reply.send(text);
}

function asrError(reply: any, status: number, message: string, code: string) {
  return reply.status(status).send({
    error: { message, type: 'invalid_request_error', code }
  });
}

function isTruthyFlag(value: unknown): boolean {
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

function maxUploadBytes(): number {
  const mb = Number(process.env.AUDIO_MAX_FILE_MB);
  return (Number.isFinite(mb) && mb > 0 ? mb : 512) * 1024 * 1024;
}

interface UploadedFile {
  path: string;
  filename: string;
  mimetype: string;
  size: number;
}

interface MultipartInput {
  fields: Record<string, string>;
  file: UploadedFile | null;
  cleanup: () => Promise<void>;
}

async function parseMultipart(req: FastifyRequest): Promise<MultipartInput> {
  const dir = await mkdtemp(join(tmpdir(), 'gw-asr-'));
  const cleanup = async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await rm(dir, { recursive: true, force: true });
        return;
      } catch (err) {
        if (attempt === 4) console.error('ASR cleanup failed', err);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
  };

  const fields: Record<string, string> = {};
  let file: UploadedFile | null = null;

  try {
    for await (const part of (req as any).parts({
      limits: { fileSize: maxUploadBytes(), files: 1, fields: 64 }
    })) {
      if (part.type === 'file') {
        const filename = String(part.filename || 'audio.wav').replace(/[\\/]/g, '_');
        const path = join(dir, `${Date.now()}-${filename}`);
        await pipeline(part.file, createWriteStream(path));
        const info = await stat(path);
        file = {
          path,
          filename,
          mimetype: part.mimetype || 'application/octet-stream',
          size: info.size
        };
      } else {
        fields[part.fieldname] = String(part.value ?? '');
      }
    }
  } catch (err) {
    await cleanup();
    throw err;
  }

  return { fields, file, cleanup };
}

function multipartModel(
  req: FastifyRequest,
  fields: Record<string, string>,
  streamRequested: boolean,
  forcedModel?: string
): string {
  if (forcedModel) return forcedModel;
  const q = (req.query as any)?.model;
  if (typeof q === 'string' && q.trim()) return q.trim();
  const h = req.headers['x-gateway-model'];
  if (typeof h === 'string' && h.trim()) return h.trim();
  const f = String(fields.model || '').trim();
  if (f) return f;
  return streamRequested ? ASR_STREAM_MODEL : ASR_MODEL;
}

function formForFile(
  file: UploadedFile,
  fields: Record<string, string>,
  upstreamModel: string
): FormData {
  const form = new FormData();
  form.append('file', createReadStream(file.path), {
    filename: file.filename,
    contentType: file.mimetype,
    knownLength: file.size
  });
  form.append('model', upstreamModel);
  for (const [name, value] of Object.entries(fields)) {
    if (name === 'model' || name === 'file') continue;
    if (value.trim()) form.append(name, value.trim());
  }
  return form;
}

function formHeaders(config: any, form: FormData): Record<string, string> {
  return {
    ...authHeaders(config.apiKey),
    ...form.getHeaders(),
    'content-length': String(form.getLengthSync())
  };
}

async function sendRequestResponse(reply: any, response: any, streamRequested: boolean) {
  const rawType = response.headers['content-type'];
  const contentType = Array.isArray(rawType) ? rawType[0] : (rawType || '');
  const shouldStream = streamRequested || contentType.includes('text/event-stream');

  if (response.statusCode < 200 || response.statusCode >= 300 || !shouldStream) {
    const text = await response.body.text();
    reply.status(response.statusCode);
    reply.header('content-type', contentType || 'application/json');
    return reply.send(text);
  }

  reply.hijack();
  reply.raw.writeHead(response.statusCode, {
    'content-type': contentType || 'text/event-stream; charset=utf-8',
    'cache-control': response.headers['cache-control'] || 'no-cache',
    'x-accel-buffering': response.headers['x-accel-buffering'] || 'no',
    connection: 'keep-alive'
  });

  response.body.pipe(reply.raw);
  response.body.on('error', () => {
    try { reply.raw.destroy(); } catch { /* ignore */ }
  });
  reply.raw.on('close', () => {
    response.body.destroy();
  });
}

async function forwardMossTranscription(
  reply: any,
  config: any,
  model: string,
  fields: Record<string, string>,
  file: UploadedFile,
  streamRequested: boolean,
  signal: AbortSignal
) {
  if (isTruthyFlag(fields.async)) {
    return asrError(reply, 400, 'async transcription is not supported yet', 'async_not_supported');
  }

  const upstreamModel = ASR_UPSTREAM_MODELS[model] ?? model;
  const form = formForFile(file, fields, upstreamModel);
  const response = await undiciRequest(upstreamUrl(config.baseUrl, config.path || MOSS_ASR_PATH), {
    method: 'POST',
    headers: formHeaders(config, form),
    body: form,
    signal,
    dispatcher: ASR_DISPATCHER
  });
  return sendRequestResponse(reply, response, streamRequested);
}

async function forwardLegacyTranscription(
  reply: any,
  config: any,
  model: string,
  fields: Record<string, string>,
  file: UploadedFile,
  streamRequested: boolean,
  signal: AbortSignal
) {
  if (file.size > LEGACY_MAX_FILE_BYTES) {
    return asrError(reply, 413, 'file too large (max 30MB)', 'file_too_large');
  }

  const upstreamModel = ASR_UPSTREAM_MODELS[model] || ASR_UPSTREAM_MODEL;
  const form = formForFile(file, fields, upstreamModel);
  const response = await undiciRequest(upstreamUrl(config.baseUrl, UPSTREAM_ASR_PATH), {
    method: 'POST',
    headers: formHeaders(config, form),
    body: form,
    signal,
    dispatcher: ASR_DISPATCHER
  });
  return sendRequestResponse(reply, response, streamRequested);
}

async function handleTranscriptionJson(
  req: FastifyRequest,
  reply: any,
  forcedModel?: string,
  allowMoss = false
) {
  const body: any = req.body && typeof req.body === 'object' ? req.body : {};
  const abort = new AbortController();
  const onClose = () => {
    if (!reply.raw.writableEnded) abort.abort();
  };
  reply.raw.on('close', onClose);

  try {
    if (isTruthyFlag(body.async)) {
      return asrError(reply, 400, 'async transcription is not supported yet', 'async_not_supported');
    }

    const sources = ['file_id', 'url', 'audio_url'].filter(
      key => typeof body[key] === 'string' && body[key].trim()
    );
    if (sources.length !== 1) {
      return asrError(reply, 400, 'exactly one of file_id, url, audio_url is required', 'invalid_input_source');
    }

    const streamRequested = isTruthyFlag(body.stream);
    const model = forcedModel || gatewayModel(req, '') || (streamRequested ? ASR_STREAM_MODEL : ASR_MODEL);

    const resolved = await resolveProvider(req, model);
    if (!resolved.ok) {
      return reply.status(resolved.status).send(resolved.body);
    }
    if (resolved.config.providerType !== 'MOSS') {
      return asrError(reply, 400, 'JSON input is only supported for MOSS transcription', 'json_input_unsupported');
    }
    if (!allowMoss) {
      return asrError(reply, 400, 'use /api/v1/moss/transcriptions for MOSS transcription', 'use_moss_endpoint');
    }

    const upstreamBody = { ...body, model: ASR_UPSTREAM_MODELS[model] ?? model };
    const response = await undiciRequest(
      upstreamUrl(resolved.config.baseUrl, resolved.config.path || MOSS_ASR_PATH),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders(resolved.config.apiKey) },
        body: JSON.stringify(upstreamBody),
        signal: abort.signal,
        dispatcher: ASR_DISPATCHER
      }
    );
    return sendRequestResponse(reply, response, streamRequested);
  } catch (err: any) {
    if (abort.signal.aborted || reply.raw.destroyed) return;
    req.log.error(err, 'ASR JSON proxy failed');
    return proxyError(reply, 502, 'ASR upstream request failed');
  } finally {
    reply.raw.off('close', onClose);
  }
}

async function handleTranscription(
  req: FastifyRequest,
  reply: any,
  forcedModel?: string,
  allowMoss = false
) {
  const contentType = String(req.headers['content-type'] || '');
  if (contentType.includes('application/json')) {
    return handleTranscriptionJson(req, reply, forcedModel, allowMoss);
  }
  if (!contentType.includes('multipart/form-data')) {
    return asrError(reply, 400, 'multipart/form-data required', 'invalid_multipart');
  }

  const abort = new AbortController();
  const onClose = () => {
    if (!reply.raw.writableEnded) abort.abort();
  };
  reply.raw.on('close', onClose);

  let input: MultipartInput;
  try {
    input = await parseMultipart(req);
  } catch (err: any) {
    reply.raw.off('close', onClose);
    if (abort.signal.aborted || reply.raw.destroyed) return;
    req.log.warn(err, 'ASR multipart parse failed');
    if (err?.code === 'FST_REQ_FILE_TOO_LARGE') {
      return asrError(reply, 413, 'file too large', 'file_too_large');
    }
    return asrError(reply, 400, 'invalid multipart body', 'invalid_multipart');
  }

  try {
    if (!input.file) {
      return asrError(reply, 400, 'file is required', 'missing_file');
    }

    const streamRequested = isTruthyFlag(input.fields.stream);
    const model = multipartModel(req, input.fields, streamRequested, forcedModel);

    const resolved = await resolveProvider(req, model);
    if (!resolved.ok) {
      return reply.status(resolved.status).send(resolved.body);
    }

    if (resolved.config.providerType === 'MOSS') {
      if (!allowMoss) {
        return asrError(reply, 400, 'use /api/v1/moss/transcriptions for MOSS transcription', 'use_moss_endpoint');
      }
      return await forwardMossTranscription(reply, resolved.config, model, input.fields, input.file, streamRequested, abort.signal);
    }
    return await forwardLegacyTranscription(reply, resolved.config, model, input.fields, input.file, streamRequested, abort.signal);
  } catch (err: any) {
    if (abort.signal.aborted || reply.raw.destroyed) return;
    req.log.error(err, 'ASR proxy failed');
    if (!reply.raw.headersSent) {
      return proxyError(reply, 502, 'ASR upstream request failed');
    }
    reply.raw.destroy();
  } finally {
    reply.raw.off('close', onClose);
    await input.cleanup();
  }
}

export async function audioRoutes(fastify: FastifyInstance) {
  // ---------- ASR: multipart 上传（支持 SSE 流式） ----------
  fastify.post('/v1/audio/transcriptions', {
    preHandler: [fastify.authenticate, fastify.rateLimit]
  }, (req, reply) => handleTranscription(req, reply));

  // ---------- ASR: MOSS 专用入口（模型固定为 moss-transcribe-diarize-pro） ----------
  fastify.post('/api/v1/moss/transcriptions', {
    preHandler: [fastify.authenticate, fastify.rateLimit]
  }, (req, reply) => handleTranscription(req, reply, MOSS_MODEL, true));

  // ---------- TTS: JSON -> wav ----------
  fastify.post('/v1/audio/speech', {
    preHandler: [fastify.authenticate, fastify.rateLimit]
  }, async (req, reply) => {
    const body: any = { ...(req.body as any) };
    const model = gatewayModel(req, TTS_MODEL);
    delete body.model;

    if (!body.input || typeof body.input !== 'string') {
      return reply.status(400).send({
        error: { message: 'input is required', type: 'invalid_request_error', code: 'missing_input' }
      });
    }

    const resolved = await resolveProvider(req, model);
    if (!resolved.ok) {
      return reply.status(resolved.status).send(resolved.body);
    }

    try {
      const response = await fetch(upstreamUrl(resolved.config.baseUrl, UPSTREAM_TTS_PATH), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders(resolved.config.apiKey) },
        body: JSON.stringify(body)
      });

      if (!response.ok) {
        return sendUpstreamText(reply, response);
      }

      const audio = Buffer.from(await response.arrayBuffer());
      reply.status(response.status);
      reply.header('content-type', response.headers.get('content-type') || 'audio/wav');
      reply.header('content-length', String(audio.length));
      return reply.send(audio);
    } catch (err: any) {
      req.log.error(err, 'TTS proxy failed');
      return proxyError(reply, 502, 'TTS upstream request failed');
    }
  });

  // ---------- TTS: 流式 PCM16 帧 ----------
  fastify.post('/v1/audio/speech/stream', {
    preHandler: [fastify.authenticate, fastify.rateLimit]
  }, async (req, reply) => {
    const body: any = { ...(req.body as any) };
    const model = gatewayModel(req, TTS_MODEL);
    delete body.model;

    if (!body.input || typeof body.input !== 'string') {
      return reply.status(400).send({
        error: { message: 'input is required', type: 'invalid_request_error', code: 'missing_input' }
      });
    }

    const resolved = await resolveProvider(req, model);
    if (!resolved.ok) {
      return reply.status(resolved.status).send(resolved.body);
    }

    try {
      const response = await fetch(upstreamUrl(resolved.config.baseUrl, UPSTREAM_TTS_STREAM_PATH), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders(resolved.config.apiKey) },
        body: JSON.stringify(body)
      });

      if (!response.ok) {
        return sendUpstreamText(reply, response);
      }
      if (!response.body) {
        return proxyError(reply, 502, 'TTS upstream returned empty stream');
      }

      reply.hijack();
      reply.raw.writeHead(200, {
        'content-type': response.headers.get('content-type') || 'application/vnd.evs.pcm16-frames',
        'x-audio-sample-rate': response.headers.get('x-audio-sample-rate') || '24000',
        'cache-control': 'no-cache',
        'transfer-encoding': 'chunked'
      });

      const stream = Readable.fromWeb(response.body as any);
      stream.pipe(reply.raw);
      stream.on('error', () => {
        try { reply.raw.destroy(); } catch { /* ignore */ }
      });
      req.raw.on('close', () => {
        stream.destroy();
        try { response.body?.cancel(); } catch { /* ignore */ }
      });
    } catch (err: any) {
      req.log.error(err, 'TTS stream proxy failed');
      if (!reply.raw.headersSent) {
        return proxyError(reply, 502, 'TTS upstream stream failed');
      }
      reply.raw.destroy();
    }
  });

  // ---------- ASR: WebSocket 实时转写 ----------
  fastify.get('/v1/audio/transcriptions/stream', { websocket: true }, (socket, req) => {
    // 同步挂载 message 监听，避免 resolveProvider 期间客户端发来的 start 帧丢失。
    const pending: Array<[any, boolean]> = [];
    let upstream: WebSocket | null = null;
    let closed = false;

    const closeClient = (code: number, reason: string) => {
      try { socket.close(code, reason); } catch { /* ignore */ }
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

      const model = gatewayModel(req, ASR_MODEL);
      const resolved = await resolveProvider(req, model);
      if (!resolved.ok) {
        closeClient(1008, `unauthorized: ${resolved.status}`);
        return;
      }
      if (closed) return;

      const wsUrl = upstreamUrl(resolved.config.baseUrl, UPSTREAM_ASR_STREAM_PATH).replace(/^http/, 'ws');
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
        if (socket.readyState === 1) {
          socket.send(data, { binary: isBinary });
        }
      });

      upstream.on('close', () => {
        clearTimeout(timer);
        closeClient(1000, 'upstream closed');
      });

      upstream.on('error', (err) => {
        clearTimeout(timer);
        req.log.warn({ err }, 'ASR upstream websocket error');
        closeClient(1011, 'upstream error');
      });
    })().catch((err) => {
      req.log.error(err, 'ASR websocket setup failed');
      closeClient(1011, 'gateway error');
    });
  });
}
