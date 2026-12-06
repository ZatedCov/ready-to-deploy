import { listModels } from "@lovable.dev/ai-gateway";

export const CHAT_SURFACES = ["chat-completions", "responses", "messages"] as const;
export type ChatSurface = (typeof CHAT_SURFACES)[number];
export type ChatModelOption = { id: string; name: string; ownedBy: string; surfaces: ChatSurface[] };

const isChatSurface = (s: string): s is ChatSurface => (CHAT_SURFACES as readonly string[]).includes(s);

/** Live list of non-deprecated text chat models on the chat-completions, responses or messages surface. */
export async function fetchChatModels(): Promise<ChatModelOption[]> {
  const list = await listModels();
  return list.data
    .filter((m) => {
      const output = (m["modalities"] as { output?: unknown } | undefined)?.output;
      return (
        m.supported_surfaces.some(isChatSurface) &&
        !m.deprecated &&
        Array.isArray(output) &&
        output.includes("text") &&
        output.every((o) => o === "text" || o === "search")
      );
    })
    .map((m) => ({
      id: m.id,
      name: typeof m["name"] === "string" ? m["name"] : m.id,
      ownedBy: typeof m["owned_by"] === "string" ? m["owned_by"] : "other",
      surfaces: m.supported_surfaces.filter(isChatSurface),
    }));
}

/** Matches a typed model ID: the exact catalog ID, or a bare name that only one vendor offers. */
export function findChatModel(
  models: ChatModelOption[],
  requested: string,
): ChatModelOption | undefined {
  const id = requested.trim();
  const exact = models.find((m) => m.id === id);
  if (exact || id.includes("/")) return exact;
  const bare = models.filter((m) => m.id.slice(m.id.indexOf("/") + 1) === id);
  return bare.length === 1 ? bare[0] : undefined;
}
