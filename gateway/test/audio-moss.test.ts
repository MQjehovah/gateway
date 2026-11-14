import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { buildApp } from '../src/app.js';

const MOSS_CONFIG = {
  model: 'moss-transcribe-diarize-pro', providerType: 'MOSS',
  baseUrl: 'http://127.0.0.1:3986', path: '/v1/audio/transcriptions',
  pricing: { inputPrice: 0, outputPrice: 0, cachePrice: 0 },
  providerId: 10, authType: 'bearer', apiKey: 'sk-moss'
};
const LEGACY_CONFIG = {
  model: 'voice-asr', providerType: 'OPENAI',
  baseUrl: 'http://127.0.0.1:3986', path: '/chat/completions',
  protocols: [{ protocol: 'OPENAI_CHAT', path: '/chat/completions' }],
  pricing: { inputPrice: 0, outputPrice: 0, cachePrice: 0 },
  providerId: 11, authType: 'bearer', apiKey: 'sk-voice'
};
const MOSS_LITE_CONFIG = {
  ...MOSS_CONFIG, model: 'moss-transcribe-diarize-lite'
};
const MOSS_HANG_CONFIG = {
  ...MOSS_CONFIG, model: 'moss-transcribe-hang', path: '/v1/audio/hang'
};
const MOSS_FAIL_CONFIG = {
  ...MOSS_CONFIG, model: 'moss-transcribe-fail', path: '/v1/audio/fail'
};

let gateway: Fastify.FastifyInstance;
let admin: Fastify.FastifyInstance;
let upstream: Fastify.FastifyInstance;
let lastRequest: any = null;

function multipartBody(parts: Array<{ name: string; value?: string; filename?: string; contentType?: string; data?: Buffer }>) {
  const boundary = '----gw-test-boundary';
  const chunks: Buffer[] = [];
  for (const p of parts) {
    if (p.filename) {
      chunks.push(Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\n` +
        `Content-Type: ${p.contentType || 'application/octet-stream'}\r\n\r\n`
      ));
      chunks.push(p.data ?? Buffer.alloc(0));
      chunks.push(Buffer.from('\r\n'));
    } else {
      chunks.push(Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"\r\n\r\n${p.value}\r\n`
      ));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function tmpDirs() {
  return new Set((await readdir(tmpdir())).filter(n => n.startsWith('gw-asr-')));
}

function gatewayUrl(path: string): string {
  const address = gateway.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return `http://127.0.0.1:${port}${path}`;
}

before(async () => {
  process.env.INTERNAL_SECRET = 'test-secret';
  process.env.ADMIN_API_URL = 'http://127.0.0.1:3985';

  admin = Fastify();
  admin.post('/internal/keys/verify', async (req, reply) => {
    const { apiKey } = req.body as any;
    if (apiKey === 'bad-key') return reply.status(401).send({ error: 'Invalid key' });
    return { keyId: 1, userId: 1, rateLimit: 1000, dailyQuota: 0, monthlyQuota: 0, userBalance: 100, todayTokens: 0, monthTokens: 0 };
  });
  admin.post('/internal/models/resolve', async (req, reply) => {
    const { model } = req.body as any;
    if (model === 'moss-transcribe-diarize-pro') return MOSS_CONFIG;
    if (model === 'moss-transcribe-diarize-lite') return MOSS_LITE_CONFIG;
    if (model === 'moss-transcribe-hang') return MOSS_HANG_CONFIG;
    if (model === 'moss-transcribe-fail') return MOSS_FAIL_CONFIG;
    if (model === 'voice-asr') return LEGACY_CONFIG;
    return reply.status(404).send({ error: `Model not found: ${model}` });
  });
  await admin.listen({ port: 3985, host: '127.0.0.1' });

  upstream = Fastify();
  await upstream.register(multipart);
  upstream.post('/v1/audio/transcriptions', async (req, reply) => {
    if (String(req.headers['content-type'] || '').includes('application/json')) {
      lastRequest = { json: req.body };
      return { text: 'hi', segments: [{ type: 'transcript.text.segment', id: 'seg_1', start: 0, end: 1, text: 'hi', speaker: 'S01' }] };
    }
    const fields: Record<string, string> = {};
    let fileBytes = 0;
    const filenames: string[] = [];
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        filenames.push(part.filename);
        for await (const chunk of part.file) fileBytes += (chunk as Buffer).length;
      } else {
        fields[part.fieldname] = String(part.value ?? '');
      }
    }
    lastRequest = { fields, fileBytes, filenames, contentLength: req.headers['content-length'] };
    if (fields.stream === 'true') {
      reply.header('content-type', 'text/event-stream');
      return reply.send('data: {"type":"transcript.text.delta","delta":"hi"}\n\ndata: {"type":"transcript.text.done","text":"hi"}\n\n');
    }
    if (fields.model === 'moss-transcribe-diarize-pro') {
      return { text: 'hi', segments: [{ type: 'transcript.text.segment', id: 'seg_1', start: 0, end: 1, text: 'hi', speaker: 'S01' }] };
    }
    return { text: 'legacy' };
  });
  upstream.post('/v1/audio/hang', async (req) => {
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 2000);
      req.raw.on('close', () => { clearTimeout(timer); resolve(); });
    });
    return { text: 'late' };
  });
  upstream.post('/v1/audio/fail', async (_req, reply) => {
    return reply.status(502).send({ error: { message: 'upstream exploded', code: 'upstream_error' } });
  });
  await upstream.listen({ port: 3986, host: '127.0.0.1' });

  gateway = await buildApp();
  await gateway.listen({ port: 0, host: '127.0.0.1' });
});

