import { AlertCircle, Wrench } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { MessageResponse } from "@/components/ai-elements/message";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { PROTOCOL_LABELS, type ProtocolId, type SurfaceId, type UnknownRecord } from "@/lib/chat-types";

export type BatchToolCall = {
  index: number;
  id: string;
  name: string;
  arguments: string;
  thoughtSignature?: string;
  done: boolean;
};

export type BatchResultItem = {
  requestId: string;
  index: number;
  model: string;
  protocol: ProtocolId;
  status: "connecting" | "streaming" | "done" | "aborted" | "error";
  surface?: SurfaceId;
  bridged?: boolean;
  textOutput: string;
  thinkingOutput: string;
  toolCalls: BatchToolCall[];
  rawEventCount: number;
  finalResponse: UnknownRecord | null;
  errorDetails?: { status: number; message: string; payload: UnknownRecord };
  elapsedMs: number;
};

const STATUS_TEXT: Record<BatchResultItem["status"], string> = {
  connecting: "连接中…",
  streaming: "流式传输中…",
  done: "已完成",
  aborted: "已停止",
  error: "请求错误",
};

function prettyMaybeJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export function BatchResults({ items }: { items: BatchResultItem[] }) {
  return (
    <div className="space-y-3" aria-label="并发请求结果">
      {items.map((item) => (
        <article
          key={item.requestId}
          aria-label={`请求 ${item.index + 1}`}
          className="rounded-lg border border-border bg-card p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Badge variant="outline" className="font-mono text-[11px]">
                {item.requestId}
              </Badge>
              <span className="break-all font-mono text-xs font-semibold text-foreground">
                {item.model}
              </span>
              <Badge variant="secondary" className="text-[10px]">
                {PROTOCOL_LABELS[item.protocol]}
              </Badge>
            </div>
            <div className="flex items-center gap-2">
              <span className="font-mono text-[10px] text-muted-foreground">
                {(item.elapsedMs / 1000).toFixed(2)}s · {item.rawEventCount} events
              </span>
              <Badge
                variant={item.status === "error" ? "destructive" : item.status === "done" ? "secondary" : "default"}
                className="text-[10px]"
              >
                {STATUS_TEXT[item.status]}
              </Badge>
            </div>
          </div>

          {item.surface && (
            <div className="mt-2 font-mono text-[11px] text-muted-foreground">
              surface: {item.surface} {item.bridged ? "(bridged)" : "(native)"}
            </div>
          )}

          {(item.status === "connecting" || item.status === "streaming") &&
            !item.textOutput &&
            !item.thinkingOutput &&
            item.toolCalls.length === 0 && (
              <div className="mt-3 text-sm">
                <Shimmer>{`正在接收 #${item.index + 1} 的独立流式响应…`}</Shimmer>
              </div>
            )}

          {item.errorDetails && (
            <div role="alert" className="mt-3 rounded-md border border-destructive/40 bg-destructive/5 p-2.5">
              <div className="flex items-start gap-2 text-xs font-medium text-destructive">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                <span>
                  {item.errorDetails.status > 0 ? `[HTTP ${item.errorDetails.status}] ` : ""}
                  {item.errorDetails.message}
                </span>
              </div>
              <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-destructive">
                {JSON.stringify(item.errorDetails.payload, null, 2)}
              </pre>
            </div>
          )}

          {item.thinkingOutput && (
            <details className="mt-3 rounded-md border border-border bg-muted/30 p-2.5">
              <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
                思考过程（Reasoning / Thinking）
              </summary>
              <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">
                {item.thinkingOutput}
              </pre>
            </details>
          )}

          {item.textOutput && (
            <div className="mt-3 text-sm">
              <MessageResponse>{item.textOutput}</MessageResponse>
            </div>
          )}

          {item.toolCalls.length > 0 && (
            <div className="mt-3 space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <Wrench className="size-3.5 text-primary" />
                工具调用（{item.toolCalls.length}）
              </div>
              {item.toolCalls.map((call) => (
                <div key={`${call.index}-${call.id}`} className="rounded-md border border-border bg-background p-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 font-mono text-xs">
                      <Badge variant="outline">{call.name || "…"}</Badge>
                      {call.id && <span className="text-muted-foreground">id: {call.id}</span>}
                    </div>
                    <Badge variant={call.done ? "secondary" : "default"} className="text-[10px]">
                      {call.done ? "完成" : "流式参数…"}
                    </Badge>
                  </div>
                  <pre className="mt-2 overflow-x-auto rounded bg-muted p-2 font-mono text-xs">
                    {prettyMaybeJson(call.arguments || "{}")}
                  </pre>
                </div>
              ))}
            </div>
          )}
        </article>
      ))}
    </div>
  );
}
