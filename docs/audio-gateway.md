# 语音网关（ASR / TTS）接入

网关把 45 上的语音服务（`http://192.168.31.45:19811`）统一到 LLM 网关的鉴权与入口下。客户端只使用**网关 API Key**，语音服务的 `VOICE_API_KEY` 只保存在网关的 `Voice` provider 里，不下发。

## 入口

| 能力 | 公网入口 | 内网入口（45 本机/容器） |
|---|---|---|
| ASR（multipart） | `POST https://ai.rosiwit.com/gateway/api/v1/audio/transcriptions` | `POST http://192.168.31.45:3100/v1/audio/transcriptions` |
| TTS（wav） | `POST https://ai.rosiwit.com/gateway/api/v1/audio/speech` | `POST http://192.168.31.45:3100/v1/audio/speech` |
| TTS 流式（PCM16 帧） | `POST https://ai.rosiwit.com/gateway/api/v1/audio/speech/stream` | `POST http://192.168.31.45:3100/v1/audio/speech/stream` |
| ASR 实时（WS） | `wss://ai.xzrobot.com/gateway/api/v1/audio/transcriptions/stream` | `ws://192.168.31.45:3100/v1/audio/transcriptions/stream` 或 `wss://192.168.31.45/gateway/api/v1/audio/transcriptions/stream` |
| MOSS 云端转写 | `POST https://ai.xzrobot.com/api/v1/moss/transcriptions` | `POST http://192.168.31.45:3100/api/v1/moss/transcriptions` |
| MOSS-Live 实时对话 | `wss://ai.xzrobot.com/api/v1/moss/realtime` | `ws://192.168.31.45:3100/api/v1/moss/realtime` |

根路径 `/v1/audio/*` 也做了同样的反代（`https://ai.rosiwit.com/v1/audio/...`），方便 OpenAI SDK 兼容客户端。

## 鉴权

```http
Authorization: Bearer <网关 API Key>
```

- 网关 Key 与现有 chat/embeddings 共用，受 `rateLimit` 限制；音频不按 token 计费，暂不写 token 用量。
- 浏览器 WebSocket 不能带自定义头，可用 `?api_key=<网关 Key>` 或 `?token=<网关 Key>`。

## 模型名

| 网关模型 | 上游 | 场景 |
|---|---|---|
| `voice-asr` | `qwen3-asr-0.6b` | 短音频、非流式 |
| `voice-asr-moss` | `moss-transcribe-diarize` | 会议转写、长音频、SSE 流式 |
| `moss-transcribe-diarize-pro` | `moss-transcribe-diarize-pro`（MOSS 云端） | 多说话人转写、热词、SSE |
| `voice-tts` | Qwen3-TTS CustomVoice（`voice: default`） | 语音合成 |

ASR 可以省略 `model`：

- 非流式请求默认 `voice-asr`；
- 带 `stream=true` 的请求默认 `voice-asr-moss`；
- 也可以用 `?model=voice-asr` / `?model=voice-asr-moss` 显式指定。

网关会把表单里的 `model` 改写成对应上游模型名再转发。TTS 请求体里的 `model` 会被网关移除（默认 `voice-tts`）。

## 示例

短音频 ASR：

```bash
curl -H "Authorization: Bearer $GATEWAY_KEY" \
  -F file=@sample.wav \
  -F model=voice-asr \
  https://ai.rosiwit.com/gateway/api/v1/audio/transcriptions
```

会议转写（SSE 流式，长音频）：

```bash
curl -N \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -F file=@meeting.wav \
  -F stream=true \
  -F max_new_tokens=65536 \
  https://ai.xzrobot.com/gateway/api/v1/audio/transcriptions
```

响应为 `text/event-stream`：

```text
event: transcript.text.delta
data: {"type":"transcript.text.delta","delta":"..."}

event: transcript.text.done
data: {"type":"transcript.text.done","text":"...","model":"moss-transcribe-diarize","usage":{...}}
```

也可以显式指定模型：

```bash
-F model=voice-asr-moss
```

TTS：

```bash
curl -H "Authorization: Bearer $GATEWAY_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"input":"你好，我是零号员工。","voice":"default"}' \
  -o reply.wav \
  https://ai.rosiwit.com/gateway/api/v1/audio/speech
```

