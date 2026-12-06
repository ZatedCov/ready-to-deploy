import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { queryOptions, useSuspenseQuery } from "@tanstack/react-query";
import { getChatModels } from "@/lib/models.functions";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { RotateCcw } from "lucide-react";
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import {
  PromptInput,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTextarea,
  type PromptInputMessage,
} from "@/components/ai-elements/prompt-input";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Button } from "@/components/ui/button";

const modelsQuery = queryOptions({
  queryKey: ["chat-models"],
  queryFn: () => getChatModels(),
  staleTime: 5 * 60 * 1000,
});

const SURFACE_LABELS: Record<string, string> = {
  "chat-completions": "Chat Completions",
  responses: "Responses",
  messages: "Messages",
};

const DEFAULT_MODEL = "openai/gpt-6.1-sol";

export const Route = createFileRoute("/")({
  loader: ({ context }) => context.queryClient.ensureQueryData(modelsQuery),
  head: () => ({
    meta: [
      { title: "小怪 · AI 对话" },
      { name: "description", content: "和小怪聊天：直接、具体的 AI 助手。" },
      { property: "og:title", content: "小怪 · AI 对话" },
      { property: "og:description", content: "和小怪聊天：直接、具体的 AI 助手。" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: ChatPage,
});

type ChatMessage = { id: string; role: "user" | "assistant"; content: string };
type Status = "ready" | "submitted" | "streaming" | "error";

function Mascot({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
      <path d="M14 22 L10 6 L24 16 Z M50 22 L54 6 L40 16 Z" className="fill-primary" />
      <rect x="10" y="14" width="44" height="42" rx="18" className="fill-primary" />
      <circle cx="24" cy="32" r="6" className="fill-primary-foreground" />
      <circle cx="40" cy="32" r="6" className="fill-primary-foreground" />
      <circle cx="25" cy="33" r="2.5" className="fill-foreground" />
      <circle cx="41" cy="33" r="2.5" className="fill-foreground" />
      <path
        d="M26 45 Q32 50 38 45"
        strokeWidth="3"
        strokeLinecap="round"
        fill="none"
        className="stroke-primary-foreground"
      />
    </svg>
  );
}

function ChatPage() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [status, setStatus] = useState<Status>("ready");
  const abortRef = useRef<AbortController | null>(null);
  const { data: modelData } = useSuspenseQuery(modelsQuery);
  const models = modelData.models;
  const [model, setModel] = useState<string>("");
  useEffect(() => {
    if (models.length && !models.some((m) => m.id === model)) {
      setModel(models.find((m) => m.id === DEFAULT_MODEL)?.id ?? models[0]?.id ?? "");
    }
  }, [models, model]);
  const surfaces = models.find((m) => m.id === model)?.surfaces ?? [];
  const [surface, setSurface] = useState<string>("");
  useEffect(() => {
    if (surfaces.length && !surfaces.includes(surface as never)) setSurface(surfaces[0] ?? "");
  }, [surfaces, surface]);
  const vendors = [...new Set(models.map((m) => m.ownedBy))];

  async function send(text: string) {
    const userMsg: ChatMessage = { id: crypto.randomUUID(), role: "user", content: text };
    const history = [...messages, userMsg];
    const assistantId = crypto.randomUUID();
    setMessages(history);
    setStatus("submitted");
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          surface,
          messages: history.map(({ role, content }) => ({ role, content })),
        }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const msg = res.status === 400 ? await res.text() : "网络出错了，请稍后再试。";
        throw new Error(msg);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let acc = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        acc += decoder.decode(value, { stream: true });
        setStatus("streaming");
        const snapshot = acc;
        setMessages([...history, { id: assistantId, role: "assistant", content: snapshot }]);
      }
      setStatus("ready");
    } catch (err) {
      if (controller.signal.aborted) {
        setStatus("ready");
      } else {
        setMessages((prev) => [
          ...prev.filter((m) => m.id !== assistantId),
          {
            id: assistantId,
            role: "assistant",
            content: `> ⚠️ ${err instanceof Error && err.message ? err.message : "网络出错了，请稍后再试。"}`,
          },
        ]);
        setStatus("error");
      }
    } finally {
      abortRef.current = null;
    }
  }

  function handleSubmit(message: PromptInputMessage) {
    const text = message.text.trim();
    if (!text || !model || status === "submitted" || status === "streaming") return;
    void send(text);
  }

  function reset() {
    abortRef.current?.abort();
    setMessages([]);
    setStatus("ready");
  }

  const busy = status === "submitted" || status === "streaming";

  return (
    <div className="flex h-dvh flex-col bg-background">
      <header className="flex items-center justify-between border-b border-border px-4 py-3 sm:px-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <Mascot className="size-8 shrink-0" />
          <h1
            className="truncate font-display text-lg font-bold tracking-tight text-foreground"
          >
            小怪
          </h1>
        </div>
        <Button variant="ghost" size="sm" onClick={reset} disabled={messages.length === 0}>
          <RotateCcw className="size-4" />
          清空对话
        </Button>
      </header>

      <Conversation className="flex-1">
        <ConversationContent className="mx-auto w-full max-w-3xl">
          {messages.length === 0 ? (
            <ConversationEmptyState
              icon={<Mascot className="size-20" />}
              title="小怪在。👋"
              description="有什么想问的，直接说吧。刷新页面后对话会清空。"
            />
          ) : (
            messages.map((m) => (
              <Message from={m.role} key={m.id}>
                <MessageContent>
                  {m.role === "assistant" ? (
                    <MessageResponse>{m.content}</MessageResponse>
                  ) : (
                    m.content
                  )}
                </MessageContent>
              </Message>
            ))
          )}
          {status === "submitted" && (
            <Message from="assistant">
              <MessageContent>
                <Shimmer>小怪正在思考…</Shimmer>
              </MessageContent>
            </Message>
          )}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>

      <div className="mx-auto w-full max-w-3xl px-4 pb-4 sm:px-6">
        <PromptInput onSubmit={handleSubmit}>
          <PromptInputTextarea placeholder="和小怪说点什么…" autoFocus />
          <PromptInputFooter className="gap-1">
            <Select
              value={model}
              // Radix can emit "" when the select re-renders while disabled; ignore it so the choice sticks.
              onValueChange={(v) => {
                if (v) setModel(v);
              }}
              disabled={busy || models.length === 0}
            >
              <SelectTrigger
                aria-label="选择模型"
                className="h-8 w-auto max-w-[45%] border-none bg-transparent text-xs shadow-none"
              >
                <SelectValue placeholder={modelData.error ?? "暂无可用模型"} />
              </SelectTrigger>
              <SelectContent>
                {vendors.map((v) => (
                  <SelectGroup key={v}>
                    <SelectLabel className="capitalize">{v}</SelectLabel>
                    {models
                      .filter((m) => m.ownedBy === v)
                      .map((m) => (
                        <SelectItem key={m.id} value={m.id}>
                          {m.name}
                        </SelectItem>
                      ))}
                  </SelectGroup>
                ))}
              </SelectContent>
            </Select>
            {surfaces.length > 1 && (
              <Select
                value={surface}
                onValueChange={(v) => {
                  if (v) setSurface(v);
                }}
                disabled={busy}
              >
                <SelectTrigger
                  aria-label="选择接口格式"
                  className="h-8 w-auto border-none bg-transparent text-xs shadow-none"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {surfaces.map((sf) => (
                    <SelectItem key={sf} value={sf}>
                      {SURFACE_LABELS[sf]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <div className="flex-1" />
            <PromptInputSubmit
              status={status}
              onStop={() => abortRef.current?.abort()}
              disabled={!model}
            />
          </PromptInputFooter>
        </PromptInput>
        <p className="mt-2 text-center text-xs text-muted-foreground">
          {busy ? "点击方块按钮可停止回答" : "使用平台内置模型，按账号积分计费"}
        </p>
      </div>
    </div>
  );
}
