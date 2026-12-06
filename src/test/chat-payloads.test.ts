import { beforeEach, describe, expect, it, vi } from "vitest";
import { RateLimitError, type GatewayStream, type ModelInfo } from "@lovable.dev/ai-gateway";

const mocks = vi.hoisted(() => ({
  listModels: vi.fn(),
  generateChatCompletion: vi.fn(),
  streamChatCompletion: vi.fn(),
  generateResponse: vi.fn(),
  streamResponse: vi.fn(),
  generateMessage: vi.fn(),
  streamMessage: vi.fn(),
}));

vi.mock("@lovable.dev/ai-gateway", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@lovable.dev/ai-gateway")>();
  return {
    ...actual,
    listModels: mocks.listModels,
    generateChatCompletion: mocks.generateChatCompletion,
    streamChatCompletion: mocks.streamChatCompletion,
    generateResponse: mocks.generateResponse,
    streamResponse: mocks.streamResponse,
    generateMessage: mocks.generateMessage,
    streamMessage: mocks.streamMessage,
  };
});

import {
  appendReplyToRequestObject,
  detectRequestProtocol,
  parseJsonRequestText,
  type StreamEvent,
} from "@/lib/chat-types";
import {
  geminiRequestToChatPayload,
  openAIChatToAnthropicPayload,
  openAIChatToResponsesPayload,
  prepareUpstreamCall,
} from "@/lib/chat-payloads";
import { templatesFromJson, templatesToJson, BUILTIN_PRESETS } from "@/lib/chat-template";
import { handleChatRequest } from "@/routes/api/chat";

const MOCK_MODELS: ModelInfo[] = [
  {
    id: "openai/gpt-6.1-sol",
    name: "GPT 6.1 Sol",
    owned_by: "openai",
    deprecated: false,
    modalities: { output: ["text"] },
    supported_surfaces: ["chat-completions", "responses"],
  },
  {
    id: "openai/gpt-5.5-pro",
    name: "GPT 5.5 Pro",
    owned_by: "openai",
    deprecated: false,
    modalities: { output: ["text"] },
    supported_surfaces: ["responses"],
  },
  {
    id: "anthropic/claude-fable-5-1",
    name: "Claude Fable 5.1",
    owned_by: "anthropic",
    deprecated: false,
    modalities: { output: ["text"] },
    supported_surfaces: ["messages"],
  },
  {
    id: "google/gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    owned_by: "google",
    deprecated: false,
    modalities: { output: ["text"] },
    supported_surfaces: ["chat-completions"],
  },
];

function makeStream<T>(events: T[], failAfter?: Error): GatewayStream<T> {
  return {
    runId: "run_test",
    async *[Symbol.asyncIterator]() {
      for (const e of events) yield e;
      if (failAfter) throw failAfter;
    },
    toResponse() {
      return new Response("", { status: 200 });
    },
  };
}

async function readNdjson(res: Response): Promise<StreamEvent[]> {
  const text = await res.text();
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as StreamEvent);
}

