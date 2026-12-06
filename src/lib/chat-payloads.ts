// Pure converters from the app's wire messages to each gateway surface's native shape.
import type { ToolCall, ToolDef, WireMessage } from "./chat-types";

export const DEFAULT_SYSTEM =
  "你是“小怪”，一个友好、直接的 AI 助手。默认用简体中文回答，内容具体，可使用 Markdown。";

function parseArgs(json: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(json);
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      return v as Record<string, unknown>;
    }
  } catch {
    // Fall through: malformed arguments become an empty input.
  }
  return {};
}

function systemText(messages: WireMessage[]): string {
  const parts = messages.filter((m) => m.role === "system" && m.content.trim());
  return parts.length ? parts.map((m) => m.content).join("\n\n") : DEFAULT_SYSTEM;
}

function chatToolCalls(calls: ToolCall[]) {
  return calls.map((c) => ({
    id: c.id,
    type: "function" as const,
    function: { name: c.name, arguments: c.arguments },
  }));
}

/* ---------- Chat Completions ---------- */
export type ChatMsg =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ReturnType<typeof chatToolCalls> }
  | { role: "tool"; tool_call_id: string; content: string };

export function toChatMessages(messages: WireMessage[]): ChatMsg[] {
  const out: ChatMsg[] = [];
  if (!messages.some((m) => m.role === "system" && m.content.trim())) {
    out.push({ role: "system", content: DEFAULT_SYSTEM });
  }
  for (const m of messages) {
    if (m.role === "system") {
      if (m.content.trim()) out.push({ role: "system", content: m.content });
    } else if (m.role === "user") {
      out.push({ role: "user", content: m.content });
    } else if (m.role === "tool") {
      out.push({ role: "tool", tool_call_id: m.toolCallId ?? "", content: m.content });
    } else if (m.toolCalls?.length) {
      out.push({
        role: "assistant",
        content: m.content || null,
        tool_calls: chatToolCalls(m.toolCalls),
      });
    } else {
      out.push({ role: "assistant", content: m.content });
    }
  }
  return out;
}

export function toChatTools(tools: ToolDef[]) {
  return tools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      parameters: t.parameters,
    },
  }));
}

/* ---------- Responses ---------- */
export type ResponsesItem =
  | { role: "user" | "assistant"; content: string }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string };

export function toResponsesInput(messages: WireMessage[]): {
  instructions: string;
  input: ResponsesItem[];
} {
  const input: ResponsesItem[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      input.push({ role: "user", content: m.content });
    } else if (m.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: m.toolCallId ?? "",
        output: m.content,
      });
    } else {
      if (m.content) input.push({ role: "assistant", content: m.content });
      for (const c of m.toolCalls ?? []) {
        input.push({ type: "function_call", call_id: c.id, name: c.name, arguments: c.arguments });
      }
    }
  }
  return { instructions: systemText(messages), input };
}

export function toResponsesTools(tools: ToolDef[]) {
  return tools.map((t) => ({
    type: "function" as const,
    name: t.name,
    ...(t.description ? { description: t.description } : {}),
    parameters: t.parameters,
    strict: false,
  }));
}

/* ---------- Anthropic Messages ---------- */
export type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string };
export type AnthropicMsg = { role: "user" | "assistant"; content: AnthropicBlock[] };

export function toAnthropicMessages(messages: WireMessage[]): {
  system: string;
  messages: AnthropicMsg[];
} {
  const out: AnthropicMsg[] = [];
  const push = (role: "user" | "assistant", blocks: AnthropicBlock[]) => {
    if (!blocks.length) return;
    const last = out.at(-1);
    // Anthropic wants alternating turns: tool results and consecutive same-role messages merge.
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: [...blocks] });
  };
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      push("user", m.content ? [{ type: "text", text: m.content }] : []);
    } else if (m.role === "tool") {
      push("user", [{ type: "tool_result", tool_use_id: m.toolCallId ?? "", content: m.content }]);
    } else {
      const blocks: AnthropicBlock[] = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const c of m.toolCalls ?? []) {
        blocks.push({ type: "tool_use", id: c.id, name: c.name, input: parseArgs(c.arguments) });
      }
      push("assistant", blocks);
    }
  }
  return { system: systemText(messages), messages: out };
}

export function toAnthropicTools(tools: ToolDef[]) {
  return tools.map((t) => ({
    name: t.name,
    ...(t.description ? { description: t.description } : {}),
    input_schema: { type: "object" as const, ...t.parameters },
  }));
}
