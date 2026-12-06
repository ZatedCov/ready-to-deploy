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

type CopyTarget = "chat-url" | "chat-curl" | "models-url" | "models-curl";

export function ApiEndpointDialog({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [origin, setOrigin] = useState("");
  const [copied, setCopied] = useState<CopyTarget | null>(null);

  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);

  const chatEndpoint = `${origin}/api/public/chat`;
  const modelsEndpoint = `${origin}/api/public/models`;
  const chatCurl = `curl -N '${chatEndpoint}' \\
  -H 'Authorization: Bearer YOUR_CHAT_API_KEY' \\
  -H 'Content-Type: application/json' \\
  -d '{
    "model": "openai/gpt-6.1-sol",
    "stream": true,
    "reasoning_effort": "high",
    "messages": [{"role":"user","content":"你好"}]
  }'`;
  const modelsCurl = `curl '${modelsEndpoint}' \\
  -H 'Authorization: Bearer YOUR_CHAT_API_KEY'`;

  async function copy(kind: CopyTarget, value: string) {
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
            <DialogTitle>下游接口</DialogTitle>
            <DialogDescription>
              聊天请求各自独立流式返回；模型列表接口使用同一个接口密钥。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-5 text-sm">
            <section className="space-y-3" aria-labelledby="models-api-title">
              <h3 id="models-api-title" className="font-medium text-foreground">拉取模型列表</h3>
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">GET 接口地址</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => void copy("models-url", modelsEndpoint)}
                  >
                    {copied === "models-url" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    {copied === "models-url" ? "已复制" : "复制链接"}
                  </Button>
                </div>
                <code className="block break-all rounded-md border border-border bg-muted/40 p-3 font-mono text-xs text-foreground">
                  {modelsEndpoint}
                </code>
              </div>
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">返回 {"{ object: \"list\", data: [...] }"}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => void copy("models-curl", modelsCurl)}
                  >
                    {copied === "models-curl" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    {copied === "models-curl" ? "已复制" : "复制示例"}
                  </Button>
                </div>
                <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-[11px] text-foreground">
                  {modelsCurl}
                </pre>
              </div>
            </section>

            <section className="space-y-3 border-t border-border pt-4" aria-labelledby="chat-api-title">
              <h3 id="chat-api-title" className="font-medium text-foreground">发送流式聊天</h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                每个 HTTP 请求独立执行、立即返回自己的 NDJSON 流；前一个请求仍在响应时，可以直接发送下一个。
              </p>
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">POST 接口地址</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => void copy("chat-url", chatEndpoint)}
                  >
                    {copied === "chat-url" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    {copied === "chat-url" ? "已复制" : "复制链接"}
                  </Button>
                </div>
                <code className="block break-all rounded-md border border-border bg-muted/40 p-3 font-mono text-xs text-foreground">
                  {chatEndpoint}
                </code>
              </div>

              <div className="rounded-md border border-border bg-muted/20 p-3 text-xs leading-relaxed text-muted-foreground">
                <p>认证：Authorization: Bearer YOUR_CHAT_API_KEY（也支持 X-API-Key）</p>
                <p>输入：单个原生 JSON；也支持 JSON 数组批量并发。</p>
                <p>输出：逐行 NDJSON。批量模式每行含 requestId、requestIndex 和 event，错误也在对应行返回。</p>
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">调用示例</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => void copy("chat-curl", chatCurl)}
                  >
                    {copied === "chat-curl" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    {copied === "chat-curl" ? "已复制" : "复制示例"}
                  </Button>
                </div>
                <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-[11px] text-foreground">
                  {chatCurl}
                </pre>
              </div>
            </section>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
