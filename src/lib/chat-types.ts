// Client-safe protocol types, auto-detection, JSON validation and streaming wire events.
export const PROTOCOLS = ["chat-completions", "responses", "messages", "gemini"] as const;
export type ProtocolId = (typeof PROTOCOLS)[number];
export type ProtocolMode = "auto" | ProtocolId;

export const SURFACES = ["chat-completions", "responses", "messages"] as const;
export type SurfaceId = (typeof SURFACES)[number];

export const PROTOCOL_LABELS: Record<ProtocolId, string> = {
  "chat-completions": "OpenAI Chat Completions",
  responses: "OpenAI Responses",
  messages: "Anthropic Messages",
  gemini: "Google Gemini Native",
};

export type ToolCall = {
  id: string;
  name: string;
  arguments: string;
  thoughtSignature?: string;
};

export type StreamEvent =
  | {
      t: "meta";
      model: string;
      protocol: ProtocolId;
      surface: SurfaceId;
      bridged: boolean;
      stream: boolean;
    }
  | { t: "raw"; event: Record<string, unknown> }
  | { t: "response"; response: Record<string, unknown> }
  | { t: "text"; d: string }
  | { t: "thinking"; d: string }
  | {
      t: "tool_call_delta";
      index: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
    }
  | { t: "tool_call"; call: ToolCall }
  | { t: "usage"; usage: Record<string, unknown> }
  | { t: "done"; finishReason?: string }
  | {
      t: "error";
      message: string;
      status?: number;
      retryAfterMs?: number;
      error?: Record<string, unknown>;
    };

export type UnknownRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isProtocolId(value: unknown): value is ProtocolId {
  return typeof value === "string" && (PROTOCOLS as readonly string[]).includes(value);
}

