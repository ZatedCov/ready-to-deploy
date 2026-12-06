import { createFileRoute } from "@tanstack/react-router";
import { handleChatRequest } from "@/routes/api/chat";
import { isRecord, type ProtocolMode, type UnknownRecord } from "@/lib/chat-types";
import { ndjsonToNativeJson, ndjsonToNativeSse, wantsNativeFormat } from "@/lib/native-sse";
import { authorizePublicApiRequest, PUBLIC_API_CORS_HEADERS } from "@/lib/public-api";

const CORS_HEADERS = PUBLIC_API_CORS_HEADERS;

function downstreamRequest(url: string, payload: unknown, protocol: ProtocolMode, signal: AbortSignal) {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ payload, protocol }),
    signal,
  });
}

function errorPayload(raw: string, status: number): { message: string; error: UnknownRecord } {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) {
      const nativeError = isRecord(parsed["error"]) ? parsed["error"] : parsed;
      return {
        message:
          typeof parsed["message"] === "string"
            ? parsed["message"]
            : typeof nativeError["message"] === "string"
              ? nativeError["message"]
              : `HTTP ${status}`,
        error: nativeError,
      };
    }
  } catch {
    // Preserve non-JSON upstream errors as text instead of dropping them.
  }
  return { message: raw || `HTTP ${status}`, error: { message: raw || `HTTP ${status}`, status } };
}

async function handleBatch(
  request: Request,
  payloads: unknown[],
  protocol: ProtocolMode,
): Promise<Response> {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const emit = (requestIndex: number, event: UnknownRecord) => {
        controller.enqueue(
          encoder.encode(
            `${JSON.stringify({ requestId: `req_${requestIndex}`, requestIndex, event })}\n`,
          ),
        );
      };

      const run = async (payload: unknown, offset: number) => {
        const requestIndex = offset + 1;
        try {
          const response = await handleChatRequest(
            downstreamRequest(request.url, payload, protocol, request.signal),
          );
          if (!response.ok) {
            const details = errorPayload(await response.text(), response.status);
            emit(requestIndex, {
              t: "error",
              status: response.status,
              message: details.message,
              error: details.error,
            });
            return;
          }
          if (!response.body) {
            emit(requestIndex, {
              t: "error",
              status: 502,
              message: "上游没有返回响应体。",
              error: { message: "上游没有返回响应体。", type: "empty_upstream_response" },
            });
            return;
          }

          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
              if (!line.trim()) continue;
              const event: unknown = JSON.parse(line);
              if (isRecord(event)) emit(requestIndex, event);
            }
          }
          if (buffer.trim()) {
            const event: unknown = JSON.parse(buffer);
            if (isRecord(event)) emit(requestIndex, event);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : "请求处理失败。";
          emit(requestIndex, {
            t: "error",
            status: 500,
            message,
            error: { message, type: "batch_request_error" },
          });
        }
      };

      void Promise.all(payloads.map((payload, index) => run(payload, index))).finally(() => {
        controller.close();
      });
    },
  });

  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

export async function handlePublicChatRequest(request: Request): Promise<Response> {
  const unauthorized = await authorizePublicApiRequest(request);
  if (unauthorized) return unauthorized;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return Response.json(
      { error: { message: "请求体必须是合法 JSON。", type: "invalid_request_error" } },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  const protocol: ProtocolMode =
    isRecord(raw) && (raw["protocol"] === "auto" || typeof raw["protocol"] === "string")
      ? (raw["protocol"] as ProtocolMode)
      : "auto";
  const payloads = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw["payload"])
      ? raw["payload"]
      : null;

  if (payloads) {
    if (payloads.length === 0) {
      return Response.json(
        { error: { message: "请求数组不能为空。", type: "invalid_request_error" } },
        { status: 400, headers: CORS_HEADERS },
      );
    }
    return handleBatch(request, payloads, protocol);
  }

  const singleRequest = new Request(request.url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(raw),
    signal: request.signal,
  });
  const response = await handleChatRequest(singleRequest);
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(CORS_HEADERS)) headers.set(name, value);
  const contentType = headers.get("content-type") ?? "";
  if (response.ok && wantsNativeFormat(request) && contentType.includes("ndjson")) {
    const streaming = !(isRecord(raw) && raw["stream"] === false) && !(isRecord(raw) && isRecord(raw["payload"]) && raw["payload"]["stream"] === false);
    if (streaming && response.body) {
      headers.set("Content-Type", "text/event-stream; charset=utf-8");
      headers.set("Cache-Control", "no-cache");
      headers.set("X-Accel-Buffering", "no");
      return new Response(ndjsonToNativeSse(response.body), { status: 200, headers });
    }
    const native = await ndjsonToNativeJson(await response.text());
    headers.set("Content-Type", "application/json; charset=utf-8");
    return new Response(JSON.stringify(native.json), { status: native.status, headers });
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export const Route = createFileRoute("/api/public/chat")({
  server: {
    handlers: {
      POST: ({ request }) => handlePublicChatRequest(request),
      OPTIONS: () => new Response(null, { status: 204, headers: CORS_HEADERS }),
    },
  },
});
