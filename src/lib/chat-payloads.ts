// Gateway-native precision request preparers, cross-protocol translators,
// response converters, and protocol-native error formatters.
import {
  detectRequestProtocol,
  isRecord,
  type ProtocolId,
  type ProtocolMode,
  type SurfaceId,
  type UnknownRecord,
} from "./chat-types";
import type { ChatModelOption } from "./models.server";

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function pickField(obj: UnknownRecord, camel: string, snake: string): unknown {
  return obj[camel] !== undefined ? obj[camel] : obj[snake];
}

function safeParseJsonObject(raw: unknown): UnknownRecord {
  if (isRecord(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : { value: parsed };
  } catch {
    return { raw };
  }
}

/* ==================== Gemini Schema & Request/Response Translators ==================== */

const GEMINI_TYPE_MAP: Record<string, string> = {
  STRING: "string",
  NUMBER: "number",
  INTEGER: "integer",
  BOOLEAN: "boolean",
  ARRAY: "array",
  OBJECT: "object",
  NULL: "null",
};

export function normalizeGeminiSchema(schema: unknown): UnknownRecord | undefined {
  if (!isRecord(schema)) return undefined;
  const out: UnknownRecord = {};
  for (const [key, rawValue] of Object.entries(schema)) {
    if (key === "propertyOrdering" || key === "nullable") continue;
    if (key === "type") {
      if (typeof rawValue === "string") {
        const mapped = GEMINI_TYPE_MAP[rawValue.toUpperCase()] ?? rawValue.toLowerCase();
        if (mapped !== "type_unspecified") out["type"] = mapped;
      } else if (Array.isArray(rawValue)) {
        out["type"] = rawValue
          .filter((item): item is string => typeof item === "string")
          .map((item) => GEMINI_TYPE_MAP[item.toUpperCase()] ?? item.toLowerCase())
          .filter((item) => item !== "type_unspecified");
      }
      continue;
    }
    if (key === "properties" && isRecord(rawValue)) {
      const props: UnknownRecord = {};
      for (const [propName, propSchema] of Object.entries(rawValue)) {
        props[propName] = normalizeGeminiSchema(propSchema) ?? propSchema;
      }
      out["properties"] = props;
      continue;
    }
    if (key === "items") {
      out["items"] = Array.isArray(rawValue)
        ? rawValue.map((item) => normalizeGeminiSchema(item) ?? item)
        : (normalizeGeminiSchema(rawValue) ?? rawValue);
      continue;
    }
    if (key === "anyOf" || key === "oneOf" || key === "allOf" || key === "prefixItems") {
      if (Array.isArray(rawValue)) {
        out[key] = rawValue.map((item) => normalizeGeminiSchema(item) ?? item);
      }
      continue;
    }
    if ((key === "$defs" || key === "definitions") && isRecord(rawValue)) {
      const defs: UnknownRecord = {};
      for (const [defName, defSchema] of Object.entries(rawValue)) {
        defs[defName] = normalizeGeminiSchema(defSchema) ?? defSchema;
      }
      out[key] = defs;
      continue;
    }
    if (key === "additionalProperties" && isRecord(rawValue)) {
      out["additionalProperties"] = normalizeGeminiSchema(rawValue) ?? rawValue;
      continue;
    }
    out[key] = rawValue;
  }
  if (schema["nullable"] === true && typeof out["type"] === "string" && out["type"] !== "null") {
    out["type"] = [out["type"], "null"];
  }
  return out;
}

function extractGeminiSystemText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!isRecord(content)) return "";
  const parts = content["parts"];
  if (!Array.isArray(parts)) return "";
  return parts
    .map((p) => (isRecord(p) && typeof p["text"] === "string" ? p["text"] : ""))
    .filter(Boolean)
    .join("\n");
}

function geminiPartToOpenAIPart(part: UnknownRecord): UnknownRecord | null {
  const text = asString(part["text"]);
  if (text !== undefined) {
    if (part["thought"] === true) return null;
    return { type: "text", text };
  }
  const inlineData = pickField(part, "inlineData", "inline_data");
  if (isRecord(inlineData)) {
    const mimeType =
      asString(pickField(inlineData, "mimeType", "mime_type")) ?? "application/octet-stream";
    const data = asString(inlineData["data"]) ?? "";
    if (mimeType.startsWith("image/")) {
      return { type: "image_url", image_url: { url: `data:${mimeType};base64,${data}` } };
    }
    if (mimeType.includes("wav") || mimeType.includes("mp3") || mimeType.includes("mpeg")) {
      return {
        type: "input_audio",
        input_audio: { data, format: mimeType.includes("wav") ? "wav" : "mp3" },
      };
    }
    return {
      type: "file",
      file: {
        file_data: `data:${mimeType};base64,${data}`,
        filename: `attachment.${mimeType.split("/")[1] ?? "bin"}`,
      },
    };
  }
  const fileData = pickField(part, "fileData", "file_data");
  if (isRecord(fileData)) {
    const mimeType = asString(pickField(fileData, "mimeType", "mime_type")) ?? "";
    const fileUri = asString(pickField(fileData, "fileUri", "file_uri")) ?? "";
    if (!fileUri) return null;
    if (mimeType.startsWith("image/") || /\.(png|jpe?g|gif|webp)(\?|$)/i.test(fileUri)) {
      return { type: "image_url", image_url: { url: fileUri } };
    }
    return { type: "file", file: { file_id: fileUri } };
  }
  return null;
}