function hasAnthropicContentBlocks(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  for (const msg of messages) {
    if (!isRecord(msg) || !Array.isArray(msg["content"])) continue;
    for (const block of msg["content"]) {
      if (!isRecord(block)) continue;
      const type = block["type"];
      if (
        type === "tool_use" ||
        type === "tool_result" ||
        type === "thinking" ||
        type === "redacted_thinking" ||
        type === "document" ||
        (type === "image" && isRecord(block["source"]))
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasOpenAIChatSignals(payload: UnknownRecord): boolean {
  if (
    payload["response_format"] !== undefined ||
    payload["max_completion_tokens"] !== undefined ||
    payload["reasoning_effort"] !== undefined ||
    payload["stream_options"] !== undefined ||
    payload["parallel_tool_calls"] !== undefined ||
    payload["frequency_penalty"] !== undefined ||
    payload["presence_penalty"] !== undefined
  ) {
    return true;
  }

  const tools = payload["tools"];
  if (Array.isArray(tools)) {
    for (const tool of tools) {
      if (isRecord(tool) && tool["type"] === "function" && isRecord(tool["function"])) {
        return true;
      }
    }
  }

  const messages = payload["messages"];
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (!isRecord(msg)) continue;
      const role = msg["role"];
      if (role === "system" || role === "developer" || role === "tool" || role === "function") {
        return true;
      }
      if (Array.isArray(msg["tool_calls"]) || typeof msg["tool_call_id"] === "string") {
        return true;
      }
      if (Array.isArray(msg["content"])) {
        for (const part of msg["content"]) {
          if (isRecord(part) && part["type"] === "image_url") return true;
        }
      }
    }
  }

  return false;
}

function hasAnthropicSignals(payload: UnknownRecord): boolean {
  if (
    payload["system"] !== undefined ||
    payload["thinking"] !== undefined ||
    payload["output_config"] !== undefined ||
    payload["stop_sequences"] !== undefined ||
    payload["anthropic_version"] !== undefined
  ) {
    return true;
  }

  const tools = payload["tools"];
  if (Array.isArray(tools)) {
    for (const tool of tools) {
      if (isRecord(tool) && isRecord(tool["input_schema"])) return true;
    }
  }

  const toolChoice = payload["tool_choice"];
  if (
    isRecord(toolChoice) &&
    (toolChoice["type"] === "auto" ||
      toolChoice["type"] === "any" ||
      toolChoice["type"] === "tool" ||
      toolChoice["type"] === "none")
  ) {
    return true;
  }

  return hasAnthropicContentBlocks(payload["messages"]);
}

export function detectRequestProtocol(
  payload: UnknownRecord,
  options?: { override?: ProtocolMode; modelSurfaces?: readonly string[] },
): { protocol: ProtocolId; reason: string } {
  const override = options?.override;
  if (override && override !== "auto") {
    return { protocol: override, reason: "手动指定协议" };
  }

  const explicit = payload["format"] ?? payload["surface"];
  if (isProtocolId(explicit)) {
    return { protocol: explicit, reason: "由 JSON 内 format/surface 指定" };
  }

  const hasContents = payload["contents"] !== undefined;
  const hasInput = payload["input"] !== undefined;
  const hasMessages = payload["messages"] !== undefined;

  if (hasContents && !hasMessages && !hasInput) {
    return { protocol: "gemini", reason: "检测到 Gemini contents 结构" };
  }

  if (hasInput && !hasMessages) {
    return { protocol: "responses", reason: "检测到 Responses input 结构" };
  }

  if (hasAnthropicSignals(payload)) {
    return { protocol: "messages", reason: "检测到 Anthropic Messages 字段特征" };
  }

  const model = typeof payload["model"] === "string" ? payload["model"].trim().toLowerCase() : "";
  const surfaces = options?.modelSurfaces ?? [];
  const messagesOnlyModel =
    (surfaces.length > 0 && surfaces.length === 1 && surfaces[0] === "messages") ||
    model.startsWith("anthropic/") ||
    model.startsWith("claude");

  if (hasMessages) {
    if (messagesOnlyModel && !hasOpenAIChatSignals(payload)) {
      return { protocol: "messages", reason: "Claude 模型 + 原生 Messages 结构" };
    }
    return { protocol: "chat-completions", reason: "检测到 Chat Completions messages 结构" };
  }

  if (model.startsWith("google/") || model.startsWith("gemini")) {
    return { protocol: "gemini", reason: "按 Gemini 模型推断" };
  }
  if (messagesOnlyModel) {
    return { protocol: "messages", reason: "按 Anthropic 模型推断" };
  }
  if (surfaces.length === 1 && surfaces[0] === "responses") {
    return { protocol: "responses", reason: "该模型仅支持 Responses" };
  }

  return { protocol: "chat-completions", reason: "默认 Chat Completions 协议" };
}

export type ParsedNativeRequest = {
  payload: UnknownRecord;
  model: string;
  stream: boolean;
  explicitProtocol?: ProtocolId;
};

export type ParsedJsonRequest =
  | ({ ok: true } & ParsedNativeRequest)
  | {
      ok: true;
      payload: UnknownRecord[];
      requests: ParsedNativeRequest[];
      model: string;
      stream: boolean;
    }
  | { ok: false; error: string };

function validateNativeRequest(
  raw: unknown,
): { ok: true; request: ParsedNativeRequest } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: "每个请求都必须是 JSON 对象（以 { 开头）" };
  }

  const model = raw["model"];
  if (typeof model !== "string" || !model.trim()) {
    return { ok: false, error: '缺少必填字段 "model"（字符串）' };
  }

  const explicit = raw["format"] ?? raw["surface"];
  if (explicit !== undefined && !isProtocolId(explicit)) {
    return {
      ok: false,
      error: `format / surface 仅支持：${PROTOCOLS.join(" / ")}`,
    };
  }

  const streamVal = raw["stream"];
  if (streamVal !== undefined && typeof streamVal !== "boolean") {
    return { ok: false, error: '"stream" 必须是布尔值 true 或 false' };
  }

  const hasPayloadBody =
    raw["messages"] !== undefined || raw["input"] !== undefined || raw["contents"] !== undefined;
  if (!hasPayloadBody) {
    return {
      ok: false,
      error: '请提供 "messages"（Chat / Anthropic）、"input"（Responses）或 "contents"（Gemini）',
    };
  }

  if (raw["messages"] !== undefined && !Array.isArray(raw["messages"])) {
    return { ok: false, error: '"messages" 必须是数组' };
  }
  if (
    raw["input"] !== undefined &&
    typeof raw["input"] !== "string" &&
    !Array.isArray(raw["input"])
  ) {
    return { ok: false, error: '"input" 必须是字符串或数组' };
  }
  if (
    raw["contents"] !== undefined &&
    !Array.isArray(raw["contents"]) &&
    !isRecord(raw["contents"])
  ) {
    return { ok: false, error: '"contents" 必须是数组或对象' };
  }

  return {
    ok: true,
    request: {
      payload: raw,
      model: model.trim(),
      stream: streamVal !== false,
      ...(isProtocolId(explicit) ? { explicitProtocol: explicit } : {}),
    },
  };
}

/** Strict JSON-only parser. A top-level array starts one concurrent request per item. */
export function parseJsonRequestText(text: string): ParsedJsonRequest {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: false, error: "请输入合法的 JSON 请求体或请求数组" };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : "语法错误";
    return { ok: false, error: `JSON 格式错误：${detail}` };
  }

  if (Array.isArray(raw)) {
    if (raw.length === 0) return { ok: false, error: "请求数组不能为空" };
    const requests: ParsedNativeRequest[] = [];
    for (const [index, item] of raw.entries()) {
      const validated = validateNativeRequest(item);
      if (!validated.ok) {
        return { ok: false, error: `第 ${index + 1} 个请求：${validated.error}` };
      }
      requests.push(validated.request);
    }
    return {
      ok: true,
      payload: requests.map((request) => request.payload),
      requests,
      model: requests[0]?.model ?? "",
      stream: requests.every((request) => request.stream),
    };
  }

  const validated = validateNativeRequest(raw);
  if (!validated.ok) return validated;
  return { ok: true, ...validated.request };
}

