import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/models.functions", () => ({
  getChatModels: vi.fn().mockResolvedValue({
    models: [
      {
        id: "openai/gpt-6.1-sol",
        name: "GPT 6.1 Sol",
        ownedBy: "openai",
        surfaces: ["chat-completions", "responses"],
      },
      {
        id: "anthropic/claude-fable-5-1",
        name: "Claude Fable 5.1",
        ownedBy: "anthropic",
        surfaces: ["messages"],
      },
      {
        id: "google/gemini-3.8-flash",
        name: "Gemini 3.8 Flash",
        ownedBy: "google",
        surfaces: ["chat-completions"],
      },
    ],
  }),
}));

import { Route } from "@/routes/index";

function renderWorkbench() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(["chat-models"], {
    models: [
      {
        id: "openai/gpt-6.1-sol",
        name: "GPT 6.1 Sol",
        ownedBy: "openai",
        surfaces: ["chat-completions", "responses"],
      },
      {
        id: "anthropic/claude-fable-5-1",
        name: "Claude Fable 5.1",
        ownedBy: "anthropic",
        surfaces: ["messages"],
      },
      {
        id: "google/gemini-3.8-flash",
        name: "Gemini 3.8 Flash",
        ownedBy: "google",
        surfaces: ["chat-completions"],
      },
    ],
  });
  const Component = Route.options.component;
  if (!Component) throw new Error("Missing component");
  return render(
    <QueryClientProvider client={queryClient}>
      <Component />
    </QueryClientProvider>,
  );
}

describe("JSON-only streaming workbench UI", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces JSON-only input and auto-detects native protocols", () => {
    renderWorkbench();

    const editor = screen.getByLabelText("请求 JSON 输入");
    const sendBtn = screen.getByRole("button", { name: "发送 JSON" });

    fireEvent.change(editor, { target: { value: "普通文本对话" } });
    expect(sendBtn).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("JSON 格式错误");

    fireEvent.change(editor, {
      target: {
        value: JSON.stringify({
          model: "google/gemini-3.8-flash",
          contents: [{ role: "user", parts: [{ text: "hello" }] }],
        }),
      },
    });
    expect(sendBtn).not.toBeDisabled();
    expect(screen.getByText(/自动 → Google Gemini Native/)).toBeInTheDocument();

    fireEvent.change(editor, {
      target: {
        value: JSON.stringify({
          model: "anthropic/claude-fable-5-1",
          system: "You are helpful",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
    });
    expect(screen.getByText(/自动 → Anthropic Messages/)).toBeInTheDocument();
  });

  it("runs JSON array items concurrently and renders separate request streams", async () => {
    const encoder = new TextEncoder();
    let active = 0;
    let maxActive = 0;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        payload: { messages: { content: string }[] };
      };
      const text = body.payload.messages[0]?.content ?? "";
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, text === "one" ? 30 : 0));
      active -= 1;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(`${JSON.stringify({ t: "text", d: text })}\n${JSON.stringify({ t: "done" })}\n`),
            );
            controller.close();
          },
        }),
        { status: 200 },
      );
    });

    renderWorkbench();
    fireEvent.change(screen.getByLabelText("请求 JSON 输入"), {
      target: {
        value: JSON.stringify([
          { model: "openai/gpt-6.1-sol", messages: [{ role: "user", content: "one" }] },
          { model: "openai/gpt-6.1-sol", messages: [{ role: "user", content: "two" }] },
        ]),
      },
    });
    expect(screen.getByText("并发 2 个请求")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "发送 JSON" }));

    expect(await screen.findByText("req_1")).toBeInTheDocument();
    expect(await screen.findByText("req_2")).toBeInTheDocument();
    expect(await screen.findByText("one")).toBeInTheDocument();
    expect(await screen.findByText("two")).toBeInTheDocument();
    expect(maxActive).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("streams text and tool calls and renders structured HTTP error passback", async () => {
    const encoder = new TextEncoder();
    const ndjson = [
      JSON.stringify({
        t: "meta",
        model: "openai/gpt-6.1-sol",
        protocol: "chat-completions",
        surface: "chat-completions",
        bridged: false,
        stream: true,
      }),
      JSON.stringify({ t: "text", d: "正在查询" }),
      JSON.stringify({
        t: "tool_call",
        call: { id: "call_1", name: "get_weather", arguments: '{"city":"北京"}' },
      }),
      JSON.stringify({ t: "done", finishReason: "tool_calls" }),
    ].join("\n");

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(`${ndjson}\n`));
              controller.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 429,
            message: "请求太频繁",
            retryAfterMs: 3000,
            error: { error: { type: "rate_limit_error", message: "请求太频繁", http_status: 429 } },
          }),
          { status: 429, headers: { "Content-Type": "application/json" } },
        ),
      );

    renderWorkbench();
    const sendBtn = screen.getByRole("button", { name: "发送 JSON" });
    fireEvent.click(sendBtn);

    expect(await screen.findByText(/get_weather/)).toBeInTheDocument();
    expect(await screen.findByText(/追加回复到请求 JSON/)).toBeInTheDocument();

    // Send again to trigger 429 structured error passback
    fireEvent.click(screen.getByRole("button", { name: "发送 JSON" }));
    expect(await screen.findByText(/\[HTTP 429\] 请求太频繁/)).toBeInTheDocument();
    expect(await screen.findByText(/rate_limit_error/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