function simplifyParts(parts: UnknownRecord[]): string | UnknownRecord[] {
  if (parts.length === 0) return "";
  if (parts.every((p) => p["type"] === "text" && typeof p["text"] === "string")) {
    return parts.map((p) => String(p["text"])).join("");
  }
  return parts;
}

export function geminiRequestToChatPayload(body: UnknownRecord, modelId: string): UnknownRecord {
  const messages: UnknownRecord[] = [];
  const pendingCallsByName = new Map<string, string[]>();
  let callCounter = 0;

  const sysText = extractGeminiSystemText(
    pickField(body, "systemInstruction", "system_instruction"),
  );
  if (sysText) messages.push({ role: "system", content: sysText });

  const rawContents = body["contents"];
  const contentsList = Array.isArray(rawContents)
    ? rawContents
    : isRecord(rawContents)
      ? [rawContents]
      : [];

  for (const item of contentsList) {
    if (!isRecord(item)) continue;
    const rawRole = asString(item["role"]) ?? "user";
    const parts = Array.isArray(item["parts"]) ? item["parts"].filter(isRecord) : [];

    if (rawRole === "model" || rawRole === "assistant") {
      const contentParts: UnknownRecord[] = [];
      const toolCalls: UnknownRecord[] = [];
      for (const part of parts) {
        const fnCall = pickField(part, "functionCall", "function_call");
        if (isRecord(fnCall)) {
          const name = asString(fnCall["name"]) ?? "function";
          const explicitId = asString(fnCall["id"]);
          const id = explicitId || `call_${++callCounter}`;
          const queue = pendingCallsByName.get(name) ?? [];
          queue.push(id);
          pendingCallsByName.set(name, queue);

          const argsObj = fnCall["args"];
          const tc: UnknownRecord = {
            id,
            type: "function",
            function: {
              name,
              arguments: typeof argsObj === "string" ? argsObj : JSON.stringify(argsObj ?? {}),
            },
          };
          const thoughtSig = asString(pickField(part, "thoughtSignature", "thought_signature"));
          if (thoughtSig) {
            tc["extra_content"] = { google: { thought_signature: thoughtSig } };
          }
          toolCalls.push(tc);
          continue;
        }
        const converted = geminiPartToOpenAIPart(part);
        if (converted) contentParts.push(converted);
      }

      const assistantMsg: UnknownRecord = {
        role: "assistant",
        content: contentParts.length ? simplifyParts(contentParts) : toolCalls.length ? null : "",
      };
      if (toolCalls.length) assistantMsg["tool_calls"] = toolCalls;
      messages.push(assistantMsg);
    } else {
      const toolResults: UnknownRecord[] = [];
      const userParts: UnknownRecord[] = [];
      for (const part of parts) {
        const fnResp = pickField(part, "functionResponse", "function_response");
        if (isRecord(fnResp)) {
          const name = asString(fnResp["name"]) ?? "function";
          const explicitId = asString(fnResp["id"]);
          const queue = pendingCallsByName.get(name);
          let toolCallId: string;
          if (explicitId) {
            toolCallId = explicitId;
            if (queue) {
              const idx = queue.indexOf(explicitId);
              if (idx !== -1) queue.splice(idx, 1);
            }
          } else if (queue && queue.length > 0) {
            toolCallId = queue.shift() ?? `call_${++callCounter}`;
          } else {
            toolCallId = `call_${++callCounter}`;
          }
          const rawResp = fnResp["response"];
          toolResults.push({
            role: "tool",
            tool_call_id: toolCallId,
            content: typeof rawResp === "string" ? rawResp : JSON.stringify(rawResp ?? {}),
          });
          continue;
        }
        const converted = geminiPartToOpenAIPart(part);
        if (converted) userParts.push(converted);
      }
      for (const tr of toolResults) messages.push(tr);
      if (userParts.length > 0 || toolResults.length === 0) {
        messages.push({ role: "user", content: simplifyParts(userParts) });
      }
    }
  }

  const payload: UnknownRecord = { model: modelId, messages };

  if (Array.isArray(body["tools"])) {
    const openAITools: UnknownRecord[] = [];
    for (const entry of body["tools"]) {
      if (!isRecord(entry)) continue;
      const fnDecls = pickField(entry, "functionDeclarations", "function_declarations");
      if (Array.isArray(fnDecls)) {
        for (const decl of fnDecls) {
          if (!isRecord(decl)) continue;
          const name = asString(decl["name"]);
          if (!name) continue;
          const fnDef: UnknownRecord = { name };
          const desc = asString(decl["description"]);
          if (desc !== undefined) fnDef["description"] = desc;
          const normalized = normalizeGeminiSchema(
            decl["parameters"] ?? pickField(decl, "parametersJsonSchema", "parameters_json_schema"),
          );
          if (normalized) {
            if (normalized["type"] === "object" && !normalized["properties"]) {
              normalized["properties"] = {};
            }
            fnDef["parameters"] = normalized;
          }
          openAITools.push({ type: "function", function: fnDef });
        }
      }
      if (
        pickField(entry, "googleSearch", "google_search") !== undefined ||
        pickField(entry, "googleSearchRetrieval", "google_search_retrieval") !== undefined
      ) {
        openAITools.push({ type: "google_search" });
      }
    }
    if (openAITools.length) payload["tools"] = openAITools;
  }

  const toolConfig = pickField(body, "toolConfig", "tool_config");
  if (isRecord(toolConfig)) {
    const fnConfig = pickField(toolConfig, "functionCallingConfig", "function_calling_config");
    if (isRecord(fnConfig)) {
      const mode = asString(fnConfig["mode"])?.toUpperCase();
      const allowed = pickField(fnConfig, "allowedFunctionNames", "allowed_function_names");
      if (mode === "NONE") payload["tool_choice"] = "none";
      else if (mode === "AUTO") payload["tool_choice"] = "auto";
      else if (mode === "ANY") {
        if (Array.isArray(allowed) && allowed.length === 1 && typeof allowed[0] === "string") {
          payload["tool_choice"] = { type: "function", function: { name: allowed[0] } };
        } else {
          payload["tool_choice"] = "required";
        }
      }
    }
  }

  const genConfig = pickField(body, "generationConfig", "generation_config");
  if (isRecord(genConfig)) {
    const temperature = asNumber(genConfig["temperature"]);
    if (temperature !== undefined) payload["temperature"] = temperature;
    const topP = asNumber(pickField(genConfig, "topP", "top_p"));
    if (topP !== undefined) payload["top_p"] = topP;
    const topK = asNumber(pickField(genConfig, "topK", "top_k"));
    if (topK !== undefined && !modelId.startsWith("openai/")) payload["top_k"] = topK;
    const maxTokens = asNumber(pickField(genConfig, "maxOutputTokens", "max_output_tokens"));
    if (maxTokens !== undefined) {
      if (modelId.startsWith("openai/")) payload["max_completion_tokens"] = maxTokens;
      else payload["max_tokens"] = maxTokens;
    }
    const stopSeqs = pickField(genConfig, "stopSequences", "stop_sequences");
    if (Array.isArray(stopSeqs) && stopSeqs.length) {
      payload["stop"] = stopSeqs.filter((s): s is string => typeof s === "string");
    }
    const candidateCount = asNumber(pickField(genConfig, "candidateCount", "candidate_count"));
    if (candidateCount !== undefined) payload["n"] = candidateCount;
    const seed = asNumber(genConfig["seed"]);
    if (seed !== undefined) payload["seed"] = seed;
    const presence = asNumber(pickField(genConfig, "presencePenalty", "presence_penalty"));
    if (presence !== undefined) payload["presence_penalty"] = presence;
    const frequency = asNumber(pickField(genConfig, "frequencyPenalty", "frequency_penalty"));
    if (frequency !== undefined) payload["frequency_penalty"] = frequency;

    const respMime = asString(pickField(genConfig, "responseMimeType", "response_mime_type"));
    const respSchema = normalizeGeminiSchema(
      pickField(genConfig, "responseSchema", "response_schema") ??
        pickField(genConfig, "responseJsonSchema", "response_json_schema"),
    );
    if (respSchema) {
      payload["response_format"] = {
        type: "json_schema",
        json_schema: { name: "gemini_response", schema: respSchema },
      };
    } else if (respMime === "application/json") {
      payload["response_format"] = { type: "json_object" };
    }

    const thinking = pickField(genConfig, "thinkingConfig", "thinking_config");
    if (isRecord(thinking)) {
      const level = asString(pickField(thinking, "thinkingLevel", "thinking_level"))?.toLowerCase();
      if (level === "minimal" || level === "low" || level === "medium" || level === "high") {
        payload["reasoning_effort"] = level;
      } else if (level === "none") {
        payload["reasoning_effort"] = "none";
      } else {
        const budget = asNumber(pickField(thinking, "thinkingBudget", "thinking_budget"));
        // Gemini's -1 means dynamic thinking; it must not become OpenAI's "none".
        if (budget === 0) payload["reasoning_effort"] = "none";
        else if (budget !== undefined && budget > 0) {
          payload["reasoning_effort"] =
            budget <= 2048 ? "low" : budget <= 8192 ? "medium" : "high";
        }
      }
    }
  }

  return payload;
}

