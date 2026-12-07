import { createFileRoute } from "@tanstack/react-router";
import { fetchChatModels } from "@/lib/models.server";

const NO_STORE = { "Cache-Control": "no-store" } as const;

/** Model list for the workbench picker. Every call re-reads the upstream catalog: no cache. */
export async function handleModelsRequest(): Promise<Response> {
  try {
    const models = await fetchChatModels();
    return Response.json({ models, fetchedAt: new Date().toISOString() }, { headers: NO_STORE });
  } catch (err) {
    console.error("listModels failed", err);
    return Response.json(
      { models: [], error: "模型列表暂时获取失败" },
      { status: 502, headers: NO_STORE },
    );
  }
}

export const Route = createFileRoute("/api/models")({
  server: {
    handlers: {
      GET: () => handleModelsRequest(),
    },
  },
});
