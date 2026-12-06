import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ handleChatRequest: vi.fn() }));
vi.mock("@/routes/api/chat", () => ({ handleChatRequest: mocks.handleChatRequest }));

import { handlePublicChatRequest } from "@/routes/api/public/chat";

function request(body: unknown, authenticated = true) {
  return new Request("http://localhost/api/public/chat", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(authenticated ? { Authorization: "Bearer test-key" } : {}),
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CHAT_API_KEY", "test-key");
});

describe("downstream public chat API", () => {
  it("rejects unauthenticated callers without invoking the model", async () => {
    const res = await handlePublicChatRequest(request({ model: "m", messages: [] }, false));
    expect(res.status).toBe(401);
    expect(mocks.handleChatRequest).not.toHaveBeenCalled();
  });

  it("runs array items concurrently and tags every streamed event", async () => {
    let active = 0;
    let maxActive = 0;
    mocks.handleChatRequest.mockImplementation(async (req: Request) => {
      const body = await req.json() as { payload: { text: string; delay: number } };
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, body.payload.delay));
      active -= 1;
      return new Response(
        `${JSON.stringify({ t: "text", d: body.payload.text })}\n${JSON.stringify({ t: "done" })}\n`,
        { status: 200 },
      );
    });

    const res = await handlePublicChatRequest(
      request([
        { text: "first", delay: 30 },
        { text: "second", delay: 0 },
      ]),
    );
    const lines = (await res.text()).trim().split("\n").map((line) => JSON.parse(line) as {
      requestId: string;
      requestIndex: number;
      event: { t: string; d?: string };
    });
    expect(res.status).toBe(200);
    expect(maxActive).toBe(2);
    expect(lines).toHaveLength(4);
    expect(lines.find((line) => line.event.d === "first")?.requestId).toBe("req_1");
    expect(lines.find((line) => line.event.d === "second")?.requestId).toBe("req_2");
  });

  it("preserves a failed item's native error inside its own stream", async () => {
    const nativeError = {
      error: {
        message: "reasoning_effort 不被该模型支持",
        type: "invalid_request_error",
        param: "reasoning_effort",
      },
    };
    mocks.handleChatRequest.mockResolvedValue(
      new Response(JSON.stringify({ status: 400, message: "上游明确错误", error: nativeError }), {
        status: 400,
      }),
    );
    const res = await handlePublicChatRequest(request([{ model: "m", messages: [] }]));
    const line = JSON.parse((await res.text()).trim()) as {
      requestId: string;
      event: { t: string; message: string; error: unknown };
    };
    expect(line.requestId).toBe("req_1");
    expect(line.event.t).toBe("error");
    expect(line.event.message).toBe("上游明确错误");
    expect(line.event.error).toEqual(nativeError);
  });

  it("keeps single-request status and error body unchanged", async () => {
    const errorBody = { error: { message: "upstream detail", type: "invalid_request_error" } };
    mocks.handleChatRequest.mockResolvedValue(
      new Response(JSON.stringify(errorBody), { status: 422 }),
    );
    const res = await handlePublicChatRequest(request({ model: "m", messages: [] }));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual(errorBody);
  });
});