export function mapFinishReasonToGemini(reason: unknown): string | undefined {
  if (typeof reason !== "string" || !reason) return undefined;
  switch (reason) {
    case "stop":
    case "tool_calls":
    case "function_call":
      return "STOP";
    case "length":
      return "MAX_TOKENS";
    case "content_filter":
      return "SAFETY";
    default:
      return "OTHER";
  }
}

export function extractThoughtSignature(toolCall: UnknownRecord): string | undefined {
  const direct = asString(toolCall["thought_signature"]);
  if (direct) return direct;
  const extra = toolCall["extra_content"];
  if (isRecord(extra) && isRecord(extra["google"])) {
    return asString(extra["google"]["thought_signature"]);
  }
  return undefined;
}

export function buildGeminiUsageMetadata(usage: unknown): UnknownRecord | undefined {
  if (!isRecord(usage)) return undefined;
  const prompt = asNumber(usage["prompt_tokens"]) ?? 0;
  const completion = asNumber(usage["completion_tokens"]) ?? 0;
  const total = asNumber(usage["total_tokens"]) ?? prompt + completion;
  const meta: UnknownRecord = {
    promptTokenCount: prompt,
    candidatesTokenCount: completion,
    totalTokenCount: total,
  };
  if (isRecord(usage["completion_tokens_details"])) {
    const thoughts = asNumber(usage["completion_tokens_details"]["reasoning_tokens"]);
    if (thoughts !== undefined) meta["thoughtsTokenCount"] = thoughts;
  }
  if (isRecord(usage["prompt_tokens_details"])) {
    const cached = asNumber(usage["prompt_tokens_details"]["cached_tokens"]);
    if (cached !== undefined) meta["cachedContentTokenCount"] = cached;
  }
  return meta;
}