function safeParseJsonObject(raw: string): UnknownRecord {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : { value: parsed };
  } catch {
    return {};
  }
}

/**
 * Appends the latest streamed assistant reply (text + tool calls) into the JSON request
 * in the exact native protocol format, and scaffolds tool-result stubs when tool calls exist.
 */
export function appendReplyToRequestObject(
  payload: UnknownRecord,
  reply: { text: string; toolCalls: ToolCall[] },
  protocol: ProtocolId,
): UnknownRecord {
  const next: UnknownRecord = structuredClone(payload);

  if (protocol === "responses") {
    const existingInput = next["input"];
    const items: unknown[] = Array.isArray(existingInput)
      ? [...existingInput]
      : typeof existingInput === "string" && existingInput
        ? [{ role: "user", content: existingInput }]
        : [];
    if (reply.text) {
      items.push({ role: "assistant", content: reply.text });
    }
    for (const tc of reply.toolCalls) {
      items.push({
        type: "function_call",
        call_id: tc.id,
        name: tc.name,
        arguments: tc.arguments,
      });
    }
    for (const tc of reply.toolCalls) {
      items.push({
        type: "function_call_output",
        call_id: tc.id,
        output: "",
      });
    }
    if (reply.toolCalls.length === 0) {
      items.push({ role: "user", content: "" });
    }
    next["input"] = items;
    return next;
  }

  if (protocol === "messages") {
    const existing = Array.isArray(next["messages"]) ? [...next["messages"]] : [];
    const blocks: UnknownRecord[] = [];
    if (reply.text) {
      blocks.push({ type: "text", text: reply.text });
    }
    for (const tc of reply.toolCalls) {
      blocks.push({
        type: "tool_use",
        id: tc.id,
        name: tc.name,
        input: safeParseJsonObject(tc.arguments),
      });
    }
    existing.push({
      role: "assistant",
      content: blocks.length === 1 && blocks[0]?.["type"] === "text" ? reply.text : blocks,
    });
    if (reply.toolCalls.length > 0) {
      existing.push({
        role: "user",
        content: reply.toolCalls.map((tc) => ({
          type: "tool_result",
          tool_use_id: tc.id,
          content: "",
        })),
      });
    } else {
      existing.push({ role: "user", content: "" });
    }
    next["messages"] = existing;
    return next;
  }

  if (protocol === "gemini") {
    const existing = Array.isArray(next["contents"])
      ? [...next["contents"]]
      : isRecord(next["contents"])
        ? [next["contents"]]
        : [];
    const parts: UnknownRecord[] = [];
    if (reply.text) parts.push({ text: reply.text });
    for (const tc of reply.toolCalls) {
      const part: UnknownRecord = {
        functionCall: {
          ...(tc.id ? { id: tc.id } : {}),
          name: tc.name,
          args: safeParseJsonObject(tc.arguments),
        },
      };
      if (tc.thoughtSignature) part["thoughtSignature"] = tc.thoughtSignature;
      parts.push(part);
    }
    existing.push({ role: "model", parts });
    if (reply.toolCalls.length > 0) {
      existing.push({
        role: "user",
        parts: reply.toolCalls.map((tc) => ({
          functionResponse: {
            ...(tc.id ? { id: tc.id } : {}),
            name: tc.name,
            response: {},
          },
        })),
      });
    } else {
      existing.push({ role: "user", parts: [{ text: "" }] });
    }
    next["contents"] = existing;
    return next;
  }

  // Default: OpenAI Chat Completions
  const existing = Array.isArray(next["messages"]) ? [...next["messages"]] : [];
  const assistantMsg: UnknownRecord = {
    role: "assistant",
    content: reply.text || (reply.toolCalls.length > 0 ? null : ""),
  };
  if (reply.toolCalls.length > 0) {
    assistantMsg["tool_calls"] = reply.toolCalls.map((tc) => ({
      id: tc.id,
      type: "function",
      function: { name: tc.name, arguments: tc.arguments },
    }));
  }
  existing.push(assistantMsg);
  if (reply.toolCalls.length > 0) {
    for (const tc of reply.toolCalls) {
      existing.push({
        role: "tool",
        tool_call_id: tc.id,
        content: "",
      });
    }
  } else {
    existing.push({ role: "user", content: "" });
  }
  next["messages"] = existing;
  return next;
}