describe("Strict JSON-only validation & automatic protocol detection", () => {
  it("rejects plain text and malformed JSON", () => {
    expect(parseJsonRequestText("你好，帮我查天气").ok).toBe(false);
    expect(parseJsonRequestText("[]").ok).toBe(false);
    expect(parseJsonRequestText('{"messages":[]}').ok).toBe(false);
    expect(parseJsonRequestText('{"model":"openai/gpt-6.1-sol"}').ok).toBe(false);
    expect(
      parseJsonRequestText('{"model":"openai/gpt-6.1-sol","messages":[],"stream":"yes"}').ok,
    ).toBe(false);
  });

  it("validates a JSON array as independent requests and names the failing item", () => {
    const parsed = parseJsonRequestText(
      JSON.stringify([
        { model: "openai/gpt-6.1-sol", messages: [{ role: "user", content: "one" }] },
        {
          model: "google/gemini-3.8-flash",
          contents: [{ role: "user", parts: [{ text: "two" }] }],
        },
      ]),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok && "requests" in parsed) {
      expect(parsed.requests).toHaveLength(2);
      expect(parsed.requests[0]?.model).toBe("openai/gpt-6.1-sol");
      expect(parsed.requests[1]?.model).toBe("google/gemini-3.8-flash");
    } else {
      throw new Error("Expected a request array");
    }
    const invalid = parseJsonRequestText('[{"model":"m","messages":[]},{}]');
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error).toContain("第 2 个请求");
  });

  it("auto-detects all four native protocols accurately", () => {
    expect(
      detectRequestProtocol({
        model: "openai/gpt-6.1-sol",
        messages: [{ role: "user", content: "hi" }],
      }).protocol,
    ).toBe("chat-completions");

    expect(
      detectRequestProtocol({
        model: "openai/gpt-6.1-sol",
        instructions: "sys",
        input: [{ role: "user", content: "hi" }],
      }).protocol,
    ).toBe("responses");

    expect(
      detectRequestProtocol({
        model: "anthropic/claude-fable-5-1",
        system: "sys",
        messages: [{ role: "user", content: "hi" }],
      }).protocol,
    ).toBe("messages");

    expect(
      detectRequestProtocol({
        model: "anthropic/claude-fable-5-1",
        max_tokens: 1024,
        messages: [{ role: "user", content: "hi" }],
      }).protocol,
    ).toBe("messages");

    expect(
      detectRequestProtocol({
        model: "anthropic/claude-fable-5-1",
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ],
        tools: [{ type: "function", function: { name: "f", parameters: { type: "object" } } }],
      }).protocol,
    ).toBe("chat-completions");

    expect(
      detectRequestProtocol({
        model: "google/gemini-3.8-flash",
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
      }).protocol,
    ).toBe("gemini");
  });
});

describe("Gateway-native payload preparation (zero forced system prompt)", () => {
  it("preserves exact native fields without injecting a default system prompt", () => {
    const res = prepareUpstreamCall(
      {
        model: "openai/gpt-6.1-sol",
        store: false,
        max_tokens: 1000,
        temperature: 1,
        messages: [
          { role: "developer", content: "Be concise." },
          { role: "user", content: "Hi" },
        ],
      },
      {
        id: "openai/gpt-6.1-sol",
        name: "GPT 6.1 Sol",
        ownedBy: "openai",
        surfaces: ["chat-completions", "responses"],
      },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.prepared.protocol).toBe("chat-completions");
    expect(res.prepared.surface).toBe("chat-completions");
    expect(res.prepared.bridged).toBe(false);
    expect(res.prepared.upstreamPayload["store"]).toBeUndefined();
    expect(res.prepared.upstreamPayload["max_completion_tokens"]).toBe(1000);
    expect(res.prepared.upstreamPayload["max_tokens"]).toBeUndefined();
    expect(res.prepared.upstreamPayload["messages"]).toHaveLength(2);
  });

  it("translates multi-turn Gemini tools, uppercase schemas, nullable, googleSearch and thoughtSignature", () => {
    const out = geminiRequestToChatPayload(
      {
        systemInstruction: { parts: [{ text: "Bot" }] },
        contents: [
          { role: "user", parts: [{ text: "Price of ETH?" }] },
          {
            role: "model",
            parts: [
              {
                functionCall: { name: "quote", args: { sym: "ETH" } },
                thoughtSignature: "sig_abc",
              },
            ],
          },
          {
            role: "user",
            parts: [{ functionResponse: { name: "quote", response: { price: 3200 } } }],
          },
        ],
        tools: [
          {
            functionDeclarations: [
              {
                name: "quote",
                parameters: {
                  type: "OBJECT",
                  properties: { sym: { type: "STRING", nullable: true } },
                },
              },
            ],
          },
          { googleSearch: {} },
        ],
        toolConfig: { functionCallingConfig: { mode: "AUTO" } },
      },
      "google/gemini-3.8-flash",
    );

    const msgs = out["messages"] as {
      role: string;
      tool_call_id?: string;
      tool_calls?: { id: string; extra_content?: { google: { thought_signature: string } } }[];
    }[];
    expect(msgs.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    const cid = msgs[2]?.tool_calls?.[0]?.id;
    expect(cid).toBeTruthy();
    expect(msgs[2]?.tool_calls?.[0]?.extra_content?.google.thought_signature).toBe("sig_abc");
    expect(msgs[3]?.tool_call_id).toBe(cid);
    const tools = out["tools"] as {
      type: string;
      function?: { parameters?: { type: string; properties: { sym: { type: unknown } } } };
    }[];
    expect(tools[0]?.function?.parameters?.type).toBe("object");
    expect(tools[0]?.function?.parameters?.properties.sym.type).toEqual(["string", "null"]);
    expect(tools[1]?.type).toBe("google_search");
  });

  it("bridges multi-role OpenAI Chat payloads to Anthropic and Responses without default system injection", () => {
    const anth = openAIChatToAnthropicPayload(
      {
        model: "anthropic/claude-fable-5-1",
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "c1", type: "function", function: { name: "f", arguments: '{"x":1}' } },
            ],
          },
          { role: "tool", tool_call_id: "c1", content: "ok" },
        ],
      },
      "anthropic/claude-fable-5-1",
    );
    expect(anth["system"]).toBeUndefined();
    expect((anth["messages"] as unknown[]).length).toBe(3);

    const resp = openAIChatToResponsesPayload(
      {
        model: "openai/gpt-5.5-pro",
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
          },
          { role: "tool", tool_call_id: "c1", content: "ok" },
        ],
      },
      "openai/gpt-5.5-pro",
    );
    expect(resp["instructions"]).toBeUndefined();
    expect((resp["input"] as { type?: string }[]).slice(1)).toEqual([
      { type: "function_call", call_id: "c1", name: "f", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "ok" },
    ]);
  });
});

