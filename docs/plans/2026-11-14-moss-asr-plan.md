# MOSS 云端转写（moss-transcribe-diarize-pro）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让网关用户通过网关 Key 调用 MOSS 官方的 `moss-transcribe-diarize-pro` 多说话人转写，支持 multipart / `file_id` / `url` 输入与 SSE 透传。

**Architecture:** 在现有 `/v1/audio/transcriptions` handler 中按 `providerType` 分派：MOSS provider 走 `https://api.mosi.cn` 并原样透传参数/响应，其他 provider 保持现有内网映射。multipart 文件先流式落盘到临时目录，再用 `fs.openAsBlob` 以流式方式转发，避免 512MB 读入内存。另注册 `/api/v1/moss/transcriptions` 专用入口，固定使用 `moss-transcribe-diarize-pro`。

**Tech Stack:** Fastify 4、@fastify/multipart、undici、Node 22、Prisma、Vue 3 + Element Plus。

**Spec:** `gateway/docs/plans/2026-11-14-moss-asr-design.md`

## Global Constraints

- 网关运行时固定 Node 22（`gateway/Dockerfile` 用 `node:22-alpine`）。
- MOSS 网关模型名固定 `moss-transcribe-diarize-pro`，上游模型名相同。
- 上传解析上限 `AUDIO_MAX_FILE_MB`，默认 512；非 MOSS provider 仍限制 30MB。
- 本期不支持 `async=true`，返回 400 `async_not_supported`。
- 音频不计费：不调用 `quotaCheck`，不写 `UsageRecord`。
- 注释、日志、UI 文案用中文；标识符和 docstring 用英文。
- 网关测试用 Node 内置 test runner：`npm run test`（`tsx --test --test-concurrency=1 test/*.test.ts`）。

## Review Focus

- multipart 字段顺序：`model` / `diarize` 出现在 `file` 之后时仍必须生效（落盘方案）。
- 文件名包含路径分隔符或非 ASCII 时不能逃出临时目录、不能丢失原名。
- JSON 同时传 `file_id` 和 `url`、或一个都不传时必须 400，不能转发给上游。
- 请求失败 / 客户端中断后临时目录必须清理，不能残留 `gw-asr-*`。
- 超限上传必须 413 `file_too_large`，不能落成 400 `invalid_multipart`。

---

### Task 1: MOSS provider 的 multipart 转写与 413/清理

**Files:**
- Modify: `gateway/src/routes/audio.ts`
- Create: `gateway/test/audio-moss.test.ts`

**Interfaces:**
- Produces: `handleTranscription(req, reply, forcedModel?: string): Promise<void>`（Task 2 复用）
- Produces: `MOSS_MODEL = 'moss-transcribe-diarize-pro'`、`MOSS_ASR_PATH = '/v1/audio/transcriptions'`
- Produces: `maxUploadBytes(): number`（读 `AUDIO_MAX_FILE_MB`，非法值回退 512）

- [ ] **Step 1: 写失败测试**

创建 `gateway/test/audio-moss.test.ts`，沿用 `routes.test.ts` 的 mock 结构：

```ts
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
    lastRequest = { fields, fileBytes, filenames };
    if (fields.stream === 'true') {
      reply.header('content-type', 'text/event-stream');
      return reply.send('data: {"type":"transcript.text.delta","delta":"hi"}\n\ndata: {"type":"transcript.text.done","text":"hi"}\n\n');
    }
    return { text: 'hi', segments: [{ type: 'transcript.text.segment', id: 'seg_1', start: 0, end: 1, text: 'hi', speaker: 'S01' }] };
  });
  upstream.post('/chat/completions', async (req, reply) => {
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
    lastRequest = { fields, fileBytes, filenames };
    return { text: 'legacy' };
  });
  await upstream.listen({ port: 3986, host: '127.0.0.1' });

  gateway = await buildApp();
});

after(async () => {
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
  assert.equal(lastRequest.filenames[0], '.._.._evil.wav');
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
  const after = await tmpDirs();
  const leaked = [...after].filter(n => !before.has(n));
  assert.deepEqual(leaked, []);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd gateway && npm run test -- --test-name-pattern="MOSS multipart|voice-asr|413|临时目录"`（或直接 `npm run test`）
Expected: 新测试失败（字段未转发 / 413 未实现）。

- [ ] **Step 3: 实现 multipart 落盘与 MOSS 分派**

在 `gateway/src/routes/audio.ts` 增加：

```ts
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { openAsBlob } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const MOSS_MODEL = 'moss-transcribe-diarize-pro';
const MOSS_ASR_PATH = '/v1/audio/transcriptions';
const LEGACY_MAX_FILE_BYTES = 30 * 1024 * 1024;

function maxUploadBytes(): number {
  const mb = Number(process.env.AUDIO_MAX_FILE_MB);
  return (Number.isFinite(mb) && mb > 0 ? mb : 512) * 1024 * 1024;
}
```

实现 `handleTranscription(req, reply, forcedModel?)`：

