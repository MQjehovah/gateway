# MOSS 云端语音转写接入设计（moss-transcribe-diarize-pro）

日期：2026-11-14
范围：网关接入 MOSS 官方 API 的多说话人转写模型；异步任务与 MOSS-Live 实时链路后续再做。

## 一、目标

让网关用户用**网关 API Key** 调用 MOSS 官方的多说话人转写能力，MOSS 的 `MOSS_API_KEY` 只保存在网关 provider 中，不下发给客户端。

- 上游：`POST https://api.mosi.cn/v1/audio/transcriptions`
- 上游模型：`moss-transcribe-diarize-pro`
- 网关公网入口：`POST https://ai.xzrobot.com/api/v1/moss/transcriptions`（网关内部路由 `/api/v1/moss/transcriptions`）
- 通用入口 `/v1/audio/transcriptions` 不再暴露 MOSS：解析到 MOSS provider 时返回 400 `use_moss_endpoint`
- 网关模型名：`moss-transcribe-diarize-pro`（与官网一致，不套 `voice-*` 别名）

对齐官网的输入与返回：

- 输入三选一：multipart `file`、JSON `file_id`、JSON `url` / `audio_url`
- 参数透传：`diarize`、`keyterms`、`response_format`、`stream`、`webhook_url`
- 返回透传：普通 JSON（`text`）、说话人 JSON（`text` + `segments[].speaker`）、`text/plain`、SSE 事件流

## 二、非目标

- 不接 `async=true` 异步任务，也不提供 `GET /v1/audio/tasks/:taskId`（后续版本再做；本期收到 `async=true` 直接返回明确错误，避免客户端拿到无法查询的 task_id）
- 不接 `moss-live-1.0` 实时 WebSocket、不接 `/v1/realtime/interpret`
- 不接 MOSS 的 TTS、文本（nex）、图片、文件上传、音色管理
- 音频仍不按 token 计费：网关模型价格 0，不写 `UsageRecord`（与现有 `voice-asr` / `voice-asr-moss` 一致）
- 不改动现有 `voice-asr`（45 上 qwen）和 `voice-asr-moss`（34 上内网会议转写）的对外行为

## 三、总体结构

### 1. Provider

- `admin/prisma/schema.prisma` 的 `ProviderType` 增加 `MOSS`
- 管理后台「添加提供商」增加 MOSS 选项；`typeLabel` / 缩写同步；选择 MOSS 时表单路径自动填 `/v1/audio/transcriptions`
- `admin/src/routes/providers.ts`：
  - 创建 MOSS provider 时默认 `path = /v1/audio/transcriptions`，且**不**创建 `OPENAI_CHAT` protocol 行（MOSS 本期只做音频，不是 chat provider）
  - 连接测试：MOSS 使用 `GET ${baseUrl}/v1/models`，`Authorization: Bearer <key>`（已实际探测该端点存在，无 Key 时返回 403，带 Key 返回模型列表）
- `admin/src/routes/internal.ts` 的 `authTypeFor`：MOSS 走 `bearer`（当前 default 已是 bearer，补 enum 即可）
- 生产配置（管理员在后台手工创建，本设计不写死密钥）：
  - Provider：名称 `MOSS`，类型 `MOSS`，Base URL `https://api.mosi.cn`，路径 `/v1/audio/transcriptions`，API Key 填 MOSS 控制台的 Key
  - Model：名称 `moss-transcribe-diarize-pro`，价格全 0，状态 ACTIVE
  - 按需给网关 Key 授权该模型

### 2. 转写路由

`gateway/src/routes/audio.ts` 重构现有转写 handler，并注册两个入口共用同一 handler：

- `POST /v1/audio/transcriptions`（原有通用入口，只服务 `voice-asr` / `voice-asr-moss`；解析到 MOSS provider 时返回 400 `use_moss_endpoint`）
- `POST /api/v1/moss/transcriptions`（MOSS 专用公网前缀；模型固定为 `moss-transcribe-diarize-pro`，请求里可不传 `model`，传了也忽略）

