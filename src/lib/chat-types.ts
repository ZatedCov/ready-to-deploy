// Client-safe wire format between the chat page and /api/chat.
export const ROLES = ["system", "user", "assistant", "tool"] as const;
export type Role = (typeof ROLES)[number];

export type ToolCall = { id: string; name: string; arguments: string };
export type WireMessage = {
  role: Role;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
};
export type ToolDef = {
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
};
export type StreamEvent =
  { t: "text"; d: string } | { t: "tool_call"; call: ToolCall } | { t: "error"; message: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Parses a tools definition written the way the native APIs take it:
 * OpenAI Chat (`{type:"function",function:{name,parameters}}`), OpenAI Responses
 * (`{type:"function",name,parameters}`) or Anthropic (`{name,input_schema}`).
 */
export function parseToolsJson(text: string): { tools: ToolDef[] } | { error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { tools: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return { error: "tools 不是合法的 JSON" };
  }
  return parseToolsValue(raw);
}

export function parseToolsValue(raw: unknown): { tools: ToolDef[] } | { error: string } {
  const list = Array.isArray(raw) ? raw : [raw];
  const tools: ToolDef[] = [];
  for (const [i, item] of list.entries()) {
    if (!isRecord(item)) return { error: `tools[${i}] 必须是对象` };
    const fn = isRecord(item["function"]) ? item["function"] : item;
    const name = fn["name"];
    if (typeof name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
      return { error: `tools[${i}] 缺少合法的 name（字母、数字、_、-）` };
    }
    const params = fn["parameters"] ?? fn["input_schema"];
    if (params !== undefined && !isRecord(params)) {
      return { error: `tools[${i}].parameters 必须是 JSON Schema 对象` };
    }
    const description = fn["description"];
    tools.push({
      name,
      ...(typeof description === "string" && description ? { description } : {}),
      parameters: params ?? { type: "object", properties: {} },
    });
  }
  if (new Set(tools.map((t) => t.name)).size !== tools.length) {
    return { error: "tools 里有重复的 name" };
  }
  return { tools };
}

/** Parses a tool_calls array written in native OpenAI form or the app's flat form. */
export function parseToolCallsJson(text: string): { calls: ToolCall[] } | { error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { calls: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return { error: "tool_calls 不是合法的 JSON" };
  }
  return parseToolCallsValue(raw);
}

export function parseToolCallsValue(raw: unknown): { calls: ToolCall[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: "tool_calls 必须是数组" };
  const calls: ToolCall[] = [];
  for (const [i, item] of raw.entries()) {
    if (!isRecord(item)) return { error: `tool_calls[${i}] 必须是对象` };
    const fn = isRecord(item["function"]) ? item["function"] : item;
    const id = item["id"];
    const name = fn["name"];
    const args = fn["arguments"];
    if (typeof id !== "string" || !id) return { error: `tool_calls[${i}] 缺少 id` };
    if (typeof name !== "string" || !name) return { error: `tool_calls[${i}] 缺少 name` };
    calls.push({
      id,
      name,
      arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}),
    });
  }
  return { calls };
}

/** Renders tool calls the way the OpenAI Chat Completions API returns them. */
export function formatToolCalls(calls: ToolCall[]): string {
  return JSON.stringify(
    calls.map((c) => ({
      id: c.id,
      type: "function",
      function: { name: c.name, arguments: c.arguments },
    })),
    null,
    2,
  );
}

/** Renders tool definitions the way the OpenAI Chat Completions API takes them. */
export function formatTools(tools: ToolDef[]): string {
  return JSON.stringify(toNativeTools(tools), null, 2);
}

export function toNativeTools(tools: ToolDef[]) {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      parameters: t.parameters,
    },
  }));
}