after(async () => {
  gateway.server.closeAllConnections?.();
  upstream.server.closeAllConnections?.();
  await gateway.close();
  await admin.close();
  await upstream.close();
});

test('MOSS multipart: 字段在 file 之后也能转发，返回 segments', async () => {
  lastRequest = null;
  const { body, contentType } = multipartBody([
    { name: 'file', filename: 'meeting.wav', contentType: 'audio/wav', data: Buffer.alloc(1024, 7) },
    { name: 'model', value: 'moss-transcribe-diarize-pro' },
    { name: 'diarize', value: 'true' },
    { name: 'keyterms', value: '["MOSS","SGLang"]' },
    { name: 'response_format', value: 'json' }
  ]);
  const res = await gateway.inject({
    method: 'POST', url: '/v1/audio/transcriptions',
    headers: { authorization: 'Bearer test-key', 'content-type': contentType },
    payload: body
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().segments[0].speaker, 'S01');
  assert.equal(lastRequest.fields.model, 'moss-transcribe-diarize-pro');
  assert.equal(lastRequest.fields.diarize, 'true');
  assert.equal(lastRequest.fields.keyterms, '["MOSS","SGLang"]');
  assert.equal(lastRequest.fields.response_format, 'json');
  assert.equal(lastRequest.fileBytes, 1024);
  assert.ok(Number(lastRequest.contentLength) > 1024, 'upstream must receive content-length');
});

test('stream=true 时 SSE 事件原样透传', async () => {
  const { body, contentType } = multipartBody([
    { name: 'model', value: 'moss-transcribe-diarize-pro' },
    { name: 'stream', value: 'true' },
    { name: 'file', filename: 'm.wav', contentType: 'audio/wav', data: Buffer.alloc(32, 5) }
  ]);
  const res = await gateway.inject({
    method: 'POST', url: '/v1/audio/transcriptions',
    headers: { authorization: 'Bearer test-key', 'content-type': contentType },
    payload: body
  });
  assert.equal(res.statusCode, 200);
  assert.ok(res.headers['content-type']?.toString().includes('text/event-stream'));
  assert.ok(res.body.includes('transcript.text.done'));
});

test('文件名中的路径分隔符被替换，不逃出临时目录', async () => {
  lastRequest = null;
  const { body, contentType } = multipartBody([
    { name: 'model', value: 'moss-transcribe-diarize-pro' },
    { name: 'file', filename: '..\\..\\evil.wav', contentType: 'audio/wav', data: Buffer.alloc(8, 1) }
  ]);
  const res = await gateway.inject({
    method: 'POST', url: '/v1/audio/transcriptions',
    headers: { authorization: 'Bearer test-key', 'content-type': contentType },
    payload: body
  });
  assert.equal(res.statusCode, 200);
  assert.ok(!/[\\/]/.test(lastRequest.filenames[0]), 'filename must not contain path separators');
  assert.equal(lastRequest.fileBytes, 8);
});

test('旧 voice-asr 仍映射到 qwen3-asr-0.6b', async () => {
  lastRequest = null;
  const { body, contentType } = multipartBody([
    { name: 'model', value: 'voice-asr' },
    { name: 'file', filename: 'short.wav', contentType: 'audio/wav', data: Buffer.alloc(16, 1) }
  ]);
  const res = await gateway.inject({
    method: 'POST', url: '/v1/audio/transcriptions',
    headers: { authorization: 'Bearer test-key', 'content-type': contentType },
    payload: body
  });
  assert.equal(res.statusCode, 200);
  assert.equal(lastRequest.fields.model, 'qwen3-asr-0.6b');
});

test('超过 AUDIO_MAX_FILE_MB 返回 413 file_too_large', async () => {
  const previous = process.env.AUDIO_MAX_FILE_MB;
  const before = await tmpDirs();
  process.env.AUDIO_MAX_FILE_MB = '1';
  try {
    const { body, contentType } = multipartBody([
      { name: 'model', value: 'moss-transcribe-diarize-pro' },
      { name: 'file', filename: 'big.wav', contentType: 'audio/wav', data: Buffer.alloc(2 * 1024 * 1024, 3) }
    ]);
    const res = await gateway.inject({
      method: 'POST', url: '/v1/audio/transcriptions',
      headers: { authorization: 'Bearer test-key', 'content-type': contentType },
      payload: body
    });
    assert.equal(res.statusCode, 413);
    assert.equal(res.json().error.code, 'file_too_large');
    const after = await tmpDirs();
    assert.deepEqual([...after].filter(n => !before.has(n)), []);
  } finally {
    if (previous === undefined) delete process.env.AUDIO_MAX_FILE_MB;
    else process.env.AUDIO_MAX_FILE_MB = previous;
  }
});

test('上传成功后不残留临时目录', async () => {
  const before = await tmpDirs();
  const { body, contentType } = multipartBody([
    { name: 'model', value: 'moss-transcribe-diarize-pro' },
    { name: 'file', filename: 'a.wav', contentType: 'audio/wav', data: Buffer.alloc(32, 1) }
  ]);
  const res = await gateway.inject({
    method: 'POST', url: '/v1/audio/transcriptions',
    headers: { authorization: 'Bearer test-key', 'content-type': contentType },
    payload: body
  });
  assert.equal(res.statusCode, 200);
  let leaked: string[] = [];
  for (let i = 0; i < 20; i++) {
    const after = await tmpDirs();
    leaked = [...after].filter(n => !before.has(n));
    if (leaked.length === 0) break;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.deepEqual(leaked, []);
});

test('JSON file_id 透传并改写 model', async () => {
  lastRequest = null;
  const res = await gateway.inject({
    method: 'POST', url: '/v1/audio/transcriptions',
    headers: { authorization: 'Bearer test-key' },
    payload: { model: 'moss-transcribe-diarize-pro', file_id: 'f_123', diarize: true, response_format: 'json' }
  });
  assert.equal(res.statusCode, 200);
  assert.equal(lastRequest.json.model, 'moss-transcribe-diarize-pro');
  assert.equal(lastRequest.json.file_id, 'f_123');
  assert.equal(lastRequest.json.diarize, true);
});

test('JSON 同时传 file_id 和 url 返回 400 invalid_input_source', async () => {
  const res = await gateway.inject({
    method: 'POST', url: '/v1/audio/transcriptions',
    headers: { authorization: 'Bearer test-key' },
    payload: { model: 'moss-transcribe-diarize-pro', file_id: 'f_123', url: 'https://example.com/a.wav' }
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'invalid_input_source');
});

test('async=true 返回 400 async_not_supported', async () => {
  const res = await gateway.inject({
    method: 'POST', url: '/v1/audio/transcriptions',
    headers: { authorization: 'Bearer test-key' },
    payload: { model: 'moss-transcribe-diarize-pro', file_id: 'f_123', async: true }
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'async_not_supported');
});

test('/api/v1/moss/transcriptions 不传 model 也固定走 pro', async () => {
  lastRequest = null;
  const res = await gateway.inject({
    method: 'POST', url: '/api/v1/moss/transcriptions',
    headers: { authorization: 'Bearer test-key' },
    payload: { file_id: 'f_456' }
  });
  assert.equal(res.statusCode, 200);
  assert.equal(lastRequest.json.model, 'moss-transcribe-diarize-pro');
});

test('/api/v1/moss/transcriptions 的 multipart 也不需要 model', async () => {
  lastRequest = null;
  const { body, contentType } = multipartBody([
    { name: 'file', filename: 'm.wav', contentType: 'audio/wav', data: Buffer.alloc(64, 2) },
    { name: 'diarize', value: 'true' }
  ]);
  const res = await gateway.inject({
    method: 'POST', url: '/api/v1/moss/transcriptions',
    headers: { authorization: 'Bearer test-key', 'content-type': contentType },
    payload: body
  });
  assert.equal(res.statusCode, 200);
  assert.equal(lastRequest.fields.model, 'moss-transcribe-diarize-pro');
});

test('通用入口的第二个 MOSS 模型不会被硬编码成 pro', async () => {
  lastRequest = null;
  const { body, contentType } = multipartBody([
    { name: 'model', value: 'moss-transcribe-diarize-lite' },
    { name: 'file', filename: 'm.wav', contentType: 'audio/wav', data: Buffer.alloc(16, 2) }
  ]);
  const res = await gateway.inject({
    method: 'POST', url: '/v1/audio/transcriptions',
    headers: { authorization: 'Bearer test-key', 'content-type': contentType },
    payload: body
  });
  assert.equal(res.statusCode, 200);
  assert.equal(lastRequest.fields.model, 'moss-transcribe-diarize-lite');
});

test('multipart async=true 返回 400 async_not_supported', async () => {
  const { body, contentType } = multipartBody([
    { name: 'model', value: 'moss-transcribe-diarize-pro' },
    { name: 'async', value: 'true' },
    { name: 'file', filename: 'm.wav', contentType: 'audio/wav', data: Buffer.alloc(16, 2) }
  ]);
  const res = await gateway.inject({
    method: 'POST', url: '/v1/audio/transcriptions',
    headers: { authorization: 'Bearer test-key', 'content-type': contentType },
    payload: body
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'async_not_supported');
});

test('JSON 不传任何输入源返回 400 invalid_input_source', async () => {
  const res = await gateway.inject({
    method: 'POST', url: '/v1/audio/transcriptions',
    headers: { authorization: 'Bearer test-key' },
    payload: { model: 'moss-transcribe-diarize-pro' }
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'invalid_input_source');
});

test('JSON url 和 audio_url 均可透传', async () => {
  for (const field of ['url', 'audio_url']) {
    lastRequest = null;
    const res = await gateway.inject({
      method: 'POST', url: '/v1/audio/transcriptions',
      headers: { authorization: 'Bearer test-key' },
      payload: { model: 'moss-transcribe-diarize-pro', [field]: 'https://example.com/a.wav' }
    });
    assert.equal(res.statusCode, 200);
    assert.equal(lastRequest.json[field], 'https://example.com/a.wav');
  }
});

test('未授权 Key 返回 401', async () => {
  const res = await gateway.inject({
    method: 'POST', url: '/api/v1/moss/transcriptions',
    payload: { file_id: 'f_1' }
  });
  assert.equal(res.statusCode, 401);
});

test('旧 voice-asr 超过 30MB 仍返回 413', async () => {
  const { body, contentType } = multipartBody([
    { name: 'model', value: 'voice-asr' },
    { name: 'file', filename: 'big.wav', contentType: 'audio/wav', data: Buffer.alloc(31 * 1024 * 1024, 1) }
  ]);
  const res = await gateway.inject({
    method: 'POST', url: '/v1/audio/transcriptions',
    headers: { authorization: 'Bearer test-key', 'content-type': contentType },
    payload: body
  });
  assert.equal(res.statusCode, 413);
  assert.equal(res.json().error.code, 'file_too_large');
});

test('非 ASCII 文件名保留原始 basename', async () => {
  lastRequest = null;
  const { body, contentType } = multipartBody([
    { name: 'model', value: 'moss-transcribe-diarize-pro' },
    { name: 'file', filename: '会议 录音.wav', contentType: 'audio/wav', data: Buffer.alloc(8, 1) }
  ]);
  const res = await gateway.inject({
    method: 'POST', url: '/v1/audio/transcriptions',
    headers: { authorization: 'Bearer test-key', 'content-type': contentType },
    payload: body
  });
  assert.equal(res.statusCode, 200);
  assert.equal(lastRequest.filenames[0], '会议 录音.wav');
});

test('上游失败后不残留临时目录', async () => {
  const before = await tmpDirs();
  const { body, contentType } = multipartBody([
    { name: 'model', value: 'moss-transcribe-fail' },
    { name: 'file', filename: 'f.wav', contentType: 'audio/wav', data: Buffer.alloc(64, 1) }
  ]);
  const res = await gateway.inject({
    method: 'POST', url: '/v1/audio/transcriptions',
    headers: { authorization: 'Bearer test-key', 'content-type': contentType },
    payload: body
  });
  assert.equal(res.statusCode, 502);
  let leaked: string[] = [];
  for (let i = 0; i < 20; i++) {
    const after = await tmpDirs();
    leaked = [...after].filter(n => !before.has(n));
    if (leaked.length === 0) break;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.deepEqual(leaked, []);
});

test('客户端中断且上游挂起时清理临时目录', async () => {
  const before = await tmpDirs();
  const { body, contentType } = multipartBody([
    { name: 'model', value: 'moss-transcribe-hang' },
    { name: 'file', filename: 'hang.wav', contentType: 'audio/wav', data: Buffer.alloc(1024, 1) }
  ]);
  const controller = new AbortController();
  const pending = fetch(gatewayUrl('/v1/audio/transcriptions'), {
    method: 'POST',
    headers: { authorization: 'Bearer test-key', 'content-type': contentType },
    body,
    signal: controller.signal
  }).catch(() => null);

  await new Promise(r => setTimeout(r, 150));
  controller.abort();
  await pending;

  let leaked: string[] = [];
  for (let i = 0; i < 30; i++) {
    const after = await tmpDirs();
    leaked = [...after].filter(n => !before.has(n));
    if (leaked.length === 0) break;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.deepEqual(leaked, []);
});