处理流程：
1. 鉴权、限流保持 `authenticate + rateLimit`（不加 `quotaCheck`，音频不计费）。
2. 按 `Content-Type` 分两条输入路径，解析出「网关模型名」后统一 `resolveProvider`：
   - multipart：`req.parts({ limits: { fileSize: AUDIO_MAX_FILE_MB, files: 1, fields: 64 } })`；
     文件流式落盘到 `mkdtemp(join(tmpdir(), 'gw-asr-'))` 下的临时文件，字段收集到 map；
     这样不依赖 `model` 等字段出现在 file 之前，也不会把 512MB 读进内存。
   - JSON：直接读取 `req.body`（bodyLimit 仍是全局 64MB，JSON 只放 ID/URL，不受影响）。
3. 网关模型名优先级沿用现状：`?model=` → `X-Gateway-Model` → 表单/JSON 里的 `model`；multipart 无 model 时的默认值仍按 `stream` 选 `voice-asr-moss` / `voice-asr`。走 `/api/v1/moss/transcriptions` 时固定用 `moss-transcribe-diarize-pro`，忽略客户端传入的其他模型名。
4. `resolveProvider` 后按 provider 分派：
   - `providerType === 'MOSS'`：上游模型 = `ASR_UPSTREAM_MODELS[model] ?? model`（即原样 `moss-transcribe-diarize-pro`）；
     转发地址用 `config.baseUrl + config.path`（以 Provider 配置为准，默认 `/v1/audio/transcriptions`）。
   - 其他 provider：保持现有模型映射（`voice-asr` → `qwen3-asr-0.6b`、`voice-asr-moss` → `moss-transcribe-diarize`）、现有路径常量和现有行为。
5. multipart 转发：用 `form-data` 包把临时文件以 `createReadStream` 流式写入（不重新读入内存），保留原文件名与 MIME，`model` 改写成上游模型名，其余字段原样 append；再用 `undici.request` 发送，响应侧用 Node 流直接 pipe。
6. JSON 转发：校验 `file_id` / `url` / `audio_url` 恰好一个（否则按官网返回 400 `invalid_input_source`）；`async=true` 返回 400 `async_not_supported`；把 `model` 改成上游模型名，其余字段原样转发。
7. 响应：
   - `Content-Type: text/event-stream`（或请求 `stream=true`）→ `reply.hijack()` + 原样 pipe，沿用现有 SSE 分支（`cache-control`、`x-accel-buffering: no`）。
   - 其他 → 原样返回状态码、`Content-Type`、响应体（JSON / text/plain）。
8. 临时文件在 `finally` 中 `rm(dir, { recursive: true, force: true })`；上游 fetch 返回后即可清理（body 已上传完毕）。

### 3. 限额与超时

- 新增环境变量 `AUDIO_MAX_FILE_MB`，默认 `512`；作为 multipart 解析上限，并同步加到 `docker-compose.yml` 的 gateway 环境变量
- 解析上限对全部 ASR 模型生效，但解析完 resolve 后仍保留老模型的 30MB 逻辑上限：非 MOSS provider 超过 30MB → `413 file_too_large`，避免把 17 倍大的文件转给只适合短音频的内网服务
- 超限统一返回 `413`，错误码 `file_too_large`（不再落成笼统的 `400 invalid_multipart`）
- 复用现有 `ASR_DISPATCHER`（`headersTimeout` / `bodyTimeout` 为 0，连接超时 120s），避免长音频被 undici 5 分钟超时切断
- 落盘目录为系统临时目录，单请求最多占用 `AUDIO_MAX_FILE_MB`；并发上传会叠加磁盘占用，文档中提示

### 4. 运行时

- `gateway/Dockerfile` 从 `node:18-alpine` 升到 `node:22-alpine`（与本地开发/测试版本一致，避免运行时差异）
- 升级后需重新构建并部署 `ai-gateway-service`（45 上），不影响 admin / web 镜像

## 四、错误与兼容

