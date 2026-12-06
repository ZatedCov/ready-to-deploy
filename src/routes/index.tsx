import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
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
import { ArrowUp, Braces, MessagesSquare, Plus, RotateCcw, Square } from "lucide-react";
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { MessageRow, RoleSelect, type ChatMessage } from "@/components/chat/message-row";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { TemplateMenu } from "@/components/chat/template-menu";
import {
  formatTools,
  parseToolsJson,
  type Role,
  type StreamEvent,
  type ToolCall,
} from "@/lib/chat-types";
import {
  EXAMPLE_TEMPLATE,
  SURFACES,
  requestFromJson,
  requestToJson,
  templatesFromJson,
  templatesToJson,
  type ChatRequest,
  type Template,
} from "@/lib/chat-template";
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

type Status = "ready" | "submitted" | "streaming";

const CUSTOM = "__custom__";
const TOOLS_PLACEHOLDER = `[
  {
    "type": "function",
    "function": {
      "name": "get_weather",
      "description": "查询城市天气",
      "parameters": {
        "type": "object",
        "properties": { "city": { "type": "string" } },
        "required": ["city"]
      }
    }
  }
]`;

/** Bare names resolve only when exactly one vendor offers them, as the server does. */
function findModel<T extends { id: string }>(models: T[], requested: string): T | undefined {
  const id = requested.trim();
  const exact = models.find((m) => m.id === id);
  if (exact || id.includes("/")) return exact;
  const bare = models.filter((m) => m.id.slice(m.id.indexOf("/") + 1) === id);
  return bare.length === 1 ? bare[0] : undefined;
}

/** The first tool call in the history that no tool message has answered yet. */
function nextPendingCallId(messages: ChatMessage[]): string {
  const answered = new Set(messages.map((m) => m.toolCallId).filter(Boolean));
  for (const m of messages) {
    for (const c of m.toolCalls ?? []) if (!answered.has(c.id)) return c.id;
  }
  return "";
}

