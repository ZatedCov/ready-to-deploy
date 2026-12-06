import { useEffect, useState } from "react";
import { Check, Copy, Link2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export function ApiEndpointDialog({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [origin, setOrigin] = useState("");
  const [copied, setCopied] = useState<"url" | "curl" | null>(null);

  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);

  const endpoint = `${origin}/api/public/chat`;
  const curl = `curl -N '${endpoint}' \\
  -H 'Authorization: Bearer YOUR_CHAT_API_KEY' \\
  -H 'Content-Type: application/json' \\
  -d '{
    "model": "openai/gpt-6.1-sol",
    "stream": true,
    "reasoning_effort": "high",
    "messages": [{"role":"user","content":"你好"}]
  }'`;

  async function copy(kind: "url" | "curl", value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(kind);
      window.setTimeout(() => setCopied(null), 1500);
    } catch {
      // Clipboard can be unavailable in restricted browser contexts.
    }
  }

  return (
    <>
      <Button variant="ghost" size="sm" disabled={disabled} onClick={() => setOpen(true)}>
        <Link2 className="size-4" />
        接口
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>下游流式接口</DialogTitle>
            <DialogDescription>
              每个 HTTP 请求独立执行、立即返回自己的 NDJSON 流；前一个请求仍在响应时，可以直接发送下一个。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 text-sm">
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">POST 接口地址</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => void copy("url", endpoint)}
                >
                  {copied === "url" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  {copied === "url" ? "已复制" : "复制链接"}
                </Button>
              </div>
              <code className="block break-all rounded-md border border-border bg-muted/40 p-3 font-mono text-xs text-foreground">
                {endpoint}
              </code>
            </div>

            <div className="rounded-md border border-border bg-muted/20 p-3 text-xs leading-relaxed text-muted-foreground">
              <p>认证：Authorization: Bearer YOUR_CHAT_API_KEY（也支持 X-API-Key）</p>
              <p>输入：单个原生 JSON；也支持 JSON 数组批量并发。</p>
              <p>输出：逐行 NDJSON。批量模式每行含 requestId、requestIndex 和 event，错误也在对应行返回。</p>
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">调用示例</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => void copy("curl", curl)}
                >
                  {copied === "curl" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  {copied === "curl" ? "已复制" : "复制示例"}
                </Button>
              </div>
              <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-[11px] text-foreground">
                {curl}
              </pre>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