export function chatCompletionToGeminiResponse(
  completion: UnknownRecord,
  fallbackModel: string,
): UnknownRecord {
  const rawChoices = Array.isArray(completion["choices"]) ? completion["choices"] : [];
  const candidates: UnknownRecord[] = [];
  for (const choice of rawChoices) {
    if (!isRecord(choice)) continue;
    const message = isRecord(choice["message"]) ? choice["message"] : {};
    const parts: UnknownRecord[] = [];
    const reasoning = asString(message["reasoning"]) ?? asString(message["reasoning_content"]);
    if (reasoning) parts.push({ text: reasoning, thought: true });
    if (typeof message["content"] === "string" && message["content"]) {
      parts.push({ text: message["content"] });
    }
    if (Array.isArray(message["tool_calls"])) {
      for (const tc of message["tool_calls"]) {
        if (!isRecord(tc) || !isRecord(tc["function"])) continue;
        const name = asString(tc["function"]["name"]);
        if (!name) continue;
        const id = asString(tc["id"]);
        const part: UnknownRecord = {
          functionCall: {
            ...(id ? { id } : {}),
            name,
            args: safeParseJsonObject(tc["function"]["arguments"]),
          },
        };
        const sig = extractThoughtSignature(tc);
        if (sig) part["thoughtSignature"] = sig;
        parts.push(part);
      }
    }
    if (!parts.length) parts.push({ text: "" });
    const candidate: UnknownRecord = {
      content: { role: "model", parts },
      index: asNumber(choice["index"]) ?? candidates.length,
    };
    const finishReason = mapFinishReasonToGemini(choice["finish_reason"]);
    if (finishReason) candidate["finishReason"] = finishReason;
    candidates.push(candidate);
  }
  const out: UnknownRecord = {
    candidates,
    modelVersion: asString(completion["model"]) ?? fallbackModel,
  };
  const id = asString(completion["id"]);
  if (id) out["responseId"] = id;
  const usage = buildGeminiUsageMetadata(completion["usage"]);
  if (usage) out["usageMetadata"] = usage;
  return out;
}

/* ==================== Cross-Surface Bridges (Zero Default System Injection) ==================== */

function parseDataUrl(url: string): { mediaType: string; data: string } | null {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(url);
  if (!match?.[1] || !match[2]) return null;
  return { mediaType: match[1], data: match[2] };
}

function openAIContentToAnthropicBlocks(content: unknown): UnknownRecord[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks: UnknownRecord[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part["type"] === "text" && typeof part["text"] === "string") {
      blocks.push({ type: "text", text: part["text"] });
    } else if (part["type"] === "image_url" && isRecord(part["image_url"])) {
      const url = asString(part["image_url"]["url"]);
      if (!url) continue;
      const parsed = parseDataUrl(url);
      blocks.push(
        parsed
          ? {
              type: "image",
              source: { type: "base64", media_type: parsed.mediaType, data: parsed.data },
            }
          : { type: "image", source: { type: "url", url } },
      );
    }
  }
  return blocks;
}

export function openAIChatToAnthropicPayload(body: UnknownRecord, modelId: string): UnknownRecord {
  const rawMessages = Array.isArray(body["messages"]) ? body["messages"] : [];
  const systemParts: string[] = [];
  const anthropicMessages: UnknownRecord[] = [];

  const append = (role: "user" | "assistant", blocks: UnknownRecord[]) => {
    if (!blocks.length) return;
    const prev = anthropicMessages[anthropicMessages.length - 1];
    if (prev && prev["role"] === role && Array.isArray(prev["content"])) {
      (prev["content"] as UnknownRecord[]).push(...blocks);
    } else {
      anthropicMessages.push({ role, content: blocks });
    }
  };

  for (const msg of rawMessages) {
    if (!isRecord(msg)) continue;
    const role = asString(msg["role"]);
    if (role === "system" || role === "developer") {
      if (typeof msg["content"] === "string" && msg["content"]) systemParts.push(msg["content"]);
      else if (Array.isArray(msg["content"])) {
        for (const p of msg["content"]) {
          if (isRecord(p) && typeof p["text"] === "string") systemParts.push(p["text"]);
        }
      }
      continue;
    }
    if (role === "tool") {
      const toolUseId = asString(msg["tool_call_id"]) ?? "tool_call";
      const content =
        typeof msg["content"] === "string"
          ? msg["content"]
          : Array.isArray(msg["content"])
            ? msg["content"]
                .map((p) => (isRecord(p) && typeof p["text"] === "string" ? p["text"] : ""))
                .join("")
            : JSON.stringify(msg["content"] ?? "");
      append("user", [{ type: "tool_result", tool_use_id: toolUseId, content }]);
      continue;
    }
    if (role === "assistant") {
      const blocks = openAIContentToAnthropicBlocks(msg["content"]);
      if (Array.isArray(msg["tool_calls"])) {
        for (const tc of msg["tool_calls"]) {
          if (!isRecord(tc) || !isRecord(tc["function"])) continue;
          const name = asString(tc["function"]["name"]);
          if (!name) continue;
          blocks.push({
            type: "tool_use",
            id: asString(tc["id"]) ?? `toolu_${crypto.randomUUID().slice(0, 12)}`,
            name,
            input: safeParseJsonObject(tc["function"]["arguments"]),
          });
        }
      }
      append("assistant", blocks.length ? blocks : [{ type: "text", text: "" }]);
      continue;
    }
    const blocks = openAIContentToAnthropicBlocks(msg["content"]);
    append("user", blocks.length ? blocks : [{ type: "text", text: "" }]);
  }

  const payload: UnknownRecord = {
    model: modelId,
    max_tokens: asNumber(body["max_completion_tokens"]) ?? asNumber(body["max_tokens"]) ?? 8192,
    messages: anthropicMessages,
  };
  if (systemParts.length) payload["system"] = systemParts.join("\n\n");
  const temp = asNumber(body["temperature"]);
  if (temp !== undefined) payload["temperature"] = temp;
  const topP = asNumber(body["top_p"]);
  if (topP !== undefined) payload["top_p"] = topP;
  if (typeof body["stop"] === "string") payload["stop_sequences"] = [body["stop"]];
  else if (Array.isArray(body["stop"])) {
    const seqs = body["stop"].filter((s): s is string => typeof s === "string");
    if (seqs.length) payload["stop_sequences"] = seqs;
  }

  if (Array.isArray(body["tools"])) {
    const tools: UnknownRecord[] = [];
    for (const tool of body["tools"]) {
      if (!isRecord(tool)) continue;
      if (tool["type"] === "function" && isRecord(tool["function"])) {
        const fn = tool["function"];
        const name = asString(fn["name"]);
        if (!name) continue;
        tools.push({
          name,
          ...(typeof fn["description"] === "string" ? { description: fn["description"] } : {}),
          input_schema: isRecord(fn["parameters"])
            ? fn["parameters"]
            : { type: "object", properties: {} },
        });
      } else if (typeof tool["name"] === "string" && isRecord(tool["input_schema"])) {
        tools.push(tool);
      }
    }
    if (tools.length) payload["tools"] = tools;
  }

  const tc = body["tool_choice"];
  if (tc === "auto") payload["tool_choice"] = { type: "auto" };
  else if (tc === "required") payload["tool_choice"] = { type: "any" };
  else if (tc === "none") payload["tool_choice"] = { type: "none" };
  else if (
    isRecord(tc) &&
    tc["type"] === "function" &&
    isRecord(tc["function"]) &&
    typeof tc["function"]["name"] === "string"
  ) {
    payload["tool_choice"] = { type: "tool", name: tc["function"]["name"] };
  }

  return payload;
}

