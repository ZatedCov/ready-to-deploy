import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { queryOptions, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowUp,
  Braces,
  Check,
  Copy,
  CornerDownLeft,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Square,
  Wand2,
  Wrench,
} from "lucide-react";
import { getChatModels } from "@/lib/models.functions";
import type { ChatModelOption } from "@/lib/models.server";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { MessageResponse } from "@/components/ai-elements/message";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { TemplateMenu } from "@/components/chat/template-menu";
import { BatchResults, type BatchResultItem } from "@/components/chat/batch-results";
import {
  PROTOCOL_LABELS,
  PROTOCOLS,
  appendReplyToRequestObject,
  detectRequestProtocol,
  isRecord,
  parseJsonRequestText,
  type ProtocolId,
  type ProtocolMode,
  type ParsedNativeRequest,
  type StreamEvent,
  type SurfaceId,
  type ToolCall,
  type UnknownRecord,
} from "@/lib/chat-types";
import {
  BUILTIN_PRESETS,
  DEFAULT_JSON_DRAFT,
  templatesFromJson,
  templatesToJson,
  type Template,
} from "@/lib/chat-template";

const modelsQuery = queryOptions({
  queryKey: ["chat-models"],
  queryFn: () => getChatModels(),
  staleTime: 5 * 60 * 1000,
});

