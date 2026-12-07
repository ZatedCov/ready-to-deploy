import { beforeEach, describe, expect, it, vi } from "vitest";

const listModels = vi.fn();
vi.mock("@lovable.dev/ai-gateway", () => ({ listModels: () => listModels() }));

import { handleModelsRequest } from "@/routes/api/models";

const model = (id: string) => ({
  id,
  name: id,
  owned_by: id.split("/")[0],
  supported_surfaces: ["chat-completions"],
  deprecated: false,
});

describe("/api/models", () => {
  beforeEach(() => listModels.mockReset());

  it("re-reads the upstream model list on every call", async () => {
    listModels
      .mockResolvedValueOnce({ data: [model("openai/gpt-6.1-sol")] })
      .mockResolvedValueOnce({ data: [model("openai/gpt-6.1-sol"), model("google/gemini-3.8-flash")] });

    const first = (await (await handleModelsRequest()).json()) as { models: { id: string }[] };
    const second = (await (await handleModelsRequest()).json()) as { models: { id: string }[] };

    expect(listModels).toHaveBeenCalledTimes(2);
    expect(first.models.map((m) => m.id)).toEqual(["openai/gpt-6.1-sol"]);
    expect(second.models.map((m) => m.id)).toEqual(["openai/gpt-6.1-sol", "google/gemini-3.8-flash"]);
  });

  it("is never cached and reports an upstream failure", async () => {
    listModels.mockRejectedValueOnce(new Error("down"));
    const res = await handleModelsRequest();
    expect(res.status).toBe(502);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});