export function openAIChatToResponsesPayload(body: UnknownRecord, modelId: string): UnknownRecord {
  const rawMessages = Array.isArray(body["messages"]) ? body["messages"] : [];
  const instructionsParts: string[] = [];
  const input: UnknownRecord[] = [];

  for (const msg of rawMessages) {
    if (!isRecord(msg)) continue;
    const role = asString(msg["role"]);
    if (role === "system") {
      if (typeof msg["content"] === "string" && msg["content"]) {
        instructionsParts.push(msg["content"]);
      } else if (Array.isArray(msg["content"])) {
        for (const p of msg["content"]) {
          if (isRecord(p) && typeof p["text"] === "string") instructionsParts.push(p["text"]);
        }
      }
      continue;
    }
    if (role === "tool") {
      const output =
        typeof msg["content"] === "string" ? msg["content"] : JSON.stringify(msg["content"] ?? "");
      input.push({
        type: "function_call_output",
        call_id: asString(msg["tool_call_id"]) ?? "",
        output,
      });
      continue;
    }
    if (role === "assistant") {
      if (typeof msg["content"] === "string" && msg["content"]) {
        input.push({ role: "assistant", content: msg["content"] });
      }
      if (Array.isArray(msg["tool_calls"])) {
        for (const tc of msg["tool_calls"]) {
          if (!isRecord(tc) || !isRecord(tc["function"])) continue;
          const name = asString(tc["function"]["name"]);
          if (!name) continue;
          input.push({
            type: "function_call",
            call_id: asString(tc["id"]) ?? `call_${crypto.randomUUID().slice(0, 8)}`,
            name,
            arguments:
              typeof tc["function"]["arguments"] === "string"
                ? tc["function"]["arguments"]
                : JSON.stringify(tc["function"]["arguments"] ?? {}),
          });
        }
      }
      continue;
    }
    // user / developer
    const targetRole = role === "developer" ? "developer" : "user";
    if (typeof msg["content"] === "string") {
      input.push({ role: targetRole, content: msg["content"] });
    } else if (Array.isArray(msg["content"])) {
      const parts: UnknownRecord[] = [];
      for (const p of msg["content"]) {
        if (!isRecord(p)) continue;
        if (p["type"] === "text" && typeof p["text"] === "string") {
          parts.push({ type: "input_text", text: p["text"] });
        } else if (p["type"] === "image_url" && isRecord(p["image_url"])) {
          const url = asString(p["image_url"]["url"]);
          if (url) parts.push({ type: "input_image", image_url: url });
        }
      }
      input.push({ role: targetRole, content: parts });
    }
  }

  const payload: UnknownRecord = { model: modelId, input };
  if (instructionsParts.length) payload["instructions"] = instructionsParts.join("\n\n");

  const maxOut = asNumber(body["max_completion_tokens"]) ?? asNumber(body["max_tokens"]);
  if (maxOut !== undefined) payload["max_output_tokens"] = maxOut;
  const temp = asNumber(body["temperature"]);
  if (temp !== undefined) payload["temperature"] = temp;
  const topP = asNumber(body["top_p"]);
  if (topP !== undefined) payload["top_p"] = topP;
  if (typeof body["parallel_tool_calls"] === "boolean") {
    payload["parallel_tool_calls"] = body["parallel_tool_calls"];
  }
  if (typeof body["reasoning_effort"] === "string") {
    payload["reasoning"] = { effort: body["reasoning_effort"] };
  }
  if (isRecord(body["response_format"])) {
    const rf = body["response_format"];
    if (rf["type"] === "json_object") {
      payload["text"] = { format: { type: "json_object" } };
    } else if (rf["type"] === "json_schema" && isRecord(rf["json_schema"])) {
      payload["text"] = { format: { type: "json_schema", ...rf["json_schema"] } };
    }
  }

  if (Array.isArray(body["tools"])) {
    const tools: UnknownRecord[] = [];
    for (const tool of body["tools"]) {
      if (!isRecord(tool)) continue;
      if (tool["type"] === "function" && isRecord(tool["function"])) {
        const fn = tool["function"];
        const name = asString(fn["name"]);
        if (!name) continue;
        tools.push({
          type: "function",
          name,
          ...(typeof fn["description"] === "string" ? { description: fn["description"] } : {}),
          ...(isRecord(fn["parameters"]) ? { parameters: fn["parameters"] } : {}),
          ...(typeof fn["strict"] === "boolean" ? { strict: fn["strict"] } : {}),
        });
      } else {
        tools.push(tool);
      }
    }
    if (tools.length) payload["tools"] = tools;
  }

  if (body["tool_choice"] !== undefined) {
    const tc = body["tool_choice"];
    if (
      isRecord(tc) &&
      tc["type"] === "function" &&
      isRecord(tc["function"]) &&
      typeof tc["function"]["name"] === "string"
    ) {
      payload["tool_choice"] = { type: "function", name: tc["function"]["name"] };
    } else {
      payload["tool_choice"] = tc;
    }
  }

  return payload;
}

