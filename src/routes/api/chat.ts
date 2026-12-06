import { createFileRoute } from "@tanstack/react-router";
import {
  GatewayError,
  streamChatCompletion,
  streamMessage,
  streamResponse,
} from "@lovable.dev/ai-gateway";
import { z } from "zod";
import { CHAT_SURFACES, fetchChatModels, findChatModel } from "@/lib/models.server";
import { ROLES, type StreamEvent, type ToolCall } from "@/lib/chat-types";
import {
  toAnthropicMessages,
  toAnthropicTools,
  toChatMessages,
  toChatTools,
  toResponsesInput,
  toResponsesTools,
} from "@/lib/chat-payloads";

const toolCallSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(64),
  arguments: z.string().max(50000),
});

const messageSchema = z.object({
  role: z.enum(ROLES),
  content: z.string().max(50000),
  toolCalls: z.array(toolCallSchema).max(32).optional(),
  toolCallId: z.string().min(1).max(200).optional(),
});

const bodySchema = z.object({
  model: z.string().min(1).max(200),
  surface: z.enum(CHAT_SURFACES).optional(),
  messages: z.array(messageSchema).min(1).max(200),
  tools: z
    .array(
      z.object({
        name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
        description: z.string().max(4000).optional(),
        parameters: z.record(z.string(), z.unknown()),
      }),
    )
    .max(32)
    .optional(),
});

function friendlyError(err: unknown): string {
  if (err instanceof GatewayError) {
    console.error("AI gateway error", err.code, err.httpStatus, err.ids);
    if (err.httpStatus === 402) return "账号积分不足，请充值后再试。";
    if (err.httpStatus === 429) return "请求太频繁，请稍后再试。";
    if (err.httpStatus === 400 || err.httpStatus === 422) {
      return `模型拒绝了这次请求，请检查消息顺序、tool_call_id 和 tools 定义。（${err.message.slice(0, 300)}）`;
    }
    if (err.httpStatus === 403) return "当前工作区不能使用这个模型。";
  } else {
    console.error("Chat error", err);
  }
  return "小怪暂时没能回答，请稍后再试。";
}

export const Route = createFileRoute("/api/chat")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const parsed = bodySchema.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return new Response("请求内容无效", { status: 400 });

        const models = await fetchChatModels().catch(() => []);
        const selected = findChatModel(models, parsed.data.model);
        if (!selected) {
          return new Response("这个模型不在当前可用的模型列表里，请检查模型 ID", { status: 400 });
        }
        const surface = parsed.data.surface ?? selected.surfaces[0];
        if (!surface || !selected.surfaces.includes(surface)) {
          return new Response("该模型不支持所选格式", { status: 400 });
        }

        // zod's optional() yields `T | undefined` values; rebuild without undefined keys.
        const messages = parsed.data.messages.map((m) => ({
          role: m.role,
          content: m.content,
          ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
          ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
        }));
        const tools = (parsed.data.tools ?? []).map((t) => ({
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          parameters: t.parameters,
        }));

        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            const emit = (e: StreamEvent) =>
              controller.enqueue(encoder.encode(`${JSON.stringify(e)}\n`));
            try {
              // The model is chosen at runtime from the live catalog, so no single literal
              // contract applies; each payload uses only fields every text model on that surface accepts.
              if (surface === "messages") {
                const { system, messages: history } = toAnthropicMessages(messages);
                const stream = await streamMessage({
                  model: selected.id as "anthropic/claude-fable-5-1",
                  max_tokens: 8192,
                  system,
                  messages: history,
                  ...(tools.length ? { tools: toAnthropicTools(tools) } : {}),
                });
                const pending = new Map<number, ToolCall>();
                for await (const event of stream) {
                  if (event.type === "content_block_start") {
                    if (event.content_block.type === "tool_use") {
                      pending.set(event.index, {
                        id: event.content_block.id,
                        name: event.content_block.name,
                        arguments: "",
                      });
                    }
                  } else if (event.type === "content_block_delta") {
                    if (event.delta.type === "text_delta") {
                      emit({ t: "text", d: event.delta.text });
                    } else if (event.delta.type === "input_json_delta") {
                      const call = pending.get(event.index);
                      if (call) call.arguments += event.delta.partial_json;
                    }
                  } else if (event.type === "content_block_stop") {
                    const call = pending.get(event.index);
                    if (call) {
                      pending.delete(event.index);
                      emit({
                        t: "tool_call",
                        call: { ...call, arguments: call.arguments || "{}" },
                      });
                    }
                  }
                }
              } else if (surface === "responses") {
                const { instructions, input } = toResponsesInput(messages);
                const stream = await streamResponse({
                  model: selected.id as "openai/gpt-6.1-sol",
                  instructions,
                  input,
                  ...(tools.length ? { tools: toResponsesTools(tools) } : {}),
                });
                for await (const event of stream) {
                  if (event.type === "response.output_text.delta") {
                    emit({ t: "text", d: event.delta });
                  } else if (
                    event.type === "response.output_item.done" &&
                    event.item.type === "function_call"
                  ) {
                    emit({
                      t: "tool_call",
                      call: {
                        id: event.item.call_id,
                        name: event.item.name,
                        arguments: event.item.arguments || "{}",
                      },
                    });
                  }
                }
              } else {
                const stream = await streamChatCompletion({
                  model: selected.id as "openai/gpt-6.1-sol",
                  messages: toChatMessages(messages),
                  ...(tools.length ? { tools: toChatTools(tools) } : {}),
                });
                const pending = new Map<number, ToolCall>();
                for await (const event of stream) {
                  const delta = event.choices?.[0]?.delta;
                  if (!delta) continue;
                  if (typeof delta.content === "string" && delta.content) {
                    emit({ t: "text", d: delta.content });
                  }
                  for (const tc of delta.tool_calls ?? []) {
                    const call = pending.get(tc.index) ?? { id: "", name: "", arguments: "" };
                    if (tc.id) call.id = tc.id;
                    if (tc.function?.name) call.name += tc.function.name;
                    if (tc.function?.arguments) call.arguments += tc.function.arguments;
                    pending.set(tc.index, call);
                  }
                }
                for (const [index, call] of [...pending].sort((a, b) => a[0] - b[0])) {
                  emit({
                    t: "tool_call",
                    call: {
                      id: call.id || `call_${index}`,
                      name: call.name,
                      arguments: call.arguments || "{}",
                    },
                  });
                }
              }
            } catch (err) {
              emit({ t: "error", message: friendlyError(err) });
            } finally {
              controller.close();
            }
          },
        });
        return new Response(body, {
          headers: {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      },
    },
  },
});