1. `content-type` 不是 `multipart/form-data` 时，本次 Task 先返回现有行为（Task 2 再补 JSON）。
2. `mkdtemp(join(tmpdir(), 'gw-asr-'))`，用 `req.parts({ limits: { fileSize: maxUploadBytes(), files: 1, fields: 64 } })` 遍历；
   文件用 `pipeline(part.file, createWriteStream(path))` 落盘，文件名用 `part.filename?.replace(/[\\/]/g, '_') || 'audio.wav'`，再 `stat` 得到大小；字段收集到 `fields`。
3. 捕获 multipart 错误：`err.code === 'FST_REQ_FILE_TOO_LARGE'` → `413 file_too_large`；其他 → 现有 `400 invalid_multipart`；`finally` 里 `rm(dir, { recursive: true, force: true })`。
4. 模型：`forcedModel || query.model || x-gateway-model || fields.model || (stream ? 'voice-asr-moss' : 'voice-asr')`。
5. `resolveProvider` 后：
   - `providerType === 'MOSS'`：`FormData` 里 append `model=MOSS_MODEL`，其余字段（除 `model`/`file`）原样 append；文件用 `await openAsBlob(path, { type: mimetype })` + 原文件名。
   - 其他：文件超过 30MB → `413 file_too_large`；沿用 `ASR_UPSTREAM_MODELS[model] || ASR_UPSTREAM_MODEL` 和 `UPSTREAM_ASR_PATH`。
6. fetch 用现有 `ASR_DISPATCHER`、`authHeaders`；SSE / `streamRequested` 时沿用现有 hijack + pipe 分支，否则 `sendUpstreamText`。
7. `finally` 清理临时目录（fetch 返回后即可清理，此时请求体已上传完）。

保留现有 `audioRoutes` 里的 TTS、TTS 流式、ASR WebSocket 路由不动。

- [ ] **Step 4: 运行测试确认通过**

Run: `cd gateway && npm run test`
Expected: 全部 PASS，无 `gw-asr-*` 残留。

- [ ] **Step 5: 提交**

```bash
git add gateway/src/routes/audio.ts gateway/test/audio-moss.test.ts
git commit -m "feat(gateway): 接入 MOSS 多说话人转写（multipart）"
```

---

### Task 2: JSON 输入、async 拒绝与 `/api/v1/moss/transcriptions` 入口

**Files:**
- Modify: `gateway/src/routes/audio.ts`
- Modify: `gateway/test/audio-moss.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `handleTranscription`、`MOSS_MODEL`、`MOSS_ASR_PATH`
- Produces: 路由 `POST /api/v1/moss/transcriptions`（固定 `forcedModel = MOSS_MODEL`）

- [ ] **Step 1: 写失败测试**

在 `audio-moss.test.ts` 追加：

```ts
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
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd gateway && npm run test`
Expected: 新增 JSON / 专用入口测试失败（当前返回 400 invalid_multipart 或 404）。

- [ ] **Step 3: 实现 JSON 分支与专用路由**

- `handleTranscription` 开头按 `content-type` 分支：`application/json` 时读 `req.body`，不走 multipart。
- JSON 分支：`async === true` → 400 `async_not_supported`；`['file_id','url','audio_url'].filter(k => body[k])` 必须恰好 1 个，否则 400 `invalid_input_source`；解析出的 gateway model 优先级同 multipart；MOSS 时 `body.model = MOSS_MODEL` 后 JSON 转发（`Content-Type: application/json`）。
- 非 MOSS 的 JSON 请求返回 400 `invalid_request_error` / `json_input_unsupported`（本期只有 MOSS 支持 JSON）。
- 在 `audioRoutes` 里注册：

```ts
fastify.post('/api/v1/moss/transcriptions', {
  preHandler: [fastify.authenticate, fastify.rateLimit]
}, (req, reply) => handleTranscription(req, reply, MOSS_MODEL));
```

- [ ] **Step 4: 运行测试确认通过**

Run: `cd gateway && npm run test`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add gateway/src/routes/audio.ts gateway/test/audio-moss.test.ts
git commit -m "feat(gateway): 支持 MOSS 转写 JSON 输入与 /api/v1/moss 入口"
```

---

### Task 3: 管理后台 MOSS provider、Web 表单与 Node 22 运行时

**Files:**
- Modify: `admin/prisma/schema.prisma`
- Modify: `admin/src/protocols.ts`
- Modify: `admin/src/routes/providers.ts`
- Modify: `admin/src/routes/internal.ts`
- Modify: `admin/test/protocols.test.ts`
- Modify: `web/src/views/Providers.vue`
- Modify: `gateway/Dockerfile`
- Modify: `docker-compose.yml`
- Modify: `.env.example`

**Interfaces:**
- Produces: `defaultProviderPath(type: string): string`（MOSS → `/v1/audio/transcriptions`，其他 → `/chat/completions`）
- Produces: `createsOpenAiChatProtocol(type: string): boolean`（MOSS → false）
- Consumes: 网关按 `providerType === 'MOSS'` 分派（Task 1）

