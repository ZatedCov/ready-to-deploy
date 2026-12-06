import { useRef, useState } from "react";
import { BookMarked, Download, Save, Trash2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import type { Template } from "@/lib/chat-template";

export function TemplateMenu({
  templates,
  disabled,
  onLoad,
  onSave,
  onDelete,
  onExport,
  onImport,
}: {
  templates: Template[];
  disabled: boolean;
  onLoad: (t: Template) => void;
  onSave: (name: string) => void;
  onDelete: (id: string) => void;
  onExport: () => void;
  onImport: (file: File) => void;
}) {
  const [saveOpen, setSaveOpen] = useState(false);
  const [name, setName] = useState("");
  const fileRef = useRef<HTMLInputElement | null>(null);

  function confirmSave() {
    if (!name.trim()) return;
    onSave(name.trim());
    setName("");
    setSaveOpen(false);
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm" disabled={disabled}>
            <BookMarked className="size-4" />
            模板
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuLabel>对话模板</DropdownMenuLabel>
          {templates.length === 0 && (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">还没有模板</p>
          )}
          {templates.map((t) => (
            <DropdownMenuItem key={t.id} onSelect={() => onLoad(t)} className="gap-2">
              <span className="min-w-0 flex-1 truncate">{t.name}</span>
              <button
                type="button"
                aria-label={`删除模板 ${t.name}`}
                className="shrink-0 rounded p-1 text-muted-foreground hover:text-destructive"
                onClick={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  onDelete(t.id);
                }}
              >
                <Trash2 className="size-3.5" />
              </button>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setSaveOpen(true)}>
            <Save className="size-4" />
            把当前对话存为模板…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onExport} disabled={templates.length === 0}>
            <Download className="size-4" />
            导出全部模板
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => fileRef.current?.click()}>
            <Upload className="size-4" />
            从文件导入
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <input
        ref={fileRef}
        type="file"
        accept="application/json,.json"
        aria-label="导入模板文件"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) onImport(file);
          e.target.value = "";
        }}
      />

      <Dialog open={saveOpen} onOpenChange={setSaveOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>存为模板</DialogTitle>
            <DialogDescription>
              会保存当前的模型、接口格式、全部消息和
              tools。刷新页面后模板会清空，需要长期保留请导出。
            </DialogDescription>
          </DialogHeader>
          <Input
            aria-label="模板名称"
            placeholder="模板名称"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) confirmSave();
            }}
            autoFocus
          />
          <DialogFooter>
            <Button onClick={confirmSave} disabled={!name.trim()}>
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
