import { createFileRoute } from "@tanstack/react-router";
import {
  GatewayError,
  generateChatCompletion,
  generateMessage,
  generateResponse,
  streamChatCompletion,
  streamMessage,
  streamResponse,
  type CallOptions,
  type GatewayStream,
} from "@lovable.dev/ai-gateway";
import { fetchChatModels, findChatModel } from "@/lib/models.server";
import {
  buildGeminiUsageMetadata,
  chatCompletionToGeminiResponse,
  extractThoughtSignature,
  formatProtocolError,
  mapFinishReasonToGemini,
  preferredProviderForProtocol,
  prepareUpstreamCall,
} from "@/lib/chat-payloads";
import {
  detectRequestProtocol,
  isProtocolId,
  isRecord,
  type ProtocolId,
  type ProtocolMode,
  type StreamEvent,
  type ToolCall,
  type UnknownRecord,
} from "@/lib/chat-types";

type DynamicJsonFn = (payload: UnknownRecord, options?: CallOptions) => Promise<UnknownRecord>;
type DynamicStreamFn = (
  payload: UnknownRecord,
  options?: CallOptions,
) => Promise<GatewayStream<UnknownRecord>>;

const callChatJson: DynamicJsonFn = (p, o) =>
  (generateChatCompletion as unknown as DynamicJsonFn)(p, o);
const callChatStream: DynamicStreamFn = (p, o) =>
  (streamChatCompletion as unknown as DynamicStreamFn)(p, o);
const callResponsesJson: DynamicJsonFn = (p, o) =>
  (generateResponse as unknown as DynamicJsonFn)(p, o);
const callResponsesStream: DynamicStreamFn = (p, o) =>
  (streamResponse as unknown as DynamicStreamFn)(p, o);
const callMessagesJson: DynamicJsonFn = (p, o) =>
  (generateMessage as unknown as DynamicJsonFn)(p, o);
const callMessagesStream: DynamicStreamFn = (p, o) =>
  (streamMessage as unknown as DynamicStreamFn)(p, o);

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function statusFromGatewayError(err: GatewayError): number {
  if (typeof err.httpStatus === "number" && err.httpStatus >= 400 && err.httpStatus <= 599) {
    return err.httpStatus;
  }
  switch (err.code) {
    case "request_rejected":
      return 400;
    case "authentication_error":
      return 401;
    case "payment_required":
      return 402;
    case "permission_denied":
      return 403;
    case "rate_limited":
      return 429;
    case "timeout":
      return 504;
    case "cancelled":
      return 499;
    case "network_error":
    case "invalid_response":
      return 502;
    default:
      return 500;
  }
}

function buildErrorInfo(
  err: unknown,
  protocol: ProtocolId,
): { status: number; message: string; retryAfterMs?: number; error: UnknownRecord } {
  if (err instanceof GatewayError) {
    console.error("AI gateway error", err.code, err.httpStatus, err.ids);
    const status = statusFromGatewayError(err);
    const friendly =
      status === 402
        ? "账号积分不足，请充值后再试。"
        : status === 429
          ? "请求太频繁，请稍后再试。"
          : status === 403
            ? "当前工作区无权访问该模型或操作。"
            : err.message;
    const message = friendly === err.message ? err.message : `${friendly}（${err.message}）`;
    const extra: Parameters<typeof formatProtocolError>[3] = {
      gatewayCode: err.code,
      ...(err.remote?.type ? { type: err.remote.type } : {}),
      ...(err.remote?.code !== undefined ? { code: err.remote.code } : {}),
      ...(err.remote?.param ? { param: err.remote.param } : {}),
      ...(typeof err.retryable === "boolean" ? { retryable: err.retryable } : {}),
      ...(typeof err.retryAfter === "number" ? { retryAfterMs: err.retryAfter } : {}),
      ...(err.ids ? { ids: { ...err.ids } } : {}),
      ...(err.recovery ? { recovery: { ...err.recovery } } : {}),
    };
    return {
      status,
      message,
      ...(typeof err.retryAfter === "number" ? { retryAfterMs: err.retryAfter } : {}),
      error: formatProtocolError(protocol, status, message, extra),
    };
  }
  console.error("Chat error", err);
  const message = err instanceof Error && err.message ? err.message : "请求处理失败，请稍后再试。";
  return {
    status: 500,
    message,
    error: formatProtocolError(protocol, 500, message),
  };
}