export function anthropicToOpenAIChatPayload(body: UnknownRecord, modelId: string): UnknownRecord {
  const messages: UnknownRecord[] = [];
  if (typeof body["system"] === "string" && body["system"]) {
    messages.push({ role: "system", content: body["system"] });
  } else if (Array.isArray(body["system"])) {
    const text = body["system"]
      .map((b) => (isRecord(b) && typeof b["text"] === "string" ? b["text"] : ""))
      .filter(Boolean)
      .join("\n\n");
    if (text) messages.push({ role: "system", content: text });
  }

  const rawMessages = Array.isArray(body["messages"]) ? body["messages"] : [];
  for (const msg of rawMessages) {
    if (!isRecord(msg)) continue;
    const role = asString(msg["role"]) ?? "user";
    const content = msg["content"];
    if (typeof content === "string") {
      messages.push({ role, content });
      continue;
    }
    if (!Array.isArray(content)) continue;

    if (role === "assistant") {
      let text = "";
      const toolCalls: UnknownRecord[] = [];
      for (const b of content) {
        if (!isRecord(b)) continue;
        if (b["type"] === "text" && typeof b["text"] === "string") text += b["text"];
        else if (b["type"] === "tool_use") {
          toolCalls.push({
            id: asString(b["id"]) ?? `call_${toolCalls.length + 1}`,
            type: "function",
            function: {
              name: asString(b["name"]) ?? "",
              arguments: JSON.stringify(b["input"] ?? {}),
            },
          });
        }
      }
      const outMsg: UnknownRecord = {
        role: "assistant",
        content: text || (toolCalls.length ? null : ""),
      };
      if (toolCalls.length) outMsg["tool_calls"] = toolCalls;
      messages.push(outMsg);
    } else {
      const toolResults: UnknownRecord[] = [];
      const userParts: UnknownRecord[] = [];
      for (const b of content) {
        if (!isRecord(b)) continue;
        if (b["type"] === "tool_result") {
          const inner = b["content"];
          const str =
            typeof inner === "string"
              ? inner
              : Array.isArray(inner)
                ? inner
                    .map((p) => (isRecord(p) && typeof p["text"] === "string" ? p["text"] : ""))
                    .join("")
                : JSON.stringify(inner ?? "");
          toolResults.push({
            role: "tool",
            tool_call_id: asString(b["tool_use_id"]) ?? "",
            content: str,
          });
        } else if (b["type"] === "text" && typeof b["text"] === "string") {
          userParts.push({ type: "text", text: b["text"] });
        } else if (b["type"] === "image" && isRecord(b["source"])) {
          const src = b["source"];
          if (src["type"] === "base64") {
            userParts.push({
              type: "image_url",
              image_url: {
                url: `data:${asString(src["media_type"]) ?? "image/png"};base64,${asString(src["data"]) ?? ""}`,
              },
            });
          } else if (src["type"] === "url" && typeof src["url"] === "string") {
            userParts.push({ type: "image_url", image_url: { url: src["url"] } });
          }
        }
      }
      for (const tr of toolResults) messages.push(tr);
      if (userParts.length || !toolResults.length) {
        messages.push({ role: "user", content: simplifyParts(userParts) });
      }
    }
  }

  const payload: UnknownRecord = { model: modelId, messages };
  const maxTokens = asNumber(body["max_tokens"]);
  if (maxTokens !== undefined) {
    if (modelId.startsWith("openai/")) payload["max_completion_tokens"] = maxTokens;
    else payload["max_tokens"] = maxTokens;
  }
  const temp = asNumber(body["temperature"]);
  if (temp !== undefined) payload["temperature"] = temp;
  const topP = asNumber(body["top_p"]);
  if (topP !== undefined) payload["top_p"] = topP;
  if (Array.isArray(body["stop_sequences"]) && body["stop_sequences"].length) {
    payload["stop"] = body["stop_sequences"];
  }
  if (Array.isArray(body["tools"])) {
    const tools: UnknownRecord[] = [];
    for (const t of body["tools"]) {
      if (!isRecord(t) || typeof t["name"] !== "string") continue;
      tools.push({
        type: "function",
        function: {
          name: t["name"],
          ...(typeof t["description"] === "string" ? { description: t["description"] } : {}),
          parameters: isRecord(t["input_schema"])
            ? t["input_schema"]
            : { type: "object", properties: {} },
        },
      });
    }
    if (tools.length) payload["tools"] = tools;
  }
  const tc = body["tool_choice"];
  if (isRecord(tc)) {
    if (tc["type"] === "auto") payload["tool_choice"] = "auto";
    else if (tc["type"] === "any") payload["tool_choice"] = "required";
    else if (tc["type"] === "none") payload["tool_choice"] = "none";
    else if (tc["type"] === "tool" && typeof tc["name"] === "string") {
      payload["tool_choice"] = { type: "function", function: { name: tc["name"] } };
    }
  }

  return payload;
}

