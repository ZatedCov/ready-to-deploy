import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetchChatModels: vi.fn() }));
vi.mock("@/lib/models.server", () => ({ fetchChatModels: mocks.fetchChatModels }));

import { handlePublicModelsRequest } from "@/routes/api/public/models";

function request(authenticated = true) {
  return new Request("http://localhost/api/public/models", {
    headers: authenticated ? { Authorization: "Bearer test-key" } : {},
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CHAT_API_KEY", "test-key");
});

describe("downstream public models API", () => {
  it("rejects unauthenticated callers without reading the model catalog", async () => {
    const response = await handlePublicModelsRequest(request(false));

    expect(response.status).toBe(401);
    expect(mocks.fetchChatModels).not.toHaveBeenCalled();
  });

  it("returns the current model catalog with CORS enabled", async () => {
    const models = [
      {
        id: "openai/gpt-6.1-sol",
        name: "GPT 6.1 Sol",
        ownedBy: "openai",
        surfaces: ["chat-completions", "responses"],
      },
    ];
    mocks.fetchChatModels.mockResolvedValue(models);

    const response = await handlePublicModelsRequest(request());

    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await response.json()).toEqual({ object: "list", data: models });
  });

  it("preserves available upstream error details", async () => {
    const upstreamError = Object.assign(new Error("catalog unavailable"), {
      httpStatus: 429,
      code: "rate_limited",
      remote: { type: "rate_limit_error", param: "model" },
    });
    mocks.fetchChatModels.mockRejectedValue(upstreamError);

    const response = await handlePublicModelsRequest(request());

    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({
      status: 429,
      message: "catalog unavailable",
      error: {
        message: "catalog unavailable",
        code: "rate_limited",
        remote: { type: "rate_limit_error", param: "model" },
      },
    });
  });
});
