// A whole request (model, format, messages, tools) as one JSON document shaped like a
// native Chat Completions request body. Used by the JSON view and by templates.
import {
  ROLES,
  parseToolCallsValue,
  parseToolsValue,
  toNativeTools,
  type ToolDef,
  type WireMessage,
} from "./chat-types";

export const SURFACES = ["chat-completions", "responses", "messages"] as const;
export type SurfaceId = (typeof SURFACES)[number];

export type ChatRequest = {
  model: string;
  surface?: SurfaceId;
  messages: WireMessage[];
  tools: ToolDef[];
};

export type Template = { id: string; name: string; request: ChatRequest };

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function requestToObject(req: ChatRequest): Record<string, unknown> {
  return {
    model: req.model,
    ...(req.surface ? { format: req.surface } : {}),
    messages: req.messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.toolCalls?.length
        ? {
            tool_calls: m.toolCalls.map((c) => ({
              id: c.id,
              type: "function",
              function: { name: c.name, arguments: c.arguments },
            })),
          }
        : {}),
      ...(m.role === "tool" ? { tool_call_id: m.toolCallId ?? "" } : {}),
    })),
    ...(req.tools.length ? { tools: toNativeTools(req.tools) } : {}),
  };
}

export function requestToJson(req: ChatRequest): string {
  return JSON.stringify(requestToObject(req), null, 2);
}

function contentToText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (Array.isArray(content)) {
    // Native "content parts": keep the text parts.
    return content
      .map((part) => (isRecord(part) && typeof part["text"] === "string" ? part["text"] : ""))
      .join("");
  }
  return null;
}

export function requestFromObject(raw: unknown): { request: ChatRequest } | { error: string } {
  if (!isRecord(raw)) return { error: "请求必须是一个 JSON 对象" };
  const model = raw["model"];
  if (typeof model !== "string" || !model.trim()) return { error: "缺少 model" };
  const format = raw["format"];
  const surface = SURFACES.find((s) => s === format);
  if (format !== undefined && !surface) {
    return { error: `format 只能是 ${SURFACES.join(" / ")}` };
  }
  const rawMessages = raw["messages"];
  if (!Array.isArray(rawMessages)) return { error: "messages 必须是数组" };
  const messages: WireMessage[] = [];
  for (const [i, item] of rawMessages.entries()) {
    if (!isRecord(item)) return { error: `messages[${i}] 必须是对象` };
    const role = ROLES.find((r) => r === item["role"]);
    if (!role) return { error: `messages[${i}].role 只能是 ${ROLES.join(" / ")}` };
    const content = contentToText(item["content"]);
    if (content === null) return { error: `messages[${i}].content 必须是文本` };
    const msg: WireMessage = { role, content };
    if (role === "assistant" && item["tool_calls"] !== undefined) {
      const parsed = parseToolCallsValue(item["tool_calls"]);
      if ("error" in parsed) return { error: `messages[${i}]：${parsed.error}` };
      if (parsed.calls.length) msg.toolCalls = parsed.calls;
    }
    if (role === "tool") {
      const id = item["tool_call_id"];
      if (typeof id === "string" && id) msg.toolCallId = id;
    }
    messages.push(msg);
  }
  let tools: ToolDef[] = [];
  if (raw["tools"] !== undefined && raw["tools"] !== null) {
    const parsed = parseToolsValue(raw["tools"]);
    if ("error" in parsed) return parsed;
    tools = parsed.tools;
  }
  return { request: { model: model.trim(), ...(surface ? { surface } : {}), messages, tools } };
}

export function requestFromJson(text: string): { request: ChatRequest } | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { error: "不是合法的 JSON" };
  }
  return requestFromObject(raw);
}

export function templatesToJson(templates: Template[]): string {
  return JSON.stringify(
    templates.map((t) => ({ name: t.name, request: requestToObject(t.request) })),
    null,
    2,
  );
}

export function templatesFromJson(
  text: string,
  newId: () => string,
): { templates: Template[] } | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { error: "文件不是合法的 JSON" };
  }
  const list = Array.isArray(raw) ? raw : [raw];
  const templates: Template[] = [];
  for (const [i, item] of list.entries()) {
    if (!isRecord(item)) return { error: `第 ${i + 1} 个模板格式不对` };
    // A bare request body is accepted too.
    const body = isRecord(item["request"]) ? item["request"] : item;
    const parsed = requestFromObject(body);
    if ("error" in parsed) return { error: `第 ${i + 1} 个模板：${parsed.error}` };
    const name = item["name"];
    templates.push({
      id: newId(),
      name: typeof name === "string" && name.trim() ? name.trim() : `导入的模板 ${i + 1}`,
      request: parsed.request,
    });
  }
  return { templates };
}

export const EXAMPLE_TEMPLATE: Omit<Template, "id"> = {
  name: "示例：工具调用",
  request: {
    model: "openai/gpt-6.1-sol",
    surface: "responses",
    messages: [
      { role: "system", content: "你是天气助手。需要天气数据时调用 get_weather。" },
      { role: "user", content: "北京今天天气怎么样？" },
    ],
    tools: [
      {
        name: "get_weather",
        description: "查询指定城市的当前天气",
        parameters: {
          type: "object",
          properties: { city: { type: "string", description: "城市名" } },
          required: ["city"],
        },
      },
    ],
  },
};
