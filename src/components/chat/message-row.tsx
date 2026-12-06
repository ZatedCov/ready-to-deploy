import { useState } from "react";
import { Check, Pencil, Trash2, X } from "lucide-react";
import { MessageResponse } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import {
  ROLES,
  formatToolCalls,
  parseToolCallsJson,
  type Role,
  type ToolCall,
} from "@/lib/chat-types";
import { cn } from "@/lib/utils";

export type ChatMessage = {
  id: string;
  role: Role;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
};

const ROLE_STYLES: Record<Role, string> = {
  system: "border-l-muted-foreground/50",
  user: "border-l-primary",
  assistant: "border-l-chart-2",
  tool: "border-l-chart-4",
};

export function RoleSelect({
  value,
  onChange,
  disabled,
  label,
}: {
  value: Role;
  onChange: (role: Role) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <Select
      value={value}
      onValueChange={(v) => {
        const role = ROLES.find((r) => r === v);
        if (role) onChange(role);
      }}
      disabled={disabled ?? false}
    >
      <SelectTrigger
        aria-label={label}
        className="h-7 w-auto gap-1 border-none bg-muted px-2 font-mono text-xs shadow-none"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {ROLES.map((r) => (
          <SelectItem key={r} value={r} className="font-mono text-xs">
            {r}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function MessageRow({
  message,
  index,
  disabled,
  onChange,
  onDelete,
}: {
  message: ChatMessage;
  index: number;
  disabled: boolean;
  onChange: (next: ChatMessage) => void;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [callsDraft, setCallsDraft] = useState("");
  const [idDraft, setIdDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  function startEdit() {
    setDraft(message.content);
    setCallsDraft(message.toolCalls?.length ? formatToolCalls(message.toolCalls) : "");
    setIdDraft(message.toolCallId ?? "");
    setError(null);
    setEditing(true);
  }

  function save() {
    const next: ChatMessage = { id: message.id, role: message.role, content: draft };
    if (message.role === "assistant") {
      const parsed = parseToolCallsJson(callsDraft);
      if ("error" in parsed) {
        setError(parsed.error);
        return;
      }
      if (parsed.calls.length) next.toolCalls = parsed.calls;
    }
    if (message.role === "tool" && idDraft.trim()) next.toolCallId = idDraft.trim();
    onChange(next);
    setEditing(false);
  }

  function changeRole(role: Role) {
    // Keep only the fields the new role can carry.
    const next: ChatMessage = { id: message.id, role, content: message.content };
    if (role === "assistant" && message.toolCalls) next.toolCalls = message.toolCalls;
    if (role === "tool" && message.toolCallId) next.toolCallId = message.toolCallId;
    onChange(next);
  }

  return (
    <article
      aria-label={`第 ${index + 1} 条消息`}
      className={cn("group rounded-md border-l-4 bg-card px-3 py-2", ROLE_STYLES[message.role])}
    >
      <div className="flex items-center gap-2">
        <RoleSelect
          value={message.role}
          onChange={changeRole}
          disabled={disabled}
          label={`第 ${index + 1} 条消息的角色`}
        />
        {message.role === "tool" && !editing && (
          <code className="min-w-0 truncate font-mono text-xs text-muted-foreground">
            tool_call_id: {message.toolCallId ?? "（未填写）"}
          </code>
        )}
        <div className="flex-1" />
        {editing ? (
          <>
            <Button size="sm" variant="ghost" className="h-7 px-2" onClick={save}>
              <Check className="size-3.5" />
              保存
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2"
              onClick={() => setEditing(false)}
            >
              <X className="size-3.5" />
              取消
            </Button>
          </>
        ) : (
          <>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-muted-foreground"
              onClick={startEdit}
              disabled={disabled}
              aria-label={`编辑第 ${index + 1} 条消息`}
            >
              <Pencil className="size-3.5" />
              编辑
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-muted-foreground"
              onClick={onDelete}
              disabled={disabled}
              aria-label={`删除第 ${index + 1} 条消息`}
            >
              <Trash2 className="size-3.5" />
            </Button>
          </>
        )}
      </div>

      {editing ? (
        <div className="mt-2 space-y-2">
          {message.role === "tool" && (
            <Input
              aria-label="tool_call_id"
              placeholder="tool_call_id"
              value={idDraft}
              onChange={(e) => setIdDraft(e.target.value)}
              className="h-8 font-mono text-xs"
            />
          )}
          <Textarea
            aria-label="消息内容"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={Math.min(14, Math.max(3, draft.split("\n").length + 1))}
            className="text-sm"
            autoFocus
          />
          {message.role === "assistant" && (
            <Textarea
              aria-label="tool_calls（JSON）"
              placeholder='tool_calls（可留空），例如 [{"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{}"}}]'
              value={callsDraft}
              onChange={(e) => setCallsDraft(e.target.value)}
              rows={callsDraft ? Math.min(12, callsDraft.split("\n").length + 1) : 2}
              className="font-mono text-xs"
            />
          )}
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
      ) : (
        <div className="mt-1.5 min-w-0 text-sm">
          {message.content ? (
            message.role === "assistant" ? (
              <MessageResponse>{message.content}</MessageResponse>
            ) : (
              <p className="whitespace-pre-wrap break-words">{message.content}</p>
            )
          ) : (
            !message.toolCalls?.length && <p className="text-muted-foreground">（空）</p>
          )}
          {message.toolCalls?.length ? (
            <pre
              aria-label="tool_calls"
              className="mt-1.5 overflow-x-auto rounded-md bg-muted p-2.5 font-mono text-xs"
            >
              {`"tool_calls": ${formatToolCalls(message.toolCalls)}`}
            </pre>
          ) : null}
        </div>
      )}
    </article>
  );
}