describe("Official native reasoning JSON parameters", () => {
  it("passes Chat Completions reasoning_effort through natively without tools", () => {
    const res = prepareUpstreamCall(
      {
        model: "openai/gpt-6.1-sol",
        reasoning_effort: "high",
        messages: [{ role: "user", content: "Hi" }],
      },
      {
        id: "openai/gpt-6.1-sol",
        name: "GPT 6.1 Sol",
        ownedBy: "openai",
        surfaces: ["chat-completions", "responses"],
      },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.prepared.surface).toBe("chat-completions");
    expect(res.prepared.bridged).toBe(false);
    expect(res.prepared.upstreamPayload["reasoning_effort"]).toBe("high");
  });

  it("uses Responses for Chat tools with reasoning while preserving the effort value", () => {
    const res = prepareUpstreamCall(
      {
        model: "openai/gpt-6.1-sol",
        reasoning_effort: "high",
        messages: [{ role: "user", content: "Hi" }],
        tools: [
          { type: "function", function: { name: "f", parameters: { type: "object" } } },
        ],
      },
      {
        id: "openai/gpt-6.1-sol",
        name: "GPT 6.1 Sol",
        ownedBy: "openai",
        surfaces: ["chat-completions", "responses"],
      },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.prepared.surface).toBe("responses");
    expect(res.prepared.bridged).toBe(true);
    expect(res.prepared.upstreamPayload["reasoning"]).toEqual({ effort: "high" });
    expect(res.prepared.upstreamPayload["reasoning_effort"]).toBeUndefined();
  });

  it("passes the complete Responses reasoning object through unchanged", () => {
    const reasoning = { effort: "max", summary: "auto" };
    const res = prepareUpstreamCall(
      { model: "openai/gpt-6.1-sol", input: "Hi", reasoning },
      {
        id: "openai/gpt-6.1-sol",
        name: "GPT 6.1 Sol",
        ownedBy: "openai",
        surfaces: ["chat-completions", "responses"],
      },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.prepared.surface).toBe("responses");
    expect(res.prepared.bridged).toBe(false);
    expect(res.prepared.upstreamPayload["reasoning"]).toEqual(reasoning);
  });

  it("passes Anthropic adaptive thinking and output_config.effort through unchanged", () => {
    const thinking = { type: "adaptive" };
    const outputConfig = { effort: "high" };
    const res = prepareUpstreamCall(
      {
        model: "anthropic/claude-fable-5-1",
        messages: [{ role: "user", content: "Hi" }],
        max_tokens: 1024,
        thinking,
        output_config: outputConfig,
      },
      {
        id: "anthropic/claude-fable-5-1",
        name: "Claude Fable 5.1",
        ownedBy: "anthropic",
        surfaces: ["messages"],
      },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.prepared.protocol).toBe("messages");
    expect(res.prepared.surface).toBe("messages");
    expect(res.prepared.bridged).toBe(false);
    expect(res.prepared.upstreamPayload["thinking"]).toEqual(thinking);
    expect(res.prepared.upstreamPayload["output_config"]).toEqual(outputConfig);
  });

  it("preserves Gemini thinking levels when bridging and keeps -1 dynamic", () => {
    const base = {
      contents: [{ role: "user", parts: [{ text: "Hi" }] }],
    };
    const minimal = geminiRequestToChatPayload(
      { ...base, generationConfig: { thinkingConfig: { thinkingLevel: "MINIMAL" } } },
      "google/gemini-3.8-flash",
    );
    expect(minimal["reasoning_effort"]).toBe("minimal");

    const high = geminiRequestToChatPayload(
      { ...base, generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } } },
      "google/gemini-3.8-flash",
    );
    expect(high["reasoning_effort"]).toBe("high");

    const dynamic = geminiRequestToChatPayload(
      { ...base, generationConfig: { thinkingConfig: { thinkingBudget: -1 } } },
      "google/gemini-3.8-flash",
    );
    expect(dynamic["reasoning_effort"]).toBeUndefined();
  });
});

