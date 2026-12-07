# 下游接口文档

基础地址：发布后的站点，例如 `https://cloudbound-ready.lovable.app`。
（普通预览链接需要 Lovable 登录，外部程序无法调用。）

## 认证

所有接口都要带密钥，两种写法任选：

```
Authorization: Bearer <CHAT_API_KEY>
X-API-Key: <CHAT_API_KEY>
```

密钥来源：项目密钥 `CHAT_API_KEY` 优先；未设置时使用代码内置的默认密钥（`src/lib/public-api-default-key.ts`），因此从本仓库新建的项目无需再配置即可调用。

缺少或错误时返回 `401`。接口支持 CORS（`OPTIONS` 返回 204）。

---

## 1. 模型列表 `GET /api/public/models`

```bash
curl https://<域名>/api/public/models -H "Authorization: Bearer $KEY"
```

```json
{ "object": "list", "data": [
  { "id": "openai/gpt-6.1-sol", "name": "GPT-6.1 Sol", "ownedBy": "openai",
    "surfaces": ["chat_completions", "responses"] }
] }
```

- 实时读取当前工作区目录，已下架模型不出现。
- `surfaces` 表示模型原生支持的接口：`chat_completions`、`responses`、`messages`(Anthropic)。

## 2. 对话 `POST /api/public/chat`

### 2.1 请求体

直接发送下面四种**官方原生 JSON** 之一，服务端按结构自动识别：

| 格式 | 识别特征 | 官方推理字段 |
|---|---|---|
| OpenAI Chat Completions | `messages` | `reasoning_effort` |
| OpenAI Responses | `input` | `reasoning.effort` |
| Anthropic Messages | 顶层 `system` / `tool_use` / `input_schema` / `max_tokens` | `thinking`、`output_config.effort` |
| Gemini | `contents` / `functionDeclarations` | `generationConfig.thinkingConfig` |

也可以显式指定格式：`{ "protocol": "chat|responses|anthropic|gemini", "payload": { ...原生JSON } }`。

模型 ID 支持完整 ID（`openai/gpt-6.1-sol`）和唯一短名（`gpt-6.1-sol`），找不到时返回 404 `model_not_found`。

**透传原则**：只要模型支持该接口，所有原生字段都原样转发，不注入 system 提示词。包括：

- 多角色：`system`、`developer`、`user`、`assistant`（`content: null` + `tool_calls`）、`tool`（`tool_call_id`）
- 工具：`tools`（函数及上游支持的内置工具）、`tool_choice`、`parallel_tool_calls`
- 多模态：`image_url`（URL / Base64）、`input_audio`、文件
- 采样：`response_format`（`json_object` / `json_schema`）、`temperature`、`top_p`、`max_completion_tokens` / `max_tokens`、`stop`、`seed`

**必要的兼容处理**（仅这几种）：

- 去掉 `store`（服务无状态）。
- OpenAI 模型的 `max_tokens` 自动转为 `max_completion_tokens`。
- 模型不支持请求格式时自动桥接：Gemini 格式转到 Chat Completions，处理大写 Schema、`nullable`、无 id 的多轮配对和 `thoughtSignature`；Anthropic 和 OpenAI 之间互转。
- Chat Completions 同时带 `tools` 和 `reasoning_effort` 时会被上游拒绝，这种情况自动改用 Responses，推理强度保持不变。

上游不支持的字段或工具会原样返回上游的报错，不会被静默忽略。

### 2.2 响应格式（两种可选）

#### A. 原生格式（推荐给 SDK / 兼容官方接口的客户端）

在 URL 加 `?native=1`，或加请求头 `X-Response-Format: native`。

- `stream: true` 时返回 `text/event-stream`，内容是该协议的官方 SSE：
  - Chat Completions：`data: {chat.completion.chunk}` …，最后一行 `data: [DONE]`
  - Responses：`event: response.output_text.delta` + `data: {...}` 等
  - Anthropic：`event: message_start / content_block_delta / message_stop` 等
  - Gemini：`data: {GenerateContentResponse}`
- `stream: false` 时返回该协议的官方完整 JSON（含 usage、finish_reason、tool_calls）。
- 被桥接的请求（例如上面说的 Chat 加工具加推理改走 Responses）会输出实际所走接口的 SSE 事件。

```bash
curl -N "https://<域名>/api/public/chat?native=1" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model":"gpt-6.1-sol","stream":true,"messages":[{"role":"user","content":"hi"}]}'
```

#### B. 结构化 NDJSON（默认，跨协议统一）

`application/x-ndjson`，每行一个事件：

| `t` | 含义 |
|---|---|
| `meta` | `model`、`protocol`、`surface`、`bridged`、`stream` |
| `text` | 正文增量 `d` |
| `thinking` | 思考/推理增量 `d` |
| `tool_call_delta` | 按 `index` 输出 `id`、`name`、`argumentsDelta` |
| `tool_call` | 完整的工具调用（最终参数） |
| `usage` | 用量（输入/输出/缓存/思考 token，按上游原字段） |
| `raw` | 上游原生事件 |
| `response` | 组装好的原生完整响应 |
| `done` | `finishReason`（stop / tool_calls / length …） |
| `error` | 流中途错误：`status`、`message`、`error`(原生错误体) |

### 2.3 错误

- **建流之前**：服务端先等上游返回成功响应头，再返回 200。上游出现 400/401/402/403/404/429/5xx 时，会原样带回 HTTP 状态码、`Retry-After` 头，以及对应协议格式的错误 JSON（含 `type`、`code`、`param`、`message`、`request_id`）。
- **流中途**：发送一帧错误事件后关闭流。原生 SSE 模式下按协议发送：Anthropic `event: error`，Responses `type: "error"`，Chat 和 Gemini 发 `data: {"error":{...}}`，且不再发送 `[DONE]`。NDJSON 模式下发送 `t:"error"`。

### 2.4 取消

客户端断开连接时，服务端会通过 `request.signal` 立刻中断上游生成。

### 2.5 并发

- 每个独立 HTTP 请求互不等待，各自拿到自己的流。
- 可选批量：请求体传 JSON 数组（或 `{ "payload": [...] }`）时，各项并发执行，返回 NDJSON，每行是 `{ requestId, requestIndex, event }`。批量模式只能先返回 200，每项的错误放在各自的 `event.t = "error"` 里。
