// Converts the internal NDJSON event stream into the official wire format of the caller's protocol
// (OpenAI Chat / Responses SSE, Anthropic SSE, Gemini SSE, or a plain native JSON body).
import { isRecord, type UnknownRecord } from "@/lib/chat-types";

export function wantsNativeFormat(request: Request): boolean {
  const url = new URL(request.url);
  const q = url.searchParams.get("native") ?? url.searchParams.get("format");
  if (q === "1" || q === "true" || q === "native") return true;
  return (request.headers.get("x-response-format") ?? "").toLowerCase() === "native";
}

export function sseFrame(protocol: string, event: UnknownRecord): string {
  const type = typeof event["type"] === "string" ? event["type"] : undefined;
  if ((protocol === "anthropic" || protocol === "responses") && type) {
    return `event: ${type}\ndata: ${JSON.stringify(event)}\n\n`;
  }
  return `data: ${JSON.stringify(event)}\n\n`;
}

export function sseErrorFrame(protocol: string, evt: UnknownRecord): string {
  const err = isRecord(evt["error"]) ? evt["error"] : { message: evt["message"] };
  const inner = isRecord(err["error"]) ? err["error"] : err;
  if (protocol === "anthropic") {
    return sseFrame(protocol, { type: "error", error: inner });
  }
  if (protocol === "responses") {
    return sseFrame(protocol, {
      type: "error",
      code: inner["code"] ?? null,
      message: inner["message"] ?? evt["message"],
      param: inner["param"] ?? null,
    });
  }
  return `data: ${JSON.stringify({ error: inner })}\n\n`;
}

/** Transform an NDJSON body from handleChatRequest into native SSE. */
export function ndjsonToNativeSse(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let protocol = "chat";
  let buffer = "";
  let failed = false;
  const handle = (line: string, controller: TransformStreamDefaultController<Uint8Array>) => {
    if (!line.trim()) return;
    const evt: unknown = JSON.parse(line);
    if (!isRecord(evt)) return;
    if (evt["t"] === "meta" && typeof evt["protocol"] === "string") {
      protocol = evt["protocol"];
      if (typeof evt["surface"] === "string" && evt["bridged"] === true && protocol !== "gemini") {
        // Bridged calls stream the upstream surface's events.
        protocol = evt["surface"] === "messages" ? "anthropic" : evt["surface"] === "responses" ? "responses" : "chat";
      }
    } else if (evt["t"] === "raw" && isRecord(evt["event"])) {
      controller.enqueue(encoder.encode(sseFrame(protocol, evt["event"])));
    } else if (evt["t"] === "error") {
      failed = true;
      controller.enqueue(encoder.encode(sseErrorFrame(protocol, evt)));
    }
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const l of lines) handle(l, controller);
      },
      flush(controller) {
        handle(buffer, controller);
        if (protocol === "chat" && !failed) controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      },
    }),
  );
}

/** Non-streaming: pick the native response object out of the NDJSON events. */
export async function ndjsonToNativeJson(body: string): Promise<{ status: number; json: unknown }> {
  let response: unknown;
  for (const line of body.split("\n")) {
    if (!line.trim()) continue;
    const evt: unknown = JSON.parse(line);
    if (isRecord(evt) && evt["t"] === "response") response = evt["response"];
    if (isRecord(evt) && evt["t"] === "error") {
      return { status: typeof evt["status"] === "number" ? evt["status"] : 500, json: { error: evt["error"] ?? { message: evt["message"] } } };
    }
  }
  return { status: 200, json: response ?? {} };
}
