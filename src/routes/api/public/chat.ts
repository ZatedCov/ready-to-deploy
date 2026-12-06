import { createFileRoute } from "@tanstack/react-router";
import { handleChatRequest } from "@/routes/api/chat";
import { isRecord, type ProtocolMode, type UnknownRecord } from "@/lib/chat-types";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key",
};

async function tokenMatches(actual: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(actual)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

async function authorize(request: Request): Promise<Response | null> {
  const expected = process.env["CHAT_API_KEY"];
  if (!expected) {
    return Response.json(
      { error: { message: "CHAT_API_KEY 尚未配置。", type: "configuration_error" } },
      { status: 503, headers: CORS_HEADERS },
    );
  }
  const authorization = request.headers.get("Authorization");
  const actual = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length).trim()
    : (request.headers.get("X-API-Key")?.trim() ?? "");
  if (!actual || !(await tokenMatches(actual, expected))) {
    return Response.json(
      { error: { message: "请提供有效的 Bearer 接口密钥。", type: "authentication_error" } },
      { status: 401, headers: CORS_HEADERS },
    );
  }
  return null;
}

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
  const unauthorized = await authorize(request);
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