function errorResponseFromInfo(info: ReturnType<typeof buildErrorInfo>): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  if (info.retryAfterMs && info.retryAfterMs > 0) {
    headers.set("Retry-After", String(Math.ceil(info.retryAfterMs / 1000)));
  }
  return new Response(
    JSON.stringify({
      status: info.status,
      message: info.message,
      ...(info.retryAfterMs !== undefined ? { retryAfterMs: info.retryAfterMs } : {}),
      error: info.error,
    }),
    { status: info.status, headers },
  );
}

function jsonErrorResponse(
  protocol: ProtocolId,
  status: number,
  message: string,
  extra?: Parameters<typeof formatProtocolError>[3],
): Response {
  return errorResponseFromInfo({
    status,
    message,
    ...(typeof extra?.retryAfterMs === "number" ? { retryAfterMs: extra.retryAfterMs } : {}),
    error: formatProtocolError(protocol, status, message, extra),
  });
}

function safeJsonObject(raw: string): UnknownRecord {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : { value: parsed };
  } catch {
    return { raw };
  }
}

export async function handleChatRequest(request: Request): Promise<Response> {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonErrorResponse("chat-completions", 400, "请求体不是合法的 JSON。");
  }

  if (!isRecord(rawBody)) {
    return jsonErrorResponse("chat-completions", 400, "请求体必须是 JSON 对象。");
  }

  // Accept either `{ payload: {...}, protocol?: "auto" | ... }` or a raw native JSON body directly.
  let payload: UnknownRecord;
  let protocolOverride: ProtocolMode = "auto";
  if (isRecord(rawBody["payload"])) {
    payload = rawBody["payload"];
    const p = rawBody["protocol"];
    if (p === "auto" || isProtocolId(p)) protocolOverride = p;
  } else {
    payload = rawBody;
  }

  const initialProtocol = detectRequestProtocol(payload, { override: protocolOverride }).protocol;

  const requestedModel = typeof payload["model"] === "string" ? payload["model"].trim() : "";
  if (!requestedModel) {
    return jsonErrorResponse(initialProtocol, 400, '缺少必填字段 "model"。', { param: "model" });
  }

  let models;
  try {
    models = await fetchChatModels();
  } catch (err) {
    return errorResponseFromInfo(buildErrorInfo(err, initialProtocol));
  }

  const preferredProvider = preferredProviderForProtocol(initialProtocol);
  const selected = findChatModel(models, requestedModel, preferredProvider);
  if (!selected) {
    return jsonErrorResponse(
      initialProtocol,
      404,
      `模型 "${requestedModel}" 不在当前可用模型目录中，请检查模型 ID。`,
      { code: "model_not_found", param: "model" },
    );
  }

  const preparedResult = prepareUpstreamCall(payload, selected, protocolOverride);
  if (!preparedResult.ok) {
    return jsonErrorResponse(initialProtocol, 400, preparedResult.error);
  }
  const { protocol, surface, bridged, stream, upstreamPayload } = preparedResult.prepared;

  // Non-streaming mode: invoke upstream synchronously so upstream errors return exact HTTP status codes.
  if (!stream) {
    try {
      const opts: CallOptions = {};
      let nativeResult: UnknownRecord;
      if (surface === "messages") {
        nativeResult = await callMessagesJson(upstreamPayload, opts);
      } else if (surface === "responses") {
        nativeResult = await callResponsesJson(upstreamPayload, opts);
      } else {
        nativeResult = await callChatJson(upstreamPayload, opts);
      }

      const displayResponse =
        protocol === "gemini"
          ? chatCompletionToGeminiResponse(nativeResult, selected.id)
          : nativeResult;

      const events: StreamEvent[] = [
        { t: "meta", model: selected.id, protocol, surface, bridged, stream: false },
      ];

      if (surface === "messages") {
        const blocks = Array.isArray(nativeResult["content"]) ? nativeResult["content"] : [];
        for (const b of blocks) {
          if (!isRecord(b)) continue;
          if (b["type"] === "thinking" && typeof b["thinking"] === "string") {
            events.push({ t: "thinking", d: b["thinking"] });
          } else if (b["type"] === "text" && typeof b["text"] === "string") {
            events.push({ t: "text", d: b["text"] });
          } else if (b["type"] === "tool_use") {
            events.push({
              t: "tool_call",
              call: {
                id: asString(b["id"]) ?? `toolu_${events.length}`,
                name: asString(b["name"]) ?? "",
                arguments: JSON.stringify(b["input"] ?? {}),
              },
            });
          }
        }
        if (isRecord(nativeResult["usage"])) {
          events.push({ t: "usage", usage: nativeResult["usage"] });
        }
        events.push({ t: "response", response: displayResponse });
        const stopReason = asString(nativeResult["stop_reason"]);
        events.push({ t: "done", ...(stopReason ? { finishReason: stopReason } : {}) });
      } else if (surface === "responses") {
        const output = Array.isArray(nativeResult["output"]) ? nativeResult["output"] : [];
        for (const item of output) {
          if (!isRecord(item)) continue;
          if (item["type"] === "reasoning" && Array.isArray(item["summary"])) {
            for (const s of item["summary"]) {
              if (isRecord(s) && typeof s["text"] === "string") {
                events.push({ t: "thinking", d: s["text"] });
              }
            }
          } else if (item["type"] === "message" && Array.isArray(item["content"])) {
            for (const part of item["content"]) {
              if (isRecord(part) && typeof part["text"] === "string") {
                events.push({ t: "text", d: part["text"] });
              }
            }
          } else if (item["type"] === "function_call") {
            events.push({
              t: "tool_call",
              call: {
                id: asString(item["call_id"]) ?? asString(item["id"]) ?? `call_${events.length}`,
                name: asString(item["name"]) ?? "",
                arguments: asString(item["arguments"]) ?? "{}",
              },
            });
          }
        }
        if (isRecord(nativeResult["usage"])) {
          events.push({ t: "usage", usage: nativeResult["usage"] });
        }
        events.push({ t: "response", response: displayResponse });
        const status = asString(nativeResult["status"]);
        events.push({ t: "done", ...(status ? { finishReason: status } : {}) });
      } else {
        const choices = Array.isArray(nativeResult["choices"]) ? nativeResult["choices"] : [];
        const first = isRecord(choices[0]) ? choices[0] : undefined;
        const msg = first && isRecord(first["message"]) ? first["message"] : undefined;
        if (msg) {
          const reasoning = asString(msg["reasoning"]) ?? asString(msg["reasoning_content"]);
          if (reasoning) events.push({ t: "thinking", d: reasoning });
          if (typeof msg["content"] === "string" && msg["content"]) {
            events.push({ t: "text", d: msg["content"] });
          }
          if (Array.isArray(msg["tool_calls"])) {
            for (const tc of msg["tool_calls"]) {
              if (!isRecord(tc) || !isRecord(tc["function"])) continue;
              const sig = extractThoughtSignature(tc);
              events.push({
                t: "tool_call",
                call: {
                  id: asString(tc["id"]) ?? `call_${events.length}`,
                  name: asString(tc["function"]["name"]) ?? "",
                  arguments: asString(tc["function"]["arguments"]) ?? "{}",
                  ...(sig ? { thoughtSignature: sig } : {}),
                },
              });
            }
          }
        }
        if (isRecord(nativeResult["usage"])) {
          const usage =
            protocol === "gemini"
              ? (buildGeminiUsageMetadata(nativeResult["usage"]) ?? nativeResult["usage"])
              : nativeResult["usage"];
          events.push({ t: "usage", usage });
        }
        events.push({ t: "response", response: displayResponse });
        const fr = first ? asString(first["finish_reason"]) : undefined;
        events.push({
          t: "done",
          ...(fr
            ? { finishReason: protocol === "gemini" ? (mapFinishReasonToGemini(fr) ?? fr) : fr }
            : {}),
        });
      }

      const ndjson = events.map((e) => `${JSON.stringify(e)}\n`).join("");
      return new Response(ndjson, {
        status: 200,
        headers: {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    } catch (err) {
      const info = buildErrorInfo(err, protocol);
      const headers = new Headers({
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      if (info.retryAfterMs && info.retryAfterMs > 0) {
        headers.set("Retry-After", String(Math.ceil(info.retryAfterMs / 1000)));
      }
      return new Response(
        JSON.stringify({
          status: info.status,
          message: info.message,
          ...(info.retryAfterMs !== undefined ? { retryAfterMs: info.retryAfterMs } : {}),
          error: info.error,
        }),
        { status: info.status, headers },
      );
    }
  }

  // Streaming mode: open upstream stream BEFORE returning 200 so pre-stream errors (400/402/403/429)
  // come back with their exact HTTP status code and protocol-native error JSON!
  let upstreamStream: GatewayStream<UnknownRecord>;
  try {
    const opts: CallOptions = {};
    if (surface === "messages") {
      upstreamStream = await callMessagesStream(upstreamPayload, opts);
    } else if (surface === "responses") {
      upstreamStream = await callResponsesStream(upstreamPayload, opts);
    } else {
      upstreamStream = await callChatStream(upstreamPayload, opts);
    }
  } catch (err) {
    const info = buildErrorInfo(err, protocol);
    const headers = new Headers({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    if (info.retryAfterMs && info.retryAfterMs > 0) {
      headers.set("Retry-After", String(Math.ceil(info.retryAfterMs / 1000)));
    }
    return new Response(
      JSON.stringify({
        status: info.status,
        message: info.message,
        ...(info.retryAfterMs !== undefined ? { retryAfterMs: info.retryAfterMs } : {}),
        error: info.error,
      }),
      { status: info.status, headers },
    );
  }

  const encoder = new TextEncoder();
  // readyto-deferred-cancel:v1
  let downstreamClosed = request.signal.aborted;
  const onDownstreamClose = () => { downstreamClosed = true; };
  request.signal.addEventListener("abort", onDownstreamClose, { once: true });
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: StreamEvent) => {
        if (downstreamClosed) return;
        controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };

      emit({ t: "meta", model: selected.id, protocol, surface, bridged, stream: true });

      try {
        if (surface === "messages") {
          const pendingTools = new Map<number, ToolCall>();
          let msgId = "";
          let msgModel = selected.id;
          let fullText = "";
          let fullThinking = "";
          const completedCalls: ToolCall[] = [];
          let usage: UnknownRecord = {};
          let stopReason: string | undefined;

          for await (const event of upstreamStream) {
            if (downstreamClosed) break;
            emit({ t: "raw", event });
            const type = asString(event["type"]);

            if (type === "message_start" && isRecord(event["message"])) {
              const m = event["message"];
              msgId = asString(m["id"]) ?? msgId;
              msgModel = asString(m["model"]) ?? msgModel;
              if (isRecord(m["usage"])) {
                usage = { ...usage, ...m["usage"] };
                emit({ t: "usage", usage });
              }
            } else if (type === "content_block_start" && isRecord(event["content_block"])) {
              const block = event["content_block"];
              const idx = asNumber(event["index"]) ?? 0;
              if (block["type"] === "tool_use") {
                const call: ToolCall = {
                  id: asString(block["id"]) ?? `toolu_${idx}`,
                  name: asString(block["name"]) ?? "",
                  arguments: "",
                };
                pendingTools.set(idx, call);
                emit({ t: "tool_call_delta", index: idx, id: call.id, name: call.name });
              }
            } else if (type === "content_block_delta" && isRecord(event["delta"])) {
              const delta = event["delta"];
              const deltaType = asString(delta["type"]);
              const idx = asNumber(event["index"]) ?? 0;
              if (deltaType === "text_delta" && typeof delta["text"] === "string") {
                fullText += delta["text"];
                emit({ t: "text", d: delta["text"] });
              } else if (deltaType === "thinking_delta" && typeof delta["thinking"] === "string") {
                fullThinking += delta["thinking"];
                emit({ t: "thinking", d: delta["thinking"] });
              } else if (
                deltaType === "input_json_delta" &&
                typeof delta["partial_json"] === "string"
              ) {
                const call = pendingTools.get(idx);
                if (call) {
                  call.arguments += delta["partial_json"];
                  emit({
                    t: "tool_call_delta",
                    index: idx,
                    id: call.id,
                    name: call.name,
                    argumentsDelta: delta["partial_json"],
                  });
                }
              }
            } else if (type === "content_block_stop") {
              const idx = asNumber(event["index"]) ?? 0;
              const call = pendingTools.get(idx);
              if (call) {
                pendingTools.delete(idx);
                const finalized = { ...call, arguments: call.arguments || "{}" };
                completedCalls.push(finalized);
                emit({ t: "tool_call", call: finalized });
              }
            } else if (type === "message_delta") {
              if (isRecord(event["delta"])) {
                stopReason = asString(event["delta"]["stop_reason"]) ?? stopReason;
              }
              if (isRecord(event["usage"])) {
                usage = { ...usage, ...event["usage"] };
                emit({ t: "usage", usage });
              }
            }
          }

          const contentBlocks: UnknownRecord[] = [];
          if (fullThinking) contentBlocks.push({ type: "thinking", thinking: fullThinking });
          if (fullText) contentBlocks.push({ type: "text", text: fullText });
          for (const c of completedCalls) {
            contentBlocks.push({
              type: "tool_use",
              id: c.id,
              name: c.name,
              input: safeJsonObject(c.arguments),
            });
          }

          emit({
            t: "response",
            response: {
              id: msgId || `msg_${crypto.randomUUID().slice(0, 12)}`,
              type: "message",
              role: "assistant",
              model: msgModel,
              content: contentBlocks,
              stop_reason: stopReason ?? null,
              ...(Object.keys(usage).length ? { usage } : {}),
            },
          });
          emit({ t: "done", ...(stopReason ? { finishReason: stopReason } : {}) });
        } else if (surface === "responses") {
          const pendingCalls = new Map<number, ToolCall>();
          let finalResponseObj: UnknownRecord | undefined;
          let finishReason: string | undefined;

          for await (const event of upstreamStream) {
            if (downstreamClosed) break;
            emit({ t: "raw", event });
            const type = asString(event["type"]);

            if (type === "response.output_text.delta" && typeof event["delta"] === "string") {
              emit({ t: "text", d: event["delta"] });
            } else if (
              (type === "response.reasoning_summary_text.delta" ||
                type === "response.reasoning_text.delta") &&
              typeof event["delta"] === "string"
            ) {
              emit({ t: "thinking", d: event["delta"] });
            } else if (type === "response.output_item.added" && isRecord(event["item"])) {
              const item = event["item"];
              if (item["type"] === "function_call") {
                const idx = asNumber(event["output_index"]) ?? pendingCalls.size;
                const call: ToolCall = {
                  id: asString(item["call_id"]) ?? asString(item["id"]) ?? `call_${idx}`,
                  name: asString(item["name"]) ?? "",
                  arguments: asString(item["arguments"]) ?? "",
                };
                pendingCalls.set(idx, call);
                emit({ t: "tool_call_delta", index: idx, id: call.id, name: call.name });
              }
            } else if (
              type === "response.function_call_arguments.delta" &&
              typeof event["delta"] === "string"
            ) {
              const idx = asNumber(event["output_index"]) ?? 0;
              const call = pendingCalls.get(idx);
              if (call) {
                call.arguments += event["delta"];
                emit({
                  t: "tool_call_delta",
                  index: idx,
                  id: call.id,
                  name: call.name,
                  argumentsDelta: event["delta"],
                });
              }
            } else if (type === "response.output_item.done" && isRecord(event["item"])) {
              const item = event["item"];
              if (item["type"] === "function_call") {
                const idx = asNumber(event["output_index"]) ?? 0;
                pendingCalls.delete(idx);
                emit({
                  t: "tool_call",
                  call: {
                    id: asString(item["call_id"]) ?? asString(item["id"]) ?? `call_${idx}`,
                    name: asString(item["name"]) ?? "",
                    arguments: asString(item["arguments"]) || "{}",
                  },
                });
              }
            } else if (
              (type === "response.completed" ||
                type === "response.incomplete" ||
                type === "response.failed") &&
              isRecord(event["response"])
            ) {
              finalResponseObj = event["response"];
              finishReason = asString(finalResponseObj["status"]);
              if (isRecord(finalResponseObj["usage"])) {
                emit({ t: "usage", usage: finalResponseObj["usage"] });
              }
            }
          }

          if (finalResponseObj) {
            emit({ t: "response", response: finalResponseObj });
          }
          emit({ t: "done", ...(finishReason ? { finishReason } : {}) });
        } else {
          // chat-completions surface (covers native OpenAI Chat Completions AND Gemini native!)
          const pendingTools = new Map<number, ToolCall>();
          let respId = "";
          let respModel = selected.id;
          let fullText = "";
          let fullThinking = "";
          let finishReason: string | undefined;
          let lastUsage: UnknownRecord | undefined;

          for await (const event of upstreamStream) {
            if (downstreamClosed) break;
            respId = asString(event["id"]) ?? respId;
            respModel = asString(event["model"]) ?? respModel;

            if (isRecord(event["usage"])) {
              lastUsage = event["usage"];
              const emitUsage =
                protocol === "gemini"
                  ? (buildGeminiUsageMetadata(lastUsage) ?? lastUsage)
                  : lastUsage;
              emit({ t: "usage", usage: emitUsage });
            }

            const choices = Array.isArray(event["choices"]) ? event["choices"] : [];
            const choice = isRecord(choices[0]) ? choices[0] : undefined;
            const delta = choice && isRecord(choice["delta"]) ? choice["delta"] : undefined;

            const geminiParts: UnknownRecord[] = [];

            if (delta) {
              const reasoning =
                asString(delta["reasoning"]) ?? asString(delta["reasoning_content"]);
              if (reasoning) {
                fullThinking += reasoning;
                emit({ t: "thinking", d: reasoning });
                geminiParts.push({ text: reasoning, thought: true });
              }
              const text = asString(delta["content"]);
              if (text) {
                fullText += text;
                emit({ t: "text", d: text });
                geminiParts.push({ text });
              }
              if (Array.isArray(delta["tool_calls"])) {
                for (const rawTc of delta["tool_calls"]) {
                  if (!isRecord(rawTc)) continue;
                  const idx = asNumber(rawTc["index"]) ?? 0;
                  const existing = pendingTools.get(idx) ?? { id: "", name: "", arguments: "" };
                  const tcId = asString(rawTc["id"]);
                  if (tcId) existing.id = tcId;
                  const sig = extractThoughtSignature(rawTc);
                  if (sig) existing.thoughtSignature = sig;
                  const fn = isRecord(rawTc["function"]) ? rawTc["function"] : undefined;
                  const nameDelta = fn ? asString(fn["name"]) : undefined;
                  const argsDelta = fn ? asString(fn["arguments"]) : undefined;
                  if (nameDelta) existing.name += nameDelta;
                  if (argsDelta) existing.arguments += argsDelta;
                  pendingTools.set(idx, existing);
                  emit({
                    t: "tool_call_delta",
                    index: idx,
                    ...(existing.id ? { id: existing.id } : {}),
                    ...(existing.name ? { name: existing.name } : {}),
                    ...(argsDelta ? { argumentsDelta: argsDelta } : {}),
                  });
                }
              }
            }

            if (choice && typeof choice["finish_reason"] === "string" && choice["finish_reason"]) {
              finishReason = choice["finish_reason"];
            }

            if (protocol === "gemini") {
              if (geminiParts.length > 0) {
                emit({
                  t: "raw",
                  event: {
                    candidates: [{ content: { role: "model", parts: geminiParts }, index: 0 }],
                    modelVersion: respModel,
                    ...(respId ? { responseId: respId } : {}),
                  },
                });
              }
            } else {
              emit({ t: "raw", event });
            }
          }

          const completedCalls: ToolCall[] = [];
          for (const [idx, tc] of [...pendingTools.entries()].sort((a, b) => a[0] - b[0])) {
            const finalized: ToolCall = {
              id: tc.id || `call_${idx}`,
              name: tc.name,
              arguments: tc.arguments || "{}",
              ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
            };
            completedCalls.push(finalized);
            emit({ t: "tool_call", call: finalized });
          }

          const assembledChat: UnknownRecord = {
            id: respId || `chatcmpl-${crypto.randomUUID().slice(0, 12)}`,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: respModel,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: fullText || (completedCalls.length ? null : ""),
                  ...(fullThinking ? { reasoning_content: fullThinking } : {}),
                  ...(completedCalls.length
                    ? {
                        tool_calls: completedCalls.map((c) => ({
                          id: c.id,
                          type: "function",
                          function: { name: c.name, arguments: c.arguments },
                          ...(c.thoughtSignature
                            ? {
                                extra_content: {
                                  google: { thought_signature: c.thoughtSignature },
                                },
                              }
                            : {}),
                        })),
                      }
                    : {}),
                },
                finish_reason: finishReason ?? "stop",
              },
            ],
            ...(lastUsage ? { usage: lastUsage } : {}),
          };

          if (protocol === "gemini") {
            const geminiFinal = chatCompletionToGeminiResponse(assembledChat, respModel);
            // Emit final Gemini SSE chunk containing tool calls + finishReason + usageMetadata
            emit({ t: "raw", event: geminiFinal });
            emit({ t: "response", response: geminiFinal });
            const geminiFinish = mapFinishReasonToGemini(finishReason) ?? "STOP";
            emit({ t: "done", finishReason: geminiFinish });
          } else {
            emit({ t: "response", response: assembledChat });
            emit({ t: "done", ...(finishReason ? { finishReason } : {}) });
          }
        }
      } catch (err) {
        const info = buildErrorInfo(err, protocol);
        emit({
          t: "error",
          status: info.status,
          message: info.message,
          ...(info.retryAfterMs !== undefined ? { retryAfterMs: info.retryAfterMs } : {}),
          error: info.error,
        });
      } finally {
        request.signal.removeEventListener("abort", onDownstreamClose);
        try { controller.close(); } catch { /* Downstream already closed. */ }
      }
    },
    cancel() {
      downstreamClosed = true;
      request.signal.removeEventListener("abort", onDownstreamClose);
    },
  });

  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export const Route = createFileRoute("/api/chat")({
  server: {
    handlers: {
      POST: ({ request }) => handleChatRequest(request),
    },
  },
});