function ChatPage() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [status, setStatus] = useState<Status>("ready");
  const [notice, setNotice] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const { data: modelData } = useSuspenseQuery(modelsQuery);
  const models = modelData.models;

  const [picked, setPicked] = useState<string>("");
  const [customModel, setCustomModel] = useState("");
  useEffect(() => {
    if (models.length && picked !== CUSTOM && !models.some((m) => m.id === picked)) {
      setPicked(models.find((m) => m.id === DEFAULT_MODEL)?.id ?? models[0]?.id ?? "");
    }
  }, [models, picked]);
  const isCustom = picked === CUSTOM;
  const model = isCustom ? customModel.trim() : picked;
  const surfaces = findModel(models, model)?.surfaces ?? [];
  const [surface, setSurface] = useState<string>("");
  useEffect(() => {
    if (surfaces.length && !surfaces.includes(surface as never)) setSurface(surfaces[0] ?? "");
  }, [surfaces, surface]);
  const vendors = [...new Set(models.map((m) => m.ownedBy))];

  const [role, setRole] = useState<Role>("user");
  const [text, setText] = useState("");
  const [toolCallId, setToolCallId] = useState("");
  const [toolsOpen, setToolsOpen] = useState(false);
  const [toolsText, setToolsText] = useState("");
  const parsedTools = parseToolsJson(toolsText);
  const toolsError = "error" in parsedTools ? parsedTools.error : null;
  const toolCount = "tools" in parsedTools ? parsedTools.tools.length : 0;

  const busy = status !== "ready";

  const [view, setView] = useState<"chat" | "json">("chat");
  const [jsonDraft, setJsonDraft] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [templates, setTemplates] = useState<Template[]>([{ ...EXAMPLE_TEMPLATE, id: "example" }]);

  /** The request as it stands in the interface. */
  function currentRequest(history: ChatMessage[]): ChatRequest {
    const sf = SURFACES.find((x) => x === surface && surfaces.includes(x));
    return {
      model,
      ...(sf ? { surface: sf } : {}),
      messages: history.map(({ id: _id, ...rest }) => rest),
      tools: "tools" in parsedTools ? parsedTools.tools : [],
    };
  }

  /** Loads a whole request into the interface and returns its messages with ids. */
  function applyRequest(req: ChatRequest): ChatMessage[] {
    const known = models.find((m) => m.id === req.model);
    if (known) {
      setPicked(known.id);
    } else {
      setPicked(CUSTOM);
      setCustomModel(req.model);
    }
    if (req.surface) setSurface(req.surface);
    setToolsText(req.tools.length ? formatTools(req.tools) : "");
    if (req.tools.length) setToolsOpen(true);
    const history = req.messages.map((m) => ({ ...m, id: crypto.randomUUID() }));
    setMessages(history);
    setNotice(null);
    const pending = nextPendingCallId(history);
    setRole(pending ? "tool" : "user");
    setToolCallId(pending);
    return history;
  }

  async function run(history: ChatMessage[], req: ChatRequest = currentRequest(history)) {
    if (!req.model) return;
    const assistantId = crypto.randomUUID();
    setNotice(null);
    setStatus("submitted");
    const controller = new AbortController();
    abortRef.current = controller;
    let content = "";
    const calls: ToolCall[] = [];
    const render = () => {
      const reply: ChatMessage = { id: assistantId, role: "assistant", content };
      if (calls.length) reply.toolCalls = [...calls];
      setMessages([...history, reply]);
    };
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: req.model,
          ...(req.surface ? { surface: req.surface } : {}),
          messages: req.messages,
          ...(req.tools.length ? { tools: req.tools } : {}),
        }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(res.status === 400 ? await res.text() : "网络出错了，请稍后再试。");
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let failure: string | null = null;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line) continue;
          const event = JSON.parse(line) as StreamEvent;
          if (event.t === "text") content += event.d;
          else if (event.t === "tool_call") calls.push(event.call);
          else failure = event.message;
        }
        if (content || calls.length) {
          setStatus("streaming");
          render();
        }
      }
      if (failure) setNotice(failure);
      else if (!content && !calls.length) setNotice("模型没有返回内容。");
      // After a tool call, the natural next message is the tool's result.
      const firstCall = calls[0];
      if (firstCall) {
        setRole("tool");
        setToolCallId(firstCall.id);
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setNotice(err instanceof Error && err.message ? err.message : "网络出错了，请稍后再试。");
      }
    } finally {
      abortRef.current = null;
      setStatus("ready");
    }
  }

  /** Builds the composer's message, or null when there is nothing to add. */
  function draftMessage(): ChatMessage | null {
    if (!text.trim()) return null;
    const msg: ChatMessage = { id: crypto.randomUUID(), role, content: text.trim() };
    if (role === "tool" && toolCallId.trim()) msg.toolCallId = toolCallId.trim();
    return msg;
  }

  function afterAdd(history: ChatMessage[]) {
    setText("");
    if (role === "tool") {
      const next = nextPendingCallId(history);
      setToolCallId(next);
      if (!next) setRole("user");
    }
  }

  function addOnly() {
    const msg = draftMessage();
    if (!msg || busy) return;
    const history = [...messages, msg];
    setMessages(history);
    afterAdd(history);
  }

  function openJson() {
    setJsonDraft(requestToJson(currentRequest(messages)));
    setJsonError(null);
    setView("json");
  }

  /** Applies the JSON view's text; returns the request and its messages, or null when invalid. */
  function applyJson(): { req: ChatRequest; history: ChatMessage[] } | null {
    const parsed = requestFromJson(jsonDraft);
    if ("error" in parsed) {
      setJsonError(parsed.error);
      return null;
    }
    setJsonError(null);
    return { req: parsed.request, history: applyRequest(parsed.request) };
  }

  function saveTemplate(name: string) {
    setTemplates((prev) => [
      ...prev,
      { id: crypto.randomUUID(), name, request: currentRequest(messages) },
    ]);
  }

  function exportTemplates() {
    const blob = new Blob([templatesToJson(templates)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "xiaoguai-templates.json";
    a.click();
    URL.revokeObjectURL(url);
  }

  async function importTemplates(file: File) {
    const parsed = templatesFromJson(await file.text(), () => crypto.randomUUID());
    if ("error" in parsed) {
      setNotice(parsed.error);
      return;
    }
    setTemplates((prev) => [...prev, ...parsed.templates]);
  }

  function send() {
    if (busy) return;
    if (view === "json") {
      const applied = applyJson();
      if (!applied || !applied.history.length) return;
      setView("chat");
      void run(applied.history, applied.req);
      return;
    }
    if (!model || toolsError) return;
    const msg = draftMessage();
    const history = msg ? [...messages, msg] : messages;
    if (!history.length) return;
    if (msg) {
      setMessages(history);
      afterAdd(history);
    }
    void run(history);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  }

  function reset() {
    abortRef.current?.abort();
    setMessages([]);
    setNotice(null);
    setRole("user");
    setToolCallId("");
  }

  return (
    <div className="flex h-dvh flex-col bg-background">
      <header className="flex items-center justify-between border-b border-border px-4 py-3 sm:px-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <Mascot className="size-8 shrink-0" />
          <h1 className="truncate font-display text-lg font-bold tracking-tight text-foreground">
            小怪
          </h1>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            variant={view === "json" ? "secondary" : "ghost"}
            size="sm"
            disabled={busy}
            aria-pressed={view === "json"}
            onClick={() => (view === "json" ? setView("chat") : openJson())}
          >
            {view === "json" ? (
              <MessagesSquare className="size-4" />
            ) : (
              <Braces className="size-4" />
            )}
            {view === "json" ? "返回对话" : "JSON"}
          </Button>
          <TemplateMenu
            templates={templates}
            disabled={busy}
            onLoad={(t) => {
              applyRequest(t.request);
              setView("chat");
            }}
            onSave={saveTemplate}
            onDelete={(id) => setTemplates((prev) => prev.filter((t) => t.id !== id))}
            onExport={exportTemplates}
            onImport={(file) => void importTemplates(file)}
          />
          <Button
            variant="ghost"
            size="sm"
            onClick={reset}
            disabled={messages.length === 0}
            aria-label="清空对话"
          >
            <RotateCcw className="size-4" />
            <span className="hidden sm:inline">清空对话</span>
          </Button>
        </div>
      </header>

      {view === "json" ? (
        <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col gap-2 px-4 py-4 sm:px-6">
          <p className="text-xs text-muted-foreground">
            整段请求，写法和原生接口的请求体一样：model、messages（含
            tool_calls、tool_call_id）、tools。format 可选 chat-completions / responses / messages。
          </p>
          <Textarea
            aria-label="请求 JSON"
            value={jsonDraft}
            onChange={(e) => setJsonDraft(e.target.value)}
            spellCheck={false}
            className="min-h-0 flex-1 resize-none font-mono text-xs"
          />
          {jsonError && (
            <p role="alert" className="text-xs text-destructive">
              {jsonError}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                if (applyJson()) setView("chat");
              }}
            >
              应用到对话
            </Button>
            <Button size="sm" onClick={send}>
              <ArrowUp className="size-4" />
              发送请求
            </Button>
          </div>
        </div>
      ) : (
        <>
          <Conversation className="flex-1">
            <ConversationContent className="mx-auto w-full max-w-3xl gap-2.5">
              {messages.length === 0 ? (
                <ConversationEmptyState
                  icon={<Mascot className="size-20" />}
                  title="小怪在。👋"
                  description="直接提问，或先添加 system、assistant、tool 消息再发送。每条消息的角色和内容都能改。"
                />
              ) : (
                messages.map((m, i) => (
                  <MessageRow
                    key={m.id}
                    message={m}
                    index={i}
                    disabled={busy}
                    onChange={(next) =>
                      setMessages((prev) => prev.map((x) => (x.id === next.id ? next : x)))
                    }
                    onDelete={() => setMessages((prev) => prev.filter((x) => x.id !== m.id))}
                  />
                ))
              )}
              {status === "submitted" && (
                <div className="px-3 py-2 text-sm">
                  <Shimmer>小怪正在思考…</Shimmer>
                </div>
              )}
              {notice && (
                <p
                  role="alert"
                  className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"
                >
                  ⚠️ {notice}
                </p>
              )}
            </ConversationContent>
            <ConversationScrollButton />
          </Conversation>

          <div className="mx-auto w-full max-w-3xl px-4 pb-4 sm:px-6">
            <div className="rounded-xl border border-input bg-card shadow-xs focus-within:ring-3 focus-within:ring-ring/40">
              {toolsOpen && (
                <div className="border-b border-border p-2">
                  <Textarea
                    aria-label="tools（JSON）"
                    value={toolsText}
                    onChange={(e) => setToolsText(e.target.value)}
                    placeholder={TOOLS_PLACEHOLDER}
                    rows={8}
                    spellCheck={false}
                    className="max-h-64 resize-y border-none font-mono text-xs shadow-none focus-visible:ring-0"
                  />
                  {toolsError && <p className="px-3 pb-1 text-xs text-destructive">{toolsError}</p>}
                </div>
              )}
              <div className="flex items-center gap-2 px-2 pt-2">
                <RoleSelect value={role} onChange={setRole} disabled={busy} label="新消息的角色" />
                {role === "tool" && (
                  <Input
                    aria-label="tool_call_id"
                    placeholder="tool_call_id"
                    value={toolCallId}
                    onChange={(e) => setToolCallId(e.target.value)}
                    className="h-7 min-w-0 flex-1 font-mono text-xs"
                  />
                )}
              </div>
              <Textarea
                aria-label="消息内容"
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={role === "tool" ? "填写工具的返回结果…" : "和小怪说点什么…"}
                rows={2}
                autoFocus
                className="max-h-48 min-h-14 resize-none border-none bg-transparent shadow-none focus-visible:ring-0"
              />
              <div className="flex flex-wrap items-center gap-1 px-2 pb-2">
                <Select
                  value={picked}
                  // Radix can emit "" when the select re-renders while disabled; ignore it so the choice sticks.
                  onValueChange={(v) => {
                    if (v) setPicked(v);
                  }}
                  disabled={busy}
                >
                  <SelectTrigger
                    aria-label="选择模型"
                    className="h-8 w-auto max-w-[45%] border-none bg-transparent text-xs shadow-none"
                  >
                    <SelectValue placeholder={modelData.error ?? "暂无可用模型"} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={CUSTOM}>自定义模型…</SelectItem>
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
                {isCustom && (
                  <Input
                    aria-label="自定义模型 ID"
                    placeholder="模型 ID，如 openai/gpt-6.1-sol"
                    value={customModel}
                    onChange={(e) => setCustomModel(e.target.value)}
                    disabled={busy}
                    className="h-8 w-56 max-w-full font-mono text-xs"
                  />
                )}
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
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-expanded={toolsOpen}
                  onClick={() => setToolsOpen((o) => !o)}
                  className="h-8 px-2 font-mono text-xs"
                >
                  tools{toolCount ? ` (${toolCount})` : ""}
                </Button>
                <div className="flex-1" />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={addOnly}
                  disabled={busy || !text.trim()}
                  className="h-8 px-2 text-xs"
                >
                  <Plus className="size-3.5" />
                  仅添加
                </Button>
                {busy ? (
                  <Button
                    type="button"
                    size="icon"
                    className="size-8"
                    aria-label="停止回答"
                    onClick={() => abortRef.current?.abort()}
                  >
                    <Square className="size-3.5" />
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="icon"
                    className="size-8"
                    aria-label="发送"
                    onClick={send}
                    disabled={
                      !model || Boolean(toolsError) || (!text.trim() && messages.length === 0)
                    }
                  >
                    <ArrowUp className="size-4" />
                  </Button>
                )}
              </div>
            </div>
            <p className="mt-2 text-center text-xs text-muted-foreground">
              {busy
                ? "点击方块按钮可停止回答"
                : "回车发送并调用模型；“仅添加”只把消息放进对话。使用平台内置模型，按账号积分计费"}
            </p>
          </div>
        </>
      )}
    </div>
  );
}