describe("Multi-turn appendReplyToRequestObject & Templates", () => {
  it("appends assistant tool calls and tool-result stubs for all four protocols", () => {
    const reply = {
      text: "",
      toolCalls: [{ id: "call_1", name: "get_weather", arguments: '{"city":"Beijing"}' }],
    };

    const chatNext = appendReplyToRequestObject(
      { model: "openai/gpt-6.1-sol", messages: [{ role: "user", content: "Beijing?" }] },
      reply,
      "chat-completions",
    );
    expect((chatNext["messages"] as { role: string }[]).map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
    ]);

    const respNext = appendReplyToRequestObject(
      { model: "openai/gpt-6.1-sol", input: "Beijing?" },
      reply,
      "responses",
    );
    expect((respNext["input"] as { type?: string }[]).map((x) => x.type ?? "message")).toEqual([
      "message",
      "function_call",
      "function_call_output",
    ]);

    const anthNext = appendReplyToRequestObject(
      { model: "anthropic/claude-fable-5-1", messages: [{ role: "user", content: "Beijing?" }] },
      reply,
      "messages",
    );
    expect((anthNext["messages"] as { role: string }[]).map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);

    const gemNext = appendReplyToRequestObject(
      {
        model: "google/gemini-3.8-flash",
        contents: [{ role: "user", parts: [{ text: "Beijing?" }] }],
      },
      reply,
      "gemini",
    );
    expect((gemNext["contents"] as { role: string }[]).map((c) => c.role)).toEqual([
      "user",
      "model",
      "user",
    ]);
  });

  it("round-trips JSON templates cleanly", () => {
    const exported = templatesToJson(BUILTIN_PRESETS);
    const imported = templatesFromJson(exported, () => "id-1");
    expect("templates" in imported).toBe(true);
    if ("templates" in imported) {
      expect(imported.templates).toHaveLength(BUILTIN_PRESETS.length);
    }
  });
});