/* ==================== Unified Gateway-Native Dispatcher ==================== */

export type PreparedUpstreamCall = {
  protocol: ProtocolId;
  surface: SurfaceId;
  bridged: boolean;
  stream: boolean;
  upstreamPayload: UnknownRecord;
};

export function preferredProviderForProtocol(protocol: ProtocolId): string | undefined {
  if (protocol === "responses") return "openai";
  if (protocol === "messages") return "anthropic";
  if (protocol === "gemini") return "google";
  return undefined;
}

export function prepareUpstreamCall(
  rawPayload: UnknownRecord,
  selectedModel: ChatModelOption,
  protocolOverride: ProtocolMode = "auto",
): { ok: true; prepared: PreparedUpstreamCall } | { ok: false; error: string } {
  const detected = detectRequestProtocol(rawPayload, {
    override: protocolOverride,
    modelSurfaces: selectedModel.surfaces,
  });
  const protocol = detected.protocol;
  const stream = rawPayload["stream"] !== false;

  const cleaned: UnknownRecord = { ...rawPayload, model: selectedModel.id };
  delete cleaned["format"];
  delete cleaned["surface"];
  delete cleaned["stream"];

  // 1. Gemini native JSON -> chat-completions surface
  if (protocol === "gemini") {
    if (!selectedModel.surfaces.includes("chat-completions")) {
      return {
        ok: false,
        error: `模型 ${selectedModel.id} 不支持 Gemini 桥接所需的 chat-completions 接口（可用接口：${selectedModel.surfaces.join(", ")}）`,
      };
    }
    const chatPayload = geminiRequestToChatPayload(cleaned, selectedModel.id);
    if (stream) chatPayload["stream_options"] = { include_usage: true };
    return {
      ok: true,
      prepared: {
        protocol: "gemini",
        surface: "chat-completions",
        bridged: true,
        stream,
        upstreamPayload: chatPayload,
      },
    };
  }

  // 2. Native OpenAI Responses JSON -> responses surface
  if (protocol === "responses") {
    if (!selectedModel.surfaces.includes("responses")) {
      return {
        ok: false,
        error: `模型 ${selectedModel.id} 不支持 Responses 协议（可用接口：${selectedModel.surfaces.join(", ")}）`,
      };
    }
    if (cleaned["input"] === undefined && Array.isArray(cleaned["messages"])) {
      const converted = openAIChatToResponsesPayload(cleaned, selectedModel.id);
      return {
        ok: true,
        prepared: {
          protocol: "responses",
          surface: "responses",
          bridged: true,
          stream,
          upstreamPayload: converted,
        },
      };
    }
    delete cleaned["store"];
    if (cleaned["background"] === false) delete cleaned["background"];
    return {
      ok: true,
      prepared: {
        protocol: "responses",
        surface: "responses",
        bridged: false,
        stream,
        upstreamPayload: cleaned,
      },
    };
  }

  // 3. Native Anthropic Messages JSON -> messages surface (or bridge to chat-completions if non-Anthropic)
  if (protocol === "messages") {
    if (selectedModel.surfaces.includes("messages")) {
      // If user explicitly chose messages protocol with OpenAI-style messages, convert cleanly
      if (
        Array.isArray(cleaned["messages"]) &&
        cleaned["messages"].some(
          (m) =>
            isRecord(m) &&
            (m["role"] === "system" ||
              m["role"] === "developer" ||
              m["role"] === "tool" ||
              Array.isArray(m["tool_calls"])),
        )
      ) {
        return {
          ok: true,
          prepared: {
            protocol: "messages",
            surface: "messages",
            bridged: true,
            stream,
            upstreamPayload: openAIChatToAnthropicPayload(cleaned, selectedModel.id),
          },
        };
      }
      if (typeof cleaned["max_tokens"] !== "number" || cleaned["max_tokens"] <= 0) {
        cleaned["max_tokens"] = 8192;
      }
      return {
        ok: true,
        prepared: {
          protocol: "messages",
          surface: "messages",
          bridged: false,
          stream,
          upstreamPayload: cleaned,
        },
      };
    }

    if (selectedModel.surfaces.includes("chat-completions")) {
      const chatPayload = anthropicToOpenAIChatPayload(cleaned, selectedModel.id);
      if (stream) chatPayload["stream_options"] = { include_usage: true };
      return {
        ok: true,
        prepared: {
          protocol: "messages",
          surface: "chat-completions",
          bridged: true,
          stream,
          upstreamPayload: chatPayload,
        },
      };
    }

    return {
      ok: false,
      error: `模型 ${selectedModel.id} 不支持 Messages 协议（可用接口：${selectedModel.surfaces.join(", ")}）`,
    };
  }

  // 4. OpenAI Chat Completions JSON -> native chat-completions (or bridge if model only offers messages/responses)
  if (selectedModel.surfaces.includes("chat-completions")) {
    delete cleaned["store"];
    if (
      selectedModel.id.startsWith("openai/") &&
      cleaned["max_tokens"] !== undefined &&
      cleaned["max_completion_tokens"] === undefined
    ) {
      cleaned["max_completion_tokens"] = cleaned["max_tokens"];
      delete cleaned["max_tokens"];
    }
    // This upstream rejects function tools with reasoning_effort on Chat Completions;
    // preserve the requested effort while using the compatible Responses surface.
    if (
      selectedModel.id.startsWith("openai/") &&
      selectedModel.surfaces.includes("responses") &&
      Array.isArray(cleaned["tools"]) &&
      cleaned["tools"].length > 0
    ) {
      return {
        ok: true,
        prepared: {
          protocol: "chat-completions",
          surface: "responses",
          bridged: true,
          stream,
          upstreamPayload: openAIChatToResponsesPayload(cleaned, selectedModel.id),
        },
      };
    }
    if (stream && cleaned["stream_options"] === undefined) {
      cleaned["stream_options"] = { include_usage: true };
    }
    return {
      ok: true,
      prepared: {
        protocol: "chat-completions",
        surface: "chat-completions",
        bridged: false,
        stream,
        upstreamPayload: cleaned,
      },
    };
  }

  if (selectedModel.surfaces.includes("messages")) {
    return {
      ok: true,
      prepared: {
        protocol: "chat-completions",
        surface: "messages",
        bridged: true,
        stream,
        upstreamPayload: openAIChatToAnthropicPayload(cleaned, selectedModel.id),
      },
    };
  }

  if (selectedModel.surfaces.includes("responses")) {
    return {
      ok: true,
      prepared: {
        protocol: "chat-completions",
        surface: "responses",
        bridged: true,
        stream,
        upstreamPayload: openAIChatToResponsesPayload(cleaned, selectedModel.id),
      },
    };
  }

  return {
    ok: false,
    error: `模型 ${selectedModel.id} 没有可用的对话接口`,
  };
}