TTS 流式：响应 `Content-Type: application/vnd.evs.pcm16-frames`，采样率见 `X-Audio-Sample-Rate`；帧格式为 1 字节标签 + 4 字节大端长度 + 负载，`A` 音频、`E` 结束、`X` 错误。

ASR 实时（内网）：

```text
ws://192.168.31.45:3100/v1/audio/transcriptions/stream?model=voice-asr&api_key=<网关 Key>
```

发送 `{"type":"start","version":1,"language":"auto","model":null}`，收到 `started` 后发 16k 单声道 PCM16 小端二进制帧，结束时发 `{"type":"end"}`。

## 公网 WebSocket

两个域名的公网链路不同：

- `ai.xzrobot.com`：公网 DNS → `36.154.118.170`，直接回源到 45 的 nginx（`*.xzrobot.com` 证书），**WebSocket 正常**。
- `ai.rosiwit.com`：公网 DNS → `118.31.13.249`，先到一台前置 nginx（`Server: nginx/1.30.6`，`*.rosiwit.com` 证书），该前置代理不转发 WebSocket，升级请求返回 404；HTTP 的 ASR/TTS 正常。

所以实时 ASR 请使用 `ai.xzrobot.com`：

```text
wss://ai.xzrobot.com/gateway/api/v1/audio/transcriptions/stream?model=voice-asr&api_key=<网关 Key>
```

如果必须在 `ai.rosiwit.com` 上使用 WS，需要改 `118.31.13.249` 前置 nginx（增加 `Upgrade`/`Connection` 转发），或新增一个直连 `36.154.118.170` 的子域名（需要匹配的 `*.rosiwit.com` 证书）。

## MOSS 云端转写（moss-transcribe-diarize-pro）

网关把 MOSS 官方 API 的多说话人转写收口到自己的 Key 下，上游 Key 保存在 `MOSS` provider 里。

### 后台配置

- Provider：类型 `MOSS`，Base URL `https://api.mosi.cn`，路径 `/v1/audio/transcriptions`
- Model：`moss-transcribe-diarize-pro`，价格全 0（音频不计费）
- 给需要的网关 Key 授权该模型

创建 MOSS provider 时后台默认不写 `OPENAI_CHAT` protocol，路径默认填 `/v1/audio/transcriptions`。

### 入口

`POST https://ai.xzrobot.com/api/v1/moss/transcriptions`

MOSS 转写只通过这个入口提供，模型固定为 `moss-transcribe-diarize-pro`，请求里不需要 `model`。通用入口 `/gateway/api/v1/audio/transcriptions` 解析到 MOSS provider 时会返回 `400 use_moss_endpoint`，避免同一能力出现两个地址。两种入口都使用 `Authorization: Bearer <网关 API Key>`，共享限流。

### 输入方式

multipart 本地文件：

```bash
curl -X POST "https://ai.xzrobot.com/api/v1/moss/transcriptions" \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -F file=@meeting.mp3 \
  -F diarize=true \
  -F response_format=json
```

JSON `file_id`（先通过 MOSS `/v1/files` 上传）：

```bash
curl -X POST "https://ai.xzrobot.com/api/v1/moss/transcriptions" \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"file_id":"<file_id>","diarize":true,"response_format":"json"}'
```

JSON 公网 URL（`url` / `audio_url` 二选一）：

```bash
curl -X POST "https://ai.xzrobot.com/api/v1/moss/transcriptions" \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/meeting.mp3","diarize":true}'
```

`diarize`、`keyterms`（JSON 数组字符串）、`response_format`、`stream` 原样透传。返回的 `text`、`segments[].speaker`、SSE 事件与 MOSS 官网一致。

SSE 流式：

```bash
curl -N -X POST "https://ai.xzrobot.com/api/v1/moss/transcriptions" \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -F file=@meeting.mp3 \
  -F diarize=true \
  -F stream=true \
  -F response_format=verbose_json
```

### 限制与错误

- 单文件最大 512MB（`AUDIO_MAX_FILE_MB` 可调），MOSS 侧最长 60 分钟
- 超过上限返回 `413 file_too_large`
- JSON 输入必须且只能传 `file_id` / `url` / `audio_url` 之一，否则 `400 invalid_input_source`
- 本期不支持 `async=true`，返回 `400 async_not_supported`
- 通用音频入口不暴露 MOSS：`/v1/audio/transcriptions` 解析到 MOSS provider 时返回 `400 use_moss_endpoint`
- 老的 `voice-asr` / `voice-asr-moss` 仍限 30MB，不受 `AUDIO_MAX_FILE_MB` 放宽影响

