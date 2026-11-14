# MOSS-Live 实时对话接入设计

日期：2026-11-14
范围：网关接入 MOSS 官方 `moss-live-1.0` 全双工实时会话；不做协议解析与业务编排。

## 一、目标

让客户端用**网关 API Key** 连接 MOSS-Live，MOSS 的 Key 只保存在网关 MOSS provider 中。

- 客户端入口：`wss://ai.xzrobot.com/api/v1/moss/realtime`（网关路由 `/api/v1/moss/realtime`）
- 上游：`wss://api.mosi.cn/v1/realtime?model=moss-live-1.0`
- 网关模型：`moss-live-1.0`（与官网一致）

## 二、鉴权

- 服务端客户端：`Authorization: Bearer <网关 Key>`
- 浏览器/设备：`?api_key=<网关 Key>` 或 `?token=<网关 Key>`（与现有 ASR WebSocket 一致）
- 网关用 `resolveProvider(req, 'moss-live-1.0')` 校验 Key、模型授权和 provider 状态；失败以 WebSocket `1008` 关闭

## 三、转发语义

网关做透明双向代理，不解析 MOSS-Live 事件：

- 客户端 → 上游：文本帧（`attach_session`、`session.update`、`mic_state`、播放回执等）和二进制帧（PCM / JPEG）原样转发
- 上游 → 客户端：文本事件和二进制音频帧原样转发
- 连接建立前客户端发来的帧先缓存（最多 256 帧），上游 `open` 后按序补发
- 客户端关闭 → 关闭上游；上游关闭 → 用相同 close code/reason 关闭客户端
- 上游连接超时 10 秒，超时以 `1011` 关闭
- `user` 查询参数原样带到上游（用于 `memory_scope=user` 的稳定用户 ID），其余查询参数不转发

## 四、Provider / 模型

复用已创建的 `MOSS` provider（Base URL `https://api.mosi.cn`），新增模型 `moss-live-1.0`，价格 0，不写 `UsageRecord`。

## 五、非目标

- 不实现 `/v1/realtime/interpret` 同声传译
- 不实现 `delegation` / Pi 后台执行器
- 不做音频重采样、视频转码、事件持久化
- 不按 token 或时长计费

## 六、测试

- mock admin resolve 返回 MOSS provider，mock 上游 WebSocket 回显
- 文本帧 / 二进制帧双向透传
- `?api_key=` 鉴权成功，上游收到 `Authorization: Bearer <MOSS Key>`
- `user` 查询参数透传，`model` 固定为 `moss-live-1.0`
- 无效 Key 以 `1008` 关闭
- 上游关闭后客户端收到关闭

## 七、部署

- 网关重新构建（新增路由）
- 管理后台已有 `MOSS` provider 与 `moss-live-1.0` 模型，无需再改 schema
- nginx `/api/v1/` location 已带 `Upgrade` / `Connection`、3600s 超时，可直接使用
