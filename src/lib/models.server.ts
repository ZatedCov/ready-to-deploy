import { listModels } from "@lovable.dev/ai-gateway";

export const CHAT_SURFACES = ["chat-completions", "responses", "messages"] as const;
export type ChatSurface = (typeof CHAT_SURFACES)[number];
export type ChatModelOption = {
  id: string;
  name: string;
  ownedBy: string;
  surfaces: ChatSurface[];
};

const isChatSurface = (s: string): s is ChatSurface =>
  (CHAT_SURFACES as readonly string[]).includes(s);

/** Live list of non-deprecated text chat models on the chat-completions, responses or messages surface. */
export async function fetchChatModels(): Promise<ChatModelOption[]> {
  const list = await listModels();
  return list.data
    .filter((m) => {
      const output = (m["modalities"] as { output?: unknown } | undefined)?.output;
      return (
        m.supported_surfaces.some(isChatSurface) &&
        !m.deprecated &&
        (!Array.isArray(output) || output.includes("text"))
      );
    })
    .map((m) => ({
      id: m.id,
      name: typeof m["name"] === "string" ? m["name"] : m.id,
      ownedBy: typeof m["owned_by"] === "string" ? m["owned_by"] : "other",
      surfaces: m.supported_surfaces.filter(isChatSurface),
    }));
}

/** Matches a typed model ID: exact catalog ID, preferred-provider prefix, or unique bare suffix. */
export function findChatModel(
  models: ChatModelOption[],
  requested: string,
  preferredProvider?: string,
): ChatModelOption | undefined {
  const trimmed = requested.trim();
  const normalized = trimmed.startsWith("models/") ? trimmed.slice("models/".length) : trimmed;
  if (!normalized) return undefined;

  const exact = models.find((m) => m.id === normalized);
  if (exact) return exact;

  const lower = normalized.toLowerCase();
  if (preferredProvider && !normalized.includes("/")) {
    const prefixed = `${preferredProvider}/${normalized}`.toLowerCase();
    const byPref = models.find((m) => m.id.toLowerCase() === prefixed);
    if (byPref) return byPref;
  }

  const exactCI = models.find((m) => m.id.toLowerCase() === lower);
  if (exactCI || normalized.includes("/")) return exactCI;

  const bare = models.filter((m) => {
    const slash = m.id.indexOf("/");
    return slash !== -1 && m.id.slice(slash + 1).toLowerCase() === lower;
  });
  if (bare.length === 1) return bare[0];
  if (bare.length > 1 && preferredProvider) {
    return bare.find((m) => m.id.toLowerCase().startsWith(`${preferredProvider.toLowerCase()}/`));
  }
  return undefined;
}