- 保留现有错误：无文件 400 `missing_file`、multipart 解析失败 400 `invalid_multipart`、上游失败 502 `audio_proxy_failed`
- 新增：
  - JSON 输入源不是恰好一个 → 400 `invalid_request_error` / `invalid_input_source`
  - `async=true` → 400 `invalid_request_error` / `async_not_supported`
  - 文件超限 → 413 `file_too_large`
- 上游错误体（`error.code` / `error.message`）原样透传，不二次包装
- 现有 `voice-asr` / `voice-asr-moss` 的请求、默认模型、返回格式保持兼容；唯一行为变化是文件改为流式落盘转发、超限从 400 变 413

## 五、测试

新增 `gateway/test/audio-moss.test.ts`（本地 mock admin resolve + mock 上游，沿用 `routes.test.ts` 的注入方式）：

1. multipart 上传 → 上游收到 `model=moss-transcribe-diarize-pro`、`diarize=true`、`keyterms`、`response_format=json`，返回 `segments` 原样透传
2. multipart + `stream=true` → SSE 字节原样透传，`content-type` 保留
3. JSON `file_id` → 上游收到 JSON、`model` 已改写；`url` / `audio_url` 同理
4. JSON 同时传 `file_id` 和 `url` → 400 `invalid_input_source`
5. `async=true` → 400 `async_not_supported`
6. 非 MOSS provider 的旧路径 → 仍映射到 `qwen3-asr-0.6b` / `moss-transcribe-diarize`（回归）
7. `POST /api/v1/moss/transcriptions` 不传 `model` → 固定解析到 `moss-transcribe-diarize-pro`；传其他模型名也仍走该模型
8. 把 `AUDIO_MAX_FILE_MB` 临时设为 1，上传 2MB → 413 `file_too_large`（成功分支则验证正常）
9. 未授权 Key → 401
10. 临时目录在成功/失败后都被清理（检查 `tmpdir` 下无残留）

管理后台：`admin/test/providers.test.ts` 补充 MOSS 连接测试走 `/v1/models`，以及创建 MOSS provider 时不写 `OPENAI_CHAT` protocol（若现有测试结构不便扩展，至少覆盖类型枚举与默认路径）。

## 六、文档与部署

- 更新 `gateway/docs/audio-gateway.md`：新增「MOSS 云端转写」小节，写清公网入口 `https://ai.xzrobot.com/api/v1/moss/transcriptions`、provider/model 配置、三种输入示例、SSE 示例、本期不支持 `async`、512MB/60 分钟限制
- 生产 nginx（45 上 `ai-services.conf`，不在本仓库）：
  - 新增 `location /api/v1/` → `http://127.0.0.1:3100/api/v1/`（整个 `/api/v1` 前缀转给网关，后续 MOSS 其他接口直接加在网关路由里，不用再改 nginx），`client_max_body_size 520m`、`proxy_buffering off`、`proxy_request_buffering off`、`proxy_read_timeout 3600s`、`proxy_http_version 1.1`、`proxy_set_header Connection ""`
  - 网关本期只实现 `/api/v1/moss/transcriptions`，`/api/v1/*` 其他路径返回 404
  - 原有 `/gateway/api/v1/audio/` 与 `/v1/audio/` 的 `client_max_body_size` 也需同步放到 520m
  - 上线前确认 `/api/` 前缀没有被其他服务占用
- 重新构建 `admin`、`web`、`gateway` 三个镜像（admin schema 与 web 表单都有改动），再在重建后的 admin 容器执行 `npm run db:push` 应用 `MOSS` 枚举
- 网关镜像升 Node 22

## 七、留给实现者的决定

- 临时文件具体命名、清理时机（fetch 返回后 / 响应结束后）由实现者按可靠性选择
- 是否把 multipart 解析抽成独立 helper、是否复用现有 SSE 分支，按代码整洁度决定
- `AUDIO_MAX_FILE_MB` 的具体读取方式（是否允许小数、非法值回退 512）由实现者定
- 是否为 MOSS provider 增加 seed 脚本（当前按后台手工配置）
