import { describe, expect, it } from "vitest";
import { ndjsonToNativeJson, ndjsonToNativeSse } from "@/lib/native-sse";

const nd = (events: unknown[]) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";
async function sse(events: unknown[]) {
  const body = new Response(nd(events)).body!;
  return new Response(ndjsonToNativeSse(body)).text();
}

describe("native output", () => {
  it("emits OpenAI chat chunks as SSE and ends with [DONE]", async () => {
    const out = await sse([
      { t: "meta", protocol: "chat", surface: "chat", bridged: false },
      { t: "text", d: "hi" },
      { t: "raw", event: { object: "chat.completion.chunk", choices: [] } },
    ]);
    expect(out).toBe('data: {"object":"chat.completion.chunk","choices":[]}\n\ndata: [DONE]\n\n');
  });

  it("names Anthropic events and sends a native error frame mid-stream", async () => {
    const out = await sse([
      { t: "meta", protocol: "anthropic", surface: "messages", bridged: false },
      { t: "raw", event: { type: "message_start" } },
      { t: "error", status: 529, message: "x", error: { type: "overloaded_error", message: "x" } },
    ]);
    expect(out).toContain("event: message_start\n");
    expect(out).toContain('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"x"}}');
    expect(out).not.toContain("[DONE]");
  });

  it("returns the native response object for stream:false", async () => {
    const r = await ndjsonToNativeJson(nd([{ t: "meta" }, { t: "response", response: { id: "a" } }]));
    expect(r).toEqual({ status: 200, json: { id: "a" } });
  });
});