- [ ] **Step 1: 写失败测试**

在 `admin/test/protocols.test.ts` 追加（并把文件顶部已有的 `effectiveProtocolPath` import 合并为一行）：

```ts
import { effectiveProtocolPath, defaultProviderPath, createsOpenAiChatProtocol } from '../src/protocols.js';

test('MOSS provider 默认走转写路径且不创建 chat protocol', () => {
  assert.equal(defaultProviderPath('MOSS'), '/v1/audio/transcriptions');
  assert.equal(createsOpenAiChatProtocol('MOSS'), false);
  assert.equal(defaultProviderPath('OPENAI'), '/chat/completions');
  assert.equal(createsOpenAiChatProtocol('OPENAI'), true);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd admin && npm run test`
Expected: 导入失败 / 函数未定义。

- [ ] **Step 3: 实现后台与运行时**

- `schema.prisma` 的 `ProviderType` 增加 `MOSS`；运行 `npm run db:generate`。
- `admin/src/protocols.ts` 增加上述两个导出函数。
- `admin/src/routes/providers.ts`：
  - `testProviderConnection` 增加 `case 'MOSS'`：`GET ${base}/v1/models`，Bearer。
  - `CreateProviderBody.type` 增加 `'MOSS'`。
  - 创建时用 `defaultProviderPath(type)` 作为默认 path；`createsOpenAiChatProtocol(type)` 为 true 才 `upsert` `OPENAI_CHAT` protocol。
- `admin/src/routes/internal.ts`：`authTypeFor` 增加 `case 'MOSS': return 'bearer'`（与 default 等价，显式化）。
- `web/src/views/Providers.vue`：
  - 类型筛选和新增对话框都加 `<el-option label="MOSS" value="MOSS" />`
  - `typeLabel` 加 `MOSS: 'MOSS'`，`pAbbr` 加 `MOSS: 'MS'`
  - 类型下拉加 `@change="onTypeChange"`，函数：`form.value.path = t === 'MOSS' ? '/v1/audio/transcriptions' : '/chat/completions'`
- `gateway/Dockerfile`：`FROM node:18-alpine` → `FROM node:22-alpine`。
- `docker-compose.yml` gateway 环境变量增加 `- AUDIO_MAX_FILE_MB=${AUDIO_MAX_FILE_MB:-512}`。
- `.env.example` 增加 `AUDIO_MAX_FILE_MB=512`（附中文注释说明仅影响音频上传）。

- [ ] **Step 4: 运行检查**

Run:
```bash
cd admin && npm run test && npm run build
cd ../gateway && npm run build
cd ../web && npm run build
```
Expected: 测试与构建全部通过。

- [ ] **Step 5: 提交**

```bash
git add admin/prisma/schema.prisma admin/src/protocols.ts admin/src/routes/providers.ts admin/src/routes/internal.ts admin/test/protocols.test.ts web/src/views/Providers.vue gateway/Dockerfile docker-compose.yml .env.example
git commit -m "feat(gateway): 新增 MOSS provider 类型与 Node 22 运行时"
```

---

### Task 4: 文档与部署说明

**Files:**
- Modify: `gateway/docs/audio-gateway.md`
- Modify: `gateway/docs/plans/2026-11-14-moss-asr-design.md`（仅当实现与设计有差异时）

**Interfaces:**
- Consumes: Task 1–3 的最终路由与配置

- [ ] **Step 1: 更新文档**

在 `audio-gateway.md` 增加「MOSS 云端转写」小节：

- 入口：`POST https://ai.xzrobot.com/api/v1/moss/transcriptions`，也可用 `/gateway/api/v1/audio/transcriptions?model=moss-transcribe-diarize-pro`
- 后台配置：Provider 类型 MOSS、Base URL `https://api.mosi.cn`、路径 `/v1/audio/transcriptions`；模型 `moss-transcribe-diarize-pro`，价格 0
- 三种输入示例（multipart、`file_id`、`url`），SSE 示例，`diarize` / `keyterms` / `response_format`
- 限制：单文件 512MB（`AUDIO_MAX_FILE_MB`）、60 分钟；本期不支持 `async=true`
- nginx 片段：`location /api/v1/` → `http://127.0.0.1:3100/api/v1/`，`client_max_body_size 512m`、`proxy_request_buffering off`、`proxy_buffering off`、`proxy_read_timeout 3600s`
- 部署：`admin` 执行 `npm run db:push`；网关镜像 Node 22 重新构建

- [ ] **Step 2: 自查文档**

Run: `git diff --check`
Expected: 无空白错误；文档中的路径、模型名、端口与实现一致。

- [ ] **Step 3: 提交**

```bash
git add gateway/docs/audio-gateway.md gateway/docs/plans/2026-11-14-moss-asr-design.md
git commit -m "docs(gateway): 补充 MOSS 云端转写接入说明"
```
