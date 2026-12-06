import { describe, expect, it } from "vitest";
import { parseToolsJson, type WireMessage } from "@/lib/chat-types";
import { toAnthropicMessages, toChatMessages, toResponsesInput } from "@/lib/chat-payloads";

const history: WireMessage[] = [
  { role: "system", content: "只说英文" },
  { role: "user", content: "北京天气？" },
  {
    role: "assistant",
    content: "",
    toolCalls: [{ id: "call_1", name: "get_weather", arguments: '{"city":"北京"}' }],
  },
  { role: "tool", content: "晴 25°C", toolCallId: "call_1" },
];

describe("multi-role conversation reaches each API format", () => {
  it("keeps all four roles for Chat Completions", () => {
    const out = toChatMessages(history);
    expect(out.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(out[2]).toMatchObject({ content: null, tool_calls: [{ id: "call_1" }] });
    expect(out[3]).toEqual({ role: "tool", tool_call_id: "call_1", content: "晴 25°C" });
  });

  it("turns tool calls and results into Responses items", () => {
    const { instructions, input } = toResponsesInput(history);
    expect(instructions).toBe("只说英文");
    expect(input.slice(1)).toEqual([
      {
        type: "function_call",
        call_id: "call_1",
        name: "get_weather",
        arguments: '{"city":"北京"}',
      },
      { type: "function_call_output", call_id: "call_1", output: "晴 25°C" },
    ]);
  });

  it("turns tool calls and results into Anthropic blocks", () => {
    const { system, messages } = toAnthropicMessages(history);
    expect(system).toBe("只说英文");
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(messages[1]?.content[0]).toEqual({
      type: "tool_use",
      id: "call_1",
      name: "get_weather",
      input: { city: "北京" },
    });
    expect(messages[2]?.content[0]).toEqual({
      type: "tool_result",
      tool_use_id: "call_1",
      content: "晴 25°C",
    });
  });
});

describe("tools written in native API form", () => {
  it("accepts the OpenAI and Anthropic shapes", () => {
    const openai = parseToolsJson(
      '[{"type":"function","function":{"name":"a","parameters":{"type":"object"}}}]',
    );
    const anthropic = parseToolsJson('[{"name":"b","input_schema":{"type":"object"}}]');
    expect(openai).toEqual({ tools: [{ name: "a", parameters: { type: "object" } }] });
    expect(anthropic).toEqual({ tools: [{ name: "b", parameters: { type: "object" } }] });
  });

  it("rejects invalid JSON", () => {
    expect(parseToolsJson("[{")).toHaveProperty("error");
  });
});

import { requestFromJson, requestToJson } from "@/lib/chat-template";

describe("a whole request as native JSON", () => {
  it("survives a round trip with every role and tools", () => {
    const text = JSON.stringify({
      model: "openai/gpt-6.1-sol",
      format: "responses",
      messages: [
        { role: "system", content: "s" },
        { role: "user", content: "u" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "c1", content: "r" },
      ],
      tools: [{ type: "function", function: { name: "f", parameters: { type: "object" } } }],
    });
    const parsed = requestFromJson(text);
    if ("error" in parsed) throw new Error(parsed.error);
    expect(parsed.request.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(parsed.request.messages[3]?.toolCallId).toBe("c1");
    expect(requestFromJson(requestToJson(parsed.request))).toEqual(parsed);
  });

  it("names what is wrong", () => {
    expect(requestFromJson('{"model":"m","messages":[{"role":"bot","content":"x"}]}')).toHaveProperty(
      "error",
    );
  });
});