/* ==================== Protocol-Native Error Passback Formatter ==================== */

function geminiStatusName(status: number): string {
  if (status === 400 || status === 422) return "INVALID_ARGUMENT";
  if (status === 401) return "UNAUTHENTICATED";
  if (status === 402 || status === 429) return "RESOURCE_EXHAUSTED";
  if (status === 403) return "PERMISSION_DENIED";
  if (status === 404) return "NOT_FOUND";
  if (status === 408 || status === 504) return "DEADLINE_EXCEEDED";
  if (status === 499) return "CANCELLED";
  if (status === 503) return "UNAVAILABLE";
  return "INTERNAL";
}

function openAIErrorType(status: number): string {
  if (status === 401) return "authentication_error";
  if (status === 402) return "insufficient_quota";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 429) return "rate_limit_error";
  if (status >= 500) return "server_error";
  return "invalid_request_error";
}

function anthropicErrorType(status: number): string {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 413) return "request_too_large";
  if (status === 429) return "rate_limit_error";
  if (status === 503 || status === 529) return "overloaded_error";
  if (status >= 500) return "api_error";
  return "invalid_request_error";
}

export function formatProtocolError(
  protocol: ProtocolId,
  status: number,
  message: string,
  extra?: {
    type?: string;
    code?: string | number | null;
    param?: string | null;
    gatewayCode?: string;
    retryable?: boolean;
    retryAfterMs?: number;
    ids?: Record<string, unknown>;
    recovery?: Record<string, unknown>;
  },
): UnknownRecord {
  const diagnostics: UnknownRecord = {};
  if (extra?.gatewayCode) diagnostics["gateway_code"] = extra.gatewayCode;
  if (typeof extra?.retryable === "boolean") diagnostics["retryable"] = extra.retryable;
  if (typeof extra?.retryAfterMs === "number") diagnostics["retry_after_ms"] = extra.retryAfterMs;
  if (extra?.ids && Object.values(extra.ids).some((v) => v !== undefined)) {
    diagnostics["ids"] = extra.ids;
  }
  if (extra?.recovery) diagnostics["recovery"] = extra.recovery;

  if (protocol === "messages") {
    return {
      type: "error",
      error: {
        type: extra?.type ?? anthropicErrorType(status),
        message,
        http_status: status,
        ...diagnostics,
      },
    };
  }

  if (protocol === "gemini") {
    return {
      error: {
        code: status,
        message,
        status: geminiStatusName(status),
        ...(Object.keys(diagnostics).length || extra?.param
          ? {
              details: {
                ...(extra?.param ? { param: extra.param } : {}),
                ...diagnostics,
              },
            }
          : {}),
      },
    };
  }

  return {
    error: {
      message,
      type: extra?.type ?? openAIErrorType(status),
      param: extra?.param ?? null,
      code: extra?.code ?? extra?.gatewayCode ?? null,
      http_status: status,
      ...diagnostics,
    },
  };
}
