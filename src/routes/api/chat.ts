import { createFileRoute } from "@tanstack/react-router";
import { GatewayError, streamChatCompletion, streamMessage, streamResponse } from "@lovable.dev/ai-gateway";
import { CHAT_SURFACES, fetchChatModels } from "@/lib/models.server";
import { z } from "zod";

const bodySchema = z.object({
  model: z.string().min(1).max(200),
  surface: z.enum(CHAT_SURFACES).optional(),
  messages: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().min(1).max(20000) }))
    .min(1)
    .max(100),
});

function friendlyError(err: unknown): string {
  if (err instanceof GatewayError) {
    console.error("AI gateway error", err.code, err.httpStatus, err.ids);
    if (err.httpStatus === 402) return "账号积分不足，请充值后再试。";
    if (err.httpStatus === 429) return "请求太频繁，请稍后再试。";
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
        const selected = models.find((m) => m.id === parsed.data.model);
        if (!selected) {
          return new Response("所选模型不可用，请刷新模型列表后重试", { status: 400 });
        }
        const surface = parsed.data.surface ?? selected.surfaces[0];
        if (!surface || !selected.surfaces.includes(surface)) {
          return new Response("该模型不支持所选格式", { status: 400 });
        }

        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            try {
              // The model is chosen at runtime from the live catalog, so no single literal
              // contract applies; each payload uses only fields every text model on that surface accepts.
              const system =
                "你是“小怪”，一个友好、直接的 AI 助手。默认用简体中文回答，内容具体，可使用 Markdown。";
              const history = parsed.data.messages.map((m) => ({ role: m.role, content: m.content }));
              if (surface === "messages") {
                const stream = await streamMessage({
                  model: selected.id as "anthropic/claude-fable-5-1",
                  max_tokens: 8192,
                  system,
                  messages: history,
                });
                for await (const event of stream) {
                  if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
                    controller.enqueue(encoder.encode(event.delta.text));
                  }
                }
              } else if (surface === "responses") {
                const stream = await streamResponse({
                  model: selected.id as "openai/gpt-6.1-sol",
                  instructions: system,
                  input: history,
                });
                for await (const event of stream) {
                  if (event.type === "response.output_text.delta") {
                    controller.enqueue(encoder.encode(event.delta));
                  }
                }
              } else {
                const stream = await streamChatCompletion({
                  model: selected.id as "openai/gpt-6.1-sol",
                  messages: [{ role: "system", content: system }, ...history],
                });
                for await (const event of stream) {
                  const delta = event.choices?.[0]?.delta?.content;
                  if (typeof delta === "string" && delta) controller.enqueue(encoder.encode(delta));
                }
              }
            } catch (err) {
              controller.enqueue(encoder.encode(`\n\n> ⚠️ ${friendlyError(err)}`));
            } finally {
              controller.close();
            }
          },
        });
        return new Response(body, {
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
        });
      },
    },
  },
});
