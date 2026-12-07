import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { authorizePublicApiRequest } from "@/lib/public-api";
import { DEFAULT_PUBLIC_API_KEY } from "@/lib/public-api-default-key";

function request(auth: string | null) {
  return new Request("http://localhost/api/public/chat", {
    headers: auth ? { Authorization: `Bearer ${auth}` } : {},
  });
}

beforeEach(() => {
  vi.stubEnv("CHAT_API_KEY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("downstream API built-in default key", () => {
  it("authenticates the built-in default key when the project secret is absent", async () => {
    expect(await authorizePublicApiRequest(request(DEFAULT_PUBLIC_API_KEY))).toBeNull();
  });

  it("still rejects a wrong key when the project secret is absent", async () => {
    const response = await authorizePublicApiRequest(request("wrong-key"));

    expect(response?.status).toBe(401);
  });

  it("prefers the project secret over the built-in default", async () => {
    vi.stubEnv("CHAT_API_KEY", "project-secret");

    const wrong = await authorizePublicApiRequest(request(DEFAULT_PUBLIC_API_KEY));
    expect(wrong?.status).toBe(401);
    expect(await authorizePublicApiRequest(request("project-secret"))).toBeNull();
  });
});