### 部署

- 重新构建并启动三个镜像（管理后台的 schema 和 Web 表单也有改动，只重建 gateway 不够）：

```bash
docker compose build admin web gateway
docker compose up -d admin web gateway
```

- 再在重建后的 admin 容器里执行 `npm run db:push` 应用 `MOSS` 枚举（旧镜像里的 schema 没有这个枚举）
- 45 上 nginx（`ai-services.conf`）增加：

```nginx
location /api/v1/ {
    proxy_pass http://127.0.0.1:3100/api/v1/;
    client_max_body_size 520m;  # 文件上限 512MB + multipart 开销
    proxy_request_buffering off;
    proxy_buffering off;
    proxy_read_timeout 3600s;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
}
```

- 原有 `/gateway/api/v1/audio/` 与根路径 `/v1/audio/` 的 `client_max_body_size` 也需同步放到 520m

说明：`file_id` 需要提前通过 MOSS 官方 `/v1/files` 上传获得，网关本期没有代理文件上传接口。

## MOSS-Live 实时对话（moss-live-1.0）

网关把 MOSS 官方的全双工实时会话收口到网关 Key 下，做透明 WebSocket 代理，不解析会话事件。

### 入口与鉴权

```text
wss://ai.xzrobot.com/api/v1/moss/realtime
```

- 服务端客户端：`Authorization: Bearer <网关 Key>`
- 浏览器/设备：`?api_key=<网关 Key>` 或 `?token=<网关 Key>`
- 需要长期记忆时加 `?user=<稳定用户ID>`，网关会原样带到 MOSS（配合 `attach_session.memory_scope=user`）

网关固定使用模型 `moss-live-1.0`，上游为 `wss://api.mosi.cn/v1/realtime?model=moss-live-1.0`。

### 连接流程

1. 客户端连接成功后发送 `{"action":"attach_session","session_id":null}`（需要长期记忆时附 `memory_scope:"user"`）
2. 收到 `session_attached` 后按需要发送 `session.update` / `change_voice` / `media.configure` / `mic_state`
3. 上行音频为 16 kHz 单声道 PCM16 小端二进制帧，下行默认 48 kHz PCM16；播放回执（`playback.chunk.completed` / `playback.completed`）按 MOSS 文档发送
4. 网关只转发文本帧和二进制帧；客户端断开即断开上游，上游关闭时用相同 close code 关闭客户端

### 限制

- 本期不做 `async` 任务查询、`/v1/realtime/interpret` 同声传译、`delegation` 后台执行器
- 不按 token/时长计费，不写 `UsageRecord`
- 上游连接超时 10 秒；会话时长受 nginx 3600 秒限制
- nginx `/api/v1/` 已配置 `Upgrade` / `Connection`，无需额外 location

## 部署位置

- 网关 provider：
  - `Voice` → `http://192.168.31.45:19811`（短音频 ASR / TTS）
  - `Voice-MOSS` → `http://192.168.31.34:8311`（会议转写 ASR，SSE）
  - `MOSS` → `https://api.mosi.cn`（MOSS 官方多说话人转写，`moss-transcribe-diarize-pro`）
- 模型：`voice-asr`、`voice-asr-moss`、`voice-tts`、`moss-transcribe-diarize-pro`、`moss-live-1.0`（价格 0）
- nginx：`ai-services.conf` 的 `/gateway/api/v1/audio/`、`/v1/audio/` 与 `/api/v1/` location（`proxy_buffering off`、`proxy_request_buffering off`、WS Upgrade、3600s）
- 语音服务：45 上的 `enterprise-voice-api-45`（19811）；会议转写服务在 34 的 `8311` 端口。

## 已知限制

- 音频请求不写 `UsageRecord`（没有 token 口径），目前只走网关访问日志与限流。
- `voice-asr`（qwen3）适合短音频，单次上限约 300 秒；长会议请用 `voice-asr-moss` + `stream=true`。
- 会议转写网关侧使用独立 undici dispatcher，已关闭 5 分钟 body/headers 超时；仍受 nginx 3600 秒限制。
- MOSS 云端转写本期不支持 `async=true` 和任务查询；大文件先落盘到系统临时目录再转发，并发上传会叠加磁盘占用。
- 公网 WS 受 WAF 限制（见上）。