export const Route = createFileRoute("/")({
  loader: ({ context }) => context.queryClient.ensureQueryData(modelsQuery),
  head: () => ({
    meta: [
      { title: "小怪 · 原生 JSON 对话工作台" },
      { name: "description", content: "纯 JSON 请求与实时流式响应工作台，自动识别四大原生协议。" },
      { property: "og:title", content: "小怪 · 原生 JSON 对话工作台" },
      {
        property: "og:description",
        content: "纯 JSON 请求与实时流式响应工作台，自动识别四大原生协议。",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: JsonWorkbenchPage,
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

type RunStatus = "idle" | "connecting" | "streaming" | "done" | "aborted" | "error";

type ResponseMeta = {
  model: string;
  protocol: ProtocolId;
  surface: SurfaceId;
  bridged: boolean;
  stream: boolean;
};

type ErrorDetails = {
  status: number;
  message: string;
  retryAfterMs?: number;
  payload: UnknownRecord;
};

type StreamingToolCall = {
  index: number;
  id: string;
  name: string;
  arguments: string;
  thoughtSignature?: string;
  done: boolean;
};

function findModelMatch<T extends { id: string }>(models: T[], requested: string): T | undefined {
  const trimmed = requested.trim();
  const normalized = trimmed.startsWith("models/") ? trimmed.slice("models/".length) : trimmed;
  if (!normalized) return undefined;
  const exact = models.find((m) => m.id === normalized);
  if (exact) return exact;
  const lower = normalized.toLowerCase();
  const exactCI = models.find((m) => m.id.toLowerCase() === lower);
  if (exactCI || normalized.includes("/")) return exactCI;
  const bare = models.filter((m) => {
    const slash = m.id.indexOf("/");
    return slash !== -1 && m.id.slice(slash + 1).toLowerCase() === lower;
  });
  return bare.length === 1 ? bare[0] : undefined;
}

function prettyMaybeJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

async function readHttpError(res: Response): Promise<ErrorDetails> {
  const rawText = await res.text();
  let payload: UnknownRecord = {
    error: { message: rawText || `HTTP ${res.status}`, status: res.status },
  };
  let message = rawText || `请求失败（HTTP ${res.status}）`;
  let retryAfterMs: number | undefined;
  try {
    const parsedErr: unknown = JSON.parse(rawText);
    if (isRecord(parsedErr)) {
      payload = isRecord(parsedErr["error"]) ? parsedErr["error"] : parsedErr;
      if (typeof parsedErr["message"] === "string") message = parsedErr["message"];
      if (typeof parsedErr["retryAfterMs"] === "number") retryAfterMs = parsedErr["retryAfterMs"];
    }
  } catch {
    // Keep the original non-JSON upstream error text.
  }
  return {
    status: res.status,
    message,
    payload,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

function JsonWorkbenchPage() {
  const { data: modelData } = useSuspenseQuery(modelsQuery);
  const models = modelData.models;
  const queryClient = useQueryClient();
  const [refreshingModels, setRefreshingModels] = useState(false);
  const refreshModels = async () => {
    setRefreshingModels(true);
    try {
      const res = await fetch("/api/models", { cache: "no-store" });
      const data = (await res.json()) as { models?: ChatModelOption[]; error?: string };
      queryClient.setQueryData(modelsQuery.queryKey, {
        models: data.models ?? [],
        ...(data.error ? { error: data.error } : {}),
      });
    } catch {
      queryClient.setQueryData(modelsQuery.queryKey, {
        models: [],
        error: "模型列表暂时获取失败",
      });
    } finally {
      setRefreshingModels(false);
    }
  };
  const vendors = useMemo(() => [...new Set(models.map((m) => m.ownedBy))], [models]);

  const [jsonText, setJsonText] = useState<string>(DEFAULT_JSON_DRAFT);
  const [protocolMode, setProtocolMode] = useState<ProtocolMode>("auto");
  const [templates, setTemplates] = useState<Template[]>(BUILTIN_PRESETS);
  const [outputTab, setOutputTab] = useState<"preview" | "stream" | "json">("preview");

  // Streaming / response state
  const [status, setStatus] = useState<RunStatus>("idle");
  const [meta, setMeta] = useState<ResponseMeta | null>(null);
  const [textOutput, setTextOutput] = useState("");
  const [thinkingOutput, setThinkingOutput] = useState("");
  const [toolCalls, setToolCalls] = useState<StreamingToolCall[]>([]);
  const [rawEvents, setRawEvents] = useState<UnknownRecord[]>([]);
  const [finalResponse, setFinalResponse] = useState<UnknownRecord | null>(null);
  const [usage, setUsage] = useState<UnknownRecord | null>(null);
  const [finishReason, setFinishReason] = useState<string | null>(null);
  const [errorDetails, setErrorDetails] = useState<ErrorDetails | null>(null);
  const [batchResults, setBatchResults] = useState<BatchResultItem[]>([]);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const batchAbortRef = useRef<Map<string, AbortController>>(new Map());
  const batchStoppedRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startedAtRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      for (const controller of batchAbortRef.current.values()) controller.abort();
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const parsed = useMemo(() => parseJsonRequestText(jsonText), [jsonText]);
  const primaryRequest = useMemo<ParsedNativeRequest | undefined>(() => {
    if (!parsed.ok) return undefined;
    if ("requests" in parsed) return parsed.requests[0];
    return {
      payload: parsed.payload,
      model: parsed.model,
      stream: parsed.stream,
      ...(parsed.explicitProtocol ? { explicitProtocol: parsed.explicitProtocol } : {}),
    };
  }, [parsed]);
  const matchedModel = useMemo(
    () => (primaryRequest ? findModelMatch(models, primaryRequest.model) : undefined),
    [models, primaryRequest],
  );
  const detected = useMemo(() => {
    if (!primaryRequest) return null;
    return detectRequestProtocol(primaryRequest.payload, {
      override: protocolMode,
      ...(matchedModel ? { modelSurfaces: matchedModel.surfaces } : {}),
    });
  }, [primaryRequest, protocolMode, matchedModel]);

  const busy = status === "connecting" || status === "streaming";
  const currentStreamFlag = parsed.ok ? parsed.stream : true;

  function clearResponse() {
    abortRef.current?.abort();
    for (const controller of batchAbortRef.current.values()) controller.abort();
    batchAbortRef.current.clear();
    batchStoppedRef.current = false;
    setStatus("idle");
    setMeta(null);
    setTextOutput("");
    setThinkingOutput("");
    setToolCalls([]);
    setRawEvents([]);
    setFinalResponse(null);
    setUsage(null);
    setFinishReason(null);
    setErrorDetails(null);
    setBatchResults([]);
    setElapsedMs(null);
  }

  function updateJsonField(mutator: (obj: UnknownRecord) => void) {
    if (!parsed.ok) return;
    if ("requests" in parsed) {
      const clones = structuredClone(parsed.payload);
      for (const clone of clones) mutator(clone);
      setJsonText(JSON.stringify(clones, null, 2));
      return;
    }
    const clone: UnknownRecord = structuredClone(parsed.payload);
    mutator(clone);
    setJsonText(JSON.stringify(clone, null, 2));
  }

  function handleModelPick(nextModelId: string) {
    if (!nextModelId) return;
    if (parsed.ok) {
      updateJsonField((obj) => {
        obj["model"] = nextModelId;
      });
    } else {
      setJsonText(
        JSON.stringify(
          {
            model: nextModelId,
            stream: true,
            messages: [{ role: "user", content: "" }],
          },
          null,
          2,
        ),
      );
    }
  }

  function handleStreamToggle(checked: boolean) {
    if (!parsed.ok) return;
    updateJsonField((obj) => {
      obj["stream"] = checked;
    });
  }

  function formatEditorJson() {
    if (!parsed.ok) return;
    setJsonText(JSON.stringify(parsed.payload, null, 2));
  }

  async function copyText(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  function stopAllRequests() {
    batchStoppedRef.current = true;
    abortRef.current?.abort();
    for (const controller of batchAbortRef.current.values()) controller.abort();
  }

  async function sendBatchJsonRequest(requests: ParsedNativeRequest[]) {
    batchStoppedRef.current = false;
    batchAbortRef.current.clear();
    setStatus("connecting");
    setMeta(null);
    setTextOutput("");
    setThinkingOutput("");
    setToolCalls([]);
    setRawEvents([]);
    setFinalResponse(null);
    setUsage(null);
    setFinishReason(null);
    setErrorDetails(null);
    setImportNotice(null);
    startedAtRef.current = performance.now();
    setElapsedMs(0);

    const initialResults: BatchResultItem[] = requests.map((request, index) => {
      const matched = findModelMatch(models, request.model);
      const detectedRequest = detectRequestProtocol(request.payload, {
        override: protocolMode,
        ...(matched ? { modelSurfaces: matched.surfaces } : {}),
      });
      return {
        requestId: `req_${index + 1}`,
        index,
        model: request.model,
        protocol: detectedRequest.protocol,
        status: "connecting",
        textOutput: "",
        thinkingOutput: "",
        toolCalls: [],
        rawEventCount: 0,
        finalResponse: null,
        elapsedMs: 0,
      };
    });
    setBatchResults(initialResults);

    const responses = new Map<string, UnknownRecord>();
    const patchResult = (index: number, patch: Partial<BatchResultItem>) => {
      setBatchResults((current) =>
        current.map((item) => (item.index === index ? { ...item, ...patch } : item)),
      );
    };

    const runRequest = async (request: ParsedNativeRequest, index: number) => {
      const requestId = `req_${index + 1}`;
      const controller = new AbortController();
      batchAbortRef.current.set(requestId, controller);
      let accText = "";
      let accThinking = "";
      let rawEventCount = 0;
      let gotError = false;
      const toolMap = new Map<number, StreamingToolCall>();

      const recordEvent = (event: StreamEvent) => {
        rawEventCount += 1;
        setRawEvents((current) => [
          ...current,
          { requestId, requestIndex: index + 1, event },
        ]);
        patchResult(index, {
          rawEventCount,
          elapsedMs: Math.round(performance.now() - startedAtRef.current),
        });
      };

      try {
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ payload: request.payload, protocol: protocolMode }),
          signal: controller.signal,
        });

        if (!res.ok) {
          const details = await readHttpError(res);
          responses.set(requestId, details.payload);
          recordEvent({
            t: "error",
            message: details.message,
            status: details.status,
            ...(details.retryAfterMs !== undefined ? { retryAfterMs: details.retryAfterMs } : {}),
            error: details.payload,
          });
          patchResult(index, {
            status: "error",
            errorDetails: details,
            finalResponse: details.payload,
          });
          return;
        }
        if (!res.body) throw new Error("服务端未返回响应流。");

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        const processLine = (line: string) => {
          if (!line.trim()) return;
          const event = JSON.parse(line) as StreamEvent;
          recordEvent(event);
          setStatus("streaming");

          if (event.t === "meta") {
            patchResult(index, { surface: event.surface, bridged: event.bridged });
          } else if (event.t === "text") {
            accText += event.d;
            patchResult(index, { status: "streaming", textOutput: accText });
          } else if (event.t === "thinking") {
            accThinking += event.d;
            patchResult(index, { status: "streaming", thinkingOutput: accThinking });
          } else if (event.t === "tool_call_delta") {
            const existing = toolMap.get(event.index) ?? {
              index: event.index,
              id: event.id ?? "",
              name: event.name ?? "",
              arguments: "",
              done: false,
            };
            if (event.id) existing.id = event.id;
            if (event.name) existing.name = event.name;
            if (event.argumentsDelta) existing.arguments += event.argumentsDelta;
            toolMap.set(event.index, existing);
            patchResult(index, {
              status: "streaming",
              toolCalls: [...toolMap.values()].sort((a, b) => a.index - b.index),
            });
          } else if (event.t === "tool_call") {
            let targetIdx = [...toolMap.values()].find((tool) => tool.id === event.call.id)?.index;
            if (targetIdx === undefined) targetIdx = toolMap.size;
            toolMap.set(targetIdx, {
              index: targetIdx,
              id: event.call.id,
              name: event.call.name,
              arguments: event.call.arguments,
              ...(event.call.thoughtSignature
                ? { thoughtSignature: event.call.thoughtSignature }
                : {}),
              done: true,
            });
            patchResult(index, {
              status: "streaming",
              toolCalls: [...toolMap.values()].sort((a, b) => a.index - b.index),
            });
          } else if (event.t === "response") {
            responses.set(requestId, event.response);
            patchResult(index, { finalResponse: event.response });
          } else if (event.t === "error") {
            gotError = true;
            const payload = event.error ?? {
              error: { message: event.message, status: event.status ?? 500 },
            };
            responses.set(requestId, payload);
            patchResult(index, {
              status: "error",
              finalResponse: payload,
              errorDetails: {
                status: event.status ?? 500,
                message: event.message,
                payload,
              },
            });
          }
        };

        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) processLine(line);
          setElapsedMs(Math.round(performance.now() - startedAtRef.current));
        }
        if (buffer.trim()) processLine(buffer);
        patchResult(index, {
          status: gotError ? "error" : "done",
          elapsedMs: Math.round(performance.now() - startedAtRef.current),
        });
      } catch (err) {
        const aborted = controller.signal.aborted;
        const message = aborted
          ? "请求已停止。"
          : err instanceof Error && err.message
            ? err.message
            : "网络连接失败。";
        const payload: UnknownRecord = {
          error: {
            message,
            type: aborted ? "cancelled" : "network_error",
            http_status: aborted ? 499 : 0,
          },
        };
        responses.set(requestId, payload);
        patchResult(index, {
          status: aborted ? "aborted" : "error",
          finalResponse: payload,
          errorDetails: { status: aborted ? 499 : 0, message, payload },
          elapsedMs: Math.round(performance.now() - startedAtRef.current),
        });
      } finally {
        batchAbortRef.current.delete(requestId);
      }
    };

    await Promise.all(requests.map((request, index) => runRequest(request, index)));
    setFinalResponse({
      responses: requests.map((_, index) => responses.get(`req_${index + 1}`) ?? null),
    });
    setElapsedMs(Math.round(performance.now() - startedAtRef.current));
    setStatus(batchStoppedRef.current ? "aborted" : "done");
  }

  async function sendJsonRequest() {
    if (busy || !parsed.ok) return;
    if ("requests" in parsed) {
      await sendBatchJsonRequest(parsed.requests);
      return;
    }

    setBatchResults([]);
    setStatus("connecting");
    setMeta(null);
    setTextOutput("");
    setThinkingOutput("");
    setToolCalls([]);
    setRawEvents([]);
    setFinalResponse(null);
    setUsage(null);
    setFinishReason(null);
    setErrorDetails(null);
    setImportNotice(null);
    startedAtRef.current = performance.now();
    setElapsedMs(0);

    const controller = new AbortController();
    abortRef.current = controller;

    let accText = "";
    let accThinking = "";
    const toolMap = new Map<number, StreamingToolCall>();
    const rawList: UnknownRecord[] = [];
    let gotError = false;

    const syncTools = () => {
      setToolCalls([...toolMap.values()].sort((a, b) => a.index - b.index));
    };

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          payload: parsed.payload,
          protocol: protocolMode,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const rawText = await res.text();
        let errJson: UnknownRecord = {
          error: { message: rawText || `HTTP ${res.status}`, status: res.status },
        };
        let message = rawText || `请求失败（HTTP ${res.status}）`;
        let retryAfterMs: number | undefined;
        try {
          const parsedErr: unknown = JSON.parse(rawText);
          if (parsedErr && typeof parsedErr === "object" && !Array.isArray(parsedErr)) {
            const rec = parsedErr as UnknownRecord;
            if (typeof rec["message"] === "string") message = rec["message"];
            if (typeof rec["retryAfterMs"] === "number") retryAfterMs = rec["retryAfterMs"];
            if (rec["error"] && typeof rec["error"] === "object" && !Array.isArray(rec["error"])) {
              errJson = rec["error"] as UnknownRecord;
            } else {
              errJson = rec;
            }
          }
        } catch {
          // Keep plain text fallback
        }
        setErrorDetails({
          status: res.status,
          message,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          payload: errJson,
        });
        setFinalResponse(errJson);
        setElapsedMs(Math.round(performance.now() - startedAtRef.current));
        setStatus("error");
        return;
      }

      if (!res.body) {
        throw new Error("服务端未返回响应流。");
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      const processLine = (line: string) => {
        if (!line.trim()) return;
        const event = JSON.parse(line) as StreamEvent;
        if (event.t === "meta") {
          setMeta({
            model: event.model,
            protocol: event.protocol,
            surface: event.surface,
            bridged: event.bridged,
            stream: event.stream,
          });
        } else if (event.t === "raw") {
          rawList.push(event.event);
          setRawEvents([...rawList]);
        } else if (event.t === "text") {
          accText += event.d;
          setTextOutput(accText);
          setStatus("streaming");
        } else if (event.t === "thinking") {
          accThinking += event.d;
          setThinkingOutput(accThinking);
          setStatus("streaming");
        } else if (event.t === "tool_call_delta") {
          const existing = toolMap.get(event.index) ?? {
            index: event.index,
            id: event.id ?? "",
            name: event.name ?? "",
            arguments: "",
            done: false,
          };
          if (event.id) existing.id = event.id;
          if (event.name) existing.name = event.name;
          if (event.argumentsDelta) existing.arguments += event.argumentsDelta;
          toolMap.set(event.index, existing);
          syncTools();
          setStatus("streaming");
        } else if (event.t === "tool_call") {
          let targetIdx = [...toolMap.values()].find((t) => t.id === event.call.id)?.index;
          if (targetIdx === undefined) targetIdx = toolMap.size;
          toolMap.set(targetIdx, {
            index: targetIdx,
            id: event.call.id,
            name: event.call.name,
            arguments: event.call.arguments,
            ...(event.call.thoughtSignature
              ? { thoughtSignature: event.call.thoughtSignature }
              : {}),
            done: true,
          });
          syncTools();
          setStatus("streaming");
        } else if (event.t === "usage") {
          setUsage(event.usage);
        } else if (event.t === "response") {
          setFinalResponse(event.response);
        } else if (event.t === "done") {
          if (event.finishReason) setFinishReason(event.finishReason);
        } else if (event.t === "error") {
          gotError = true;
          const errPayload = event.error ?? {
            error: { message: event.message, status: event.status ?? 500 },
          };
          setErrorDetails({
            status: event.status ?? 500,
            message: event.message,
            ...(event.retryAfterMs !== undefined ? { retryAfterMs: event.retryAfterMs } : {}),
            payload: errPayload,
          });
          setFinalResponse(errPayload);
          setStatus("error");
        }
      };

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) processLine(line);
        setElapsedMs(Math.round(performance.now() - startedAtRef.current));
      }
      if (buffer.trim()) processLine(buffer);

      setElapsedMs(Math.round(performance.now() - startedAtRef.current));
      if (!gotError) setStatus("done");
    } catch (err) {
      setElapsedMs(Math.round(performance.now() - startedAtRef.current));
      if (controller.signal.aborted) {
        setStatus("aborted");
      } else {
        const message = err instanceof Error && err.message ? err.message : "网络连接失败。";
        const errPayload: UnknownRecord = {
          error: { message, type: "network_error", http_status: 0 },
        };
        setErrorDetails({ status: 0, message, payload: errPayload });
        setFinalResponse(errPayload);
        setStatus("error");
      }
    } finally {
      abortRef.current = null;
    }
  }

  function handleEditorKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void sendJsonRequest();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      const target = e.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const updated = `${jsonText.slice(0, start)}  ${jsonText.slice(end)}`;
      setJsonText(updated);
      requestAnimationFrame(() => {
        target.selectionStart = start + 2;
        target.selectionEnd = start + 2;
      });
    }
  }

  function handleAppendReplyToJson() {
    if (!parsed.ok || "requests" in parsed) return;
    const protocol = meta?.protocol ?? detected?.protocol ?? "chat-completions";
    const calls: ToolCall[] = toolCalls.map((c) => ({
      id: c.id || `call_${c.index}`,
      name: c.name,
      arguments: c.arguments || "{}",
      ...(c.thoughtSignature ? { thoughtSignature: c.thoughtSignature } : {}),
    }));
    const nextObj = appendReplyToRequestObject(
      parsed.payload,
      { text: textOutput, toolCalls: calls },
      protocol,
    );
    setJsonText(JSON.stringify(nextObj, null, 2));
  }

  function saveTemplate(name: string) {
    setTemplates((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        name,
        ...(detected?.protocol ? { protocol: detected.protocol } : {}),
        json: parsed.ok ? JSON.stringify(parsed.payload, null, 2) : jsonText,
      },
    ]);
  }

  function exportTemplates() {
    const blob = new Blob([templatesToJson(templates)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "xiaoguai-json-templates.json";
    a.click();
    URL.revokeObjectURL(url);
  }

  async function importTemplates(file: File) {
    const res = templatesFromJson(await file.text(), () => crypto.randomUUID());
    if ("error" in res) {
      setImportNotice(res.error);
      return;
    }
    setImportNotice(null);
    setTemplates((prev) => [...prev, ...res.templates]);
  }

  const canAppendReply =
    !busy &&
    parsed.ok &&
    !("requests" in parsed) &&
    batchResults.length === 0 &&
    (textOutput.length > 0 || toolCalls.length > 0) &&
    status !== "error";

  const statusBadgeText: Record<RunStatus, string> = {
    idle: "就绪",
    connecting: "连接中…",
    streaming: "流式传输中…",
    done: "已完成",
    aborted: "已停止",
    error: errorDetails?.status ? `HTTP ${errorDetails.status}` : "请求错误",
  };

  return (
    <div className="flex h-dvh flex-col bg-background">
      {/* Top Toolbar */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5 sm:px-5">
        <div className="flex min-w-0 items-center gap-2.5">
          <Mascot className="size-7 shrink-0" />
          <div className="flex items-center gap-2">
            <h1 className="truncate font-display text-base font-bold tracking-tight text-foreground">
              小怪
            </h1>
            <Badge variant="secondary" className="font-mono text-[11px]">
              JSON 原生协议
            </Badge>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Model quick selector (syncs "model" in JSON) */}
          <Select
            value={matchedModel?.id ?? ""}
            onValueChange={handleModelPick}
            disabled={busy || models.length === 0}
          >
            <SelectTrigger
              aria-label="快捷填入模型"
              className="h-8 w-48 max-w-[45vw] font-mono text-xs"
            >
              <SelectValue placeholder={modelData.error ?? "选择模型写入 JSON"} />
            </SelectTrigger>
            <SelectContent>
              {vendors.map((v) => (
                <SelectGroup key={v}>
                  <SelectLabel className="capitalize">{v}</SelectLabel>
                  {models
                    .filter((m) => m.ownedBy === v)
                    .map((m) => (
                      <SelectItem key={m.id} value={m.id} className="font-mono text-xs">
                        {m.id}
                      </SelectItem>
                    ))}
                </SelectGroup>
              ))}
            </SelectContent>
          </Select>
          <button
            type="button"
            onClick={refreshModels}
            disabled={busy || refreshingModels}
            aria-label="刷新模型列表"
            title="重新获取模型列表"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-input bg-background text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
          >
            <RefreshCw className={refreshingModels ? "size-3.5 animate-spin" : "size-3.5"} />
          </button>

          {/* Protocol auto / manual selector */}
          <Select
            value={protocolMode}
            onValueChange={(v) => setProtocolMode(v as ProtocolMode)}
            disabled={busy}
          >
            <SelectTrigger aria-label="协议模式" className="h-8 w-44 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">自动识别协议</SelectItem>
              {PROTOCOLS.map((p) => (
                <SelectItem key={p} value={p} className="text-xs">
                  {PROTOCOL_LABELS[p]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {/* Stream toggle */}
          <div className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1">
            <Switch
              id="stream-toggle"
              checked={currentStreamFlag}
              onCheckedChange={handleStreamToggle}
              disabled={busy || !parsed.ok}
            />
            <Label htmlFor="stream-toggle" className="cursor-pointer text-xs">
              流式
            </Label>
          </div>

          <TemplateMenu
            templates={templates}
            disabled={busy}
            onLoad={(t) => {
              setJsonText(t.json);
              setProtocolMode("auto");
              setImportNotice(null);
            }}
            onSave={saveTemplate}
            onDelete={(id) => setTemplates((prev) => prev.filter((t) => t.id !== id))}
            onExport={exportTemplates}
            onImport={(file) => void importTemplates(file)}
          />

          <Button
            variant="ghost"
            size="sm"
            onClick={clearResponse}
            disabled={
              status === "idle" &&
              !textOutput &&
              !errorDetails &&
              rawEvents.length === 0 &&
              batchResults.length === 0
            }
            aria-label="清空输出"
          >
            <RotateCcw className="size-4" />
            <span className="hidden sm:inline">清空输出</span>
          </Button>
        </div>
      </header>

      {importNotice && (
        <div
          role="alert"
          className="border-b border-destructive/30 bg-destructive/10 px-4 py-1.5 text-xs text-destructive"
        >
          ⚠️ {importNotice}
        </div>
      )}

      {/* Main Split Workbench */}
      <main className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border lg:grid-cols-2 lg:divide-x lg:divide-y-0">
        {/* Left Pane: Strict JSON Input Editor */}
        <section className="flex min-h-0 flex-col">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <Braces className="size-4 shrink-0 text-primary" />
              <span className="text-xs font-semibold text-foreground">请求 JSON</span>
              {parsed.ok && "requests" in parsed ? (
                <Badge variant="outline" className="font-mono text-[11px]">
                  并发 {parsed.requests.length} 个请求
                </Badge>
              ) : detected ? (
                <Badge variant="outline" className="font-mono text-[11px]" title={detected.reason}>
                  {protocolMode === "auto" ? "自动 → " : ""}
                  {PROTOCOL_LABELS[detected.protocol]}
                </Badge>
              ) : (
                <Badge variant="destructive" className="text-[11px]">
                  JSON 无效
                </Badge>
              )}
              {parsed.ok && matchedModel && (
                <span className="hidden font-mono text-[11px] text-muted-foreground xl:inline">
                  [{matchedModel.surfaces.join(" / ")}]
                </span>
              )}
            </div>

            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={formatEditorJson}
                disabled={!parsed.ok || busy}
              >
                <Wand2 className="size-3.5" />
                格式化
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => void copyText("req", jsonText)}
              >
                {copiedKey === "req" ? (
                  <>
                    <Check className="size-3.5" />
                    已复制
                  </>
                ) : (
                  <>
                    <Copy className="size-3.5" />
                    复制
                  </>
                )}
              </Button>
            </div>
          </div>

          {/* Quick native protocol preset pills */}
          <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-3 py-1.5">
            <span className="text-[11px] text-muted-foreground">示例模板：</span>
            {BUILTIN_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                disabled={busy}
                onClick={() => {
                  setJsonText(preset.json);
                  setProtocolMode("auto");
                }}
                className="rounded border border-border bg-background px-2 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
              >
                {preset.protocol}
              </button>
            ))}
          </div>

          {/* JSON-only Editor */}
          <div className="relative flex min-h-0 flex-1 flex-col p-3">
            <Textarea
              aria-label="请求 JSON 输入"
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
              onKeyDown={handleEditorKeyDown}
              disabled={busy}
              spellCheck={false}
              placeholder='仅支持标准 JSON 输入，例如 {"model":"openai/gpt-6.1-sol","stream":true,"messages":[{"role":"user","content":"你好"}]}'
              className="min-h-[220px] flex-1 resize-none font-mono text-xs leading-relaxed"
            />
          </div>

          {/* Validation + Send Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-3 py-2">
            <div className="min-w-0 flex-1">
              {!parsed.ok ? (
                <p role="alert" className="truncate text-xs text-destructive">
                  ⚠️ {parsed.error}
                </p>
              ) : (
                <p className="truncate text-xs text-muted-foreground">
                  {parsed.ok && "requests" in parsed
                    ? `${parsed.requests.length} 个请求将同时发送，各自独立识别协议并流式返回`
                    : detected?.reason}{" "}
                  · 按{" "}
                  <kbd className="rounded border px-1 font-mono text-[10px]">Ctrl/⌘ + Enter</kbd>{" "}
                  发送
                </p>
              )}
            </div>

            {busy ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={stopAllRequests}
              >
                <Square className="size-3.5" />
                停止流式
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                onClick={() => void sendJsonRequest()}
                disabled={!parsed.ok}
              >
                <ArrowUp className="size-4" />
                发送 JSON
              </Button>
            )}
          </div>
        </section>

        {/* Right Pane: Real-time Streaming Output + Error Passback */}
        <section className="flex min-h-0 flex-col">
          <Tabs
            value={outputTab}
            onValueChange={(v) => setOutputTab(v as "preview" | "stream" | "json")}
            className="flex min-h-0 flex-1 flex-col"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-1.5">
              <TabsList className="h-8">
                <TabsTrigger value="preview" className="text-xs">
                  实时预览
                </TabsTrigger>
                <TabsTrigger value="stream" className="text-xs">
                  流式事件 ({rawEvents.length})
                </TabsTrigger>
                <TabsTrigger value="json" className="text-xs">
                  完整 JSON
                </TabsTrigger>
              </TabsList>

              <div className="flex items-center gap-1.5">
                <Badge
                  variant={
                    status === "error"
                      ? "destructive"
                      : status === "streaming" || status === "connecting"
                        ? "default"
                        : "secondary"
                  }
                  className="font-mono text-[11px]"
                >
                  {statusBadgeText[status]}
                </Badge>
                {elapsedMs !== null && (
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {elapsedMs >= 1000 ? `${(elapsedMs / 1000).toFixed(2)}s` : `${elapsedMs}ms`}
                  </span>
                )}
              </div>
            </div>

            {/* Meta bar */}
            {meta && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-muted/15 px-3 py-1.5 font-mono text-[11px] text-muted-foreground">
                <span>model: {meta.model}</span>
                <span>protocol: {meta.protocol}</span>
                <span>
                  surface: {meta.surface}
                  {meta.bridged ? " (bridged)" : " (native)"}
                </span>
                {finishReason && <span>finish: {finishReason}</span>}
              </div>
            )}

            {/* Tab 1: Live Preview */}
            <TabsContent
              value="preview"
              className="mt-0 flex min-h-0 flex-1 flex-col overflow-y-auto p-4"
            >
              {batchResults.length > 0 && <BatchResults items={batchResults} />}

              {status === "idle" &&
                batchResults.length === 0 &&
                !errorDetails &&
                !textOutput &&
                toolCalls.length === 0 && (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center text-muted-foreground">
                  <Sparkles className="size-8 opacity-40" />
                  <p className="text-sm font-medium text-foreground">等待发送原生 JSON 请求</p>
                  <p className="max-w-sm text-xs">
                    直接粘贴 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 或 Google
                    Gemini 原生 JSON，系统自动匹配协议并实时流式回传结果与结构化错误。
                  </p>
                </div>
              )}

              {status === "connecting" && (
                <div className="py-2 text-sm">
                  <Shimmer>正在连接模型并等待首个流式分片…</Shimmer>
                </div>
              )}

              {/* Structured Error Passback */}
              {errorDetails && (
                <div
                  role="alert"
                  className="mb-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2 text-sm font-medium text-destructive">
                      <AlertCircle className="size-4 shrink-0" />
                      <span>
                        {errorDetails.status > 0 ? `[HTTP ${errorDetails.status}] ` : ""}
                        {errorDetails.message}
                      </span>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs"
                      onClick={() =>
                        void copyText("err", JSON.stringify(errorDetails.payload, null, 2))
                      }
                    >
                      {copiedKey === "err" ? "已复制" : "复制错误 JSON"}
                    </Button>
                  </div>
                  {errorDetails.retryAfterMs !== undefined && (
                    <p className="mt-1 font-mono text-xs text-muted-foreground">
                      Retry-After: {Math.ceil(errorDetails.retryAfterMs / 1000)}s
                    </p>
                  )}
                  <pre className="mt-2 max-h-64 overflow-auto rounded bg-background/80 p-2.5 font-mono text-xs text-destructive">
                    {JSON.stringify(errorDetails.payload, null, 2)}
                  </pre>
                </div>
              )}

              {/* Thinking / Reasoning live block */}
              {thinkingOutput && (
                <details open className="mb-3 rounded-lg border border-border bg-muted/30 p-3">
                  <summary className="cursor-pointer select-none text-xs font-medium text-muted-foreground">
                    思考过程（Reasoning / Thinking）
                  </summary>
                  <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">
                    {thinkingOutput}
                  </pre>
                </details>
              )}

              {/* Live Streaming Text */}
              {textOutput && (
                <div className="mb-3 text-sm">
                  <MessageResponse>{textOutput}</MessageResponse>
                </div>
              )}

              {/* Live Streaming Tool Calls */}
              {toolCalls.length > 0 && (
                <div className="space-y-2.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <Wrench className="size-3.5 text-primary" />
                    <span>工具调用（{toolCalls.length}）</span>
                  </div>
                  {toolCalls.map((tc) => (
                    <div
                      key={`${tc.index}-${tc.id}`}
                      className="rounded-lg border border-border bg-card p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 font-mono text-xs">
                          <Badge variant="outline">{tc.name || "…"}</Badge>
                          {tc.id && <span className="text-muted-foreground">id: {tc.id}</span>}
                        </div>
                        <Badge variant={tc.done ? "secondary" : "default"} className="text-[10px]">
                          {tc.done ? "完成" : "流式参数…"}
                        </Badge>
                      </div>
                      <pre className="mt-2 overflow-x-auto rounded bg-muted p-2 font-mono text-xs">
                        {prettyMaybeJson(tc.arguments || "{}")}
                      </pre>
                    </div>
                  ))}
                </div>
              )}
            </TabsContent>

            {/* Tab 2: Raw Streaming Events */}
            <TabsContent
              value="stream"
              className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden"
            >
              <div className="flex items-center justify-between border-b border-border px-3 py-1.5">
                <span className="text-xs text-muted-foreground">
                  实时原生流式分片（共 {rawEvents.length} 条）
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs"
                  disabled={rawEvents.length === 0}
                  onClick={() =>
                    void copyText(
                      "raw",
                      rawEvents.map((e) => `data: ${JSON.stringify(e)}`).join("\n\n"),
                    )
                  }
                >
                  {copiedKey === "raw" ? "已复制" : "复制全部 SSE"}
                </Button>
              </div>
              <div className="flex-1 space-y-2 overflow-y-auto p-3 font-mono text-xs">
                {rawEvents.length === 0 ? (
                  <p className="text-muted-foreground">暂无流式事件。</p>
                ) : (
                  rawEvents.map((ev, i) => (
                    <pre
                      key={i}
                      className="overflow-x-auto rounded border border-border bg-muted/40 p-2 text-[11px]"
                    >
                      <span className="mr-2 select-none text-muted-foreground">#{i + 1}</span>
                      {JSON.stringify(ev)}
                    </pre>
                  ))
                )}
              </div>
            </TabsContent>

            {/* Tab 3: Complete Native JSON Response / Error */}
            <TabsContent value="json" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex items-center justify-between border-b border-border px-3 py-1.5">
                <span className="text-xs text-muted-foreground">
                  {status === "error" ? "原生错误响应 JSON" : "完整原生响应 JSON"}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs"
                  disabled={!finalResponse}
                  onClick={() => void copyText("final", JSON.stringify(finalResponse, null, 2))}
                >
                  {copiedKey === "final" ? "已复制" : "复制 JSON"}
                </Button>
              </div>
              <pre className="flex-1 overflow-auto p-3 font-mono text-xs">
                {finalResponse
                  ? JSON.stringify(finalResponse, null, 2)
                  : "发送请求后将在此显示完整响应 JSON。"}
              </pre>
            </TabsContent>
          </Tabs>

          {/* Bottom Output Action Bar: Usage + Append to Next Turn JSON */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-3 py-2">
            <div className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
              {batchResults.length > 0
                ? `并发请求: ${batchResults.filter((item) => item.status === "done").length}/${batchResults.length} 成功`
                : usage
                  ? `usage: ${JSON.stringify(usage)}`
                  : "使用平台内置模型，按账号积分计费"}
            </div>
            {canAppendReply && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                onClick={handleAppendReplyToJson}
              >
                <CornerDownLeft className="size-3.5" />
                追加回复到请求 JSON（续写下一轮）
              </Button>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