describe("/api/chat native streaming and structured error passback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listModels.mockResolvedValue({
      object: "list",
      workspace_models: "included",
      data: MOCK_MODELS,
    });
  });

  it("streams OpenAI Responses tool calls and emits final native response JSON", async () => {
    mocks.streamResponse.mockResolvedValue(
      makeStream([
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "function_call", call_id: "call_9", name: "get_weather", arguments: "" },
        },
        {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          delta: '{"city":"Shanghai"}',
        },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "function_call",
            call_id: "call_9",
            name: "get_weather",
            arguments: '{"city":"Shanghai"}',
          },
        },
        {
          type: "response.completed",
          response: {
            id: "resp_1",
            status: "completed",
            usage: { input_tokens: 10, output_tokens: 6, total_tokens: 16 },
          },
        },
      ]),
    );

    const res = await handleChatRequest(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          payload: {
            model: "gpt-6.1-sol",
            stream: true,
            input: "Shanghai weather",
            tools: [{ type: "function", name: "get_weather", parameters: { type: "object" } }],
          },
          protocol: "auto",
        }),
      }),
    );

    expect(res.status).toBe(200);
    const events = await readNdjson(res);
    expect(events[0]).toMatchObject({
      t: "meta",
      model: "openai/gpt-6.1-sol",
      protocol: "responses",
      surface: "responses",
      bridged: false,
    });
    expect(
      events.some((e) => e.t === "tool_call_delta" && e.argumentsDelta === '{"city":"Shanghai"}'),
    ).toBe(true);
    expect(events.some((e) => e.t === "tool_call" && e.call.id === "call_9")).toBe(true);
    expect(events.some((e) => e.t === "response")).toBe(true);
    expect(events.at(-1)).toEqual({ t: "done", finishReason: "completed" });
  });

  it("returns exact HTTP status, Retry-After, and protocol-native error JSON on pre-stream GatewayError", async () => {
    mocks.streamMessage.mockRejectedValue(
      new RateLimitError("Rate limit exceeded", {
        httpStatus: 429,
        retryAfter: 5000,
        ids: { requestId: "req_123" },
      }),
    );

    const res = await handleChatRequest(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          payload: {
            model: "claude-fable-5-1",
            system: "sys",
            messages: [{ role: "user", content: "hi" }],
          },
          protocol: "auto",
        }),
      }),
    );

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("5");
    const body = (await res.json()) as {
      status: number;
      retryAfterMs: number;
      error: { type: string; error: { type: string; gateway_code: string } };
    };
    expect(body.status).toBe(429);
    expect(body.retryAfterMs).toBe(5000);
    expect(body.error.type).toBe("error");
    expect(body.error.error.type).toBe("rate_limit_error");
    expect(body.error.error.gateway_code).toBe("rate_limited");
  });

  it("emits structured mid-stream error event when stream fails partway through", async () => {
    mocks.streamChatCompletion.mockResolvedValue(
      makeStream(
        [
          {
            id: "c1",
            model: "google/gemini-3.8-flash",
            choices: [{ index: 0, delta: { content: "Partial" }, finish_reason: null }],
          },
        ],
        new RateLimitError("Mid-stream limit", { httpStatus: 429 }),
      ),
    );

    const res = await handleChatRequest(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          payload: {
            model: "gemini-3.8-flash",
            contents: [{ role: "user", parts: [{ text: "hello" }] }],
          },
        }),
      }),
    );

    expect(res.status).toBe(200);
    const events = await readNdjson(res);
    expect(events.some((e) => e.t === "text" && e.d === "Partial")).toBe(true);
    const errEv = events.find((e) => e.t === "error");
    expect(errEv).toBeDefined();
    if (errEv && errEv.t === "error") {
      expect(errEv.status).toBe(429);
      expect(errEv.error).toMatchObject({
        error: { code: 429, status: "RESOURCE_EXHAUSTED" },
      });
    }
  });
});

import { describe as d2, it as i2, expect as e2 } from "vitest";
import { prepareUpstreamCall as prep2 } from "@/lib/chat-payloads";
d2("openai tools on chat-completions", () => {
  i2("sends tool requests through the Responses interface", () => {
    const r = prep2(
      { model: "openai/gpt-6.1-sol", messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "f", parameters: { type: "object" } } }] },
      { id: "openai/gpt-6.1-sol", surfaces: ["chat-completions", "responses"] } as never,
      "chat-completions",
    );
    e2(r.ok && r.prepared.surface).toBe("responses");
  });
});
