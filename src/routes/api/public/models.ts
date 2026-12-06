import { createFileRoute } from "@tanstack/react-router";
import { isRecord, type UnknownRecord } from "@/lib/chat-types";
import { fetchChatModels } from "@/lib/models.server";
import { authorizePublicApiRequest, PUBLIC_API_CORS_HEADERS } from "@/lib/public-api";

function modelListError(error: unknown): Response {
  const source: UnknownRecord = isRecord(error) ? { ...error } : {};
  const message =
    error instanceof Error && error.message
      ? error.message
      : typeof source["message"] === "string"
        ? source["message"]
        : "模型列表获取失败。";
  const httpStatus = source["httpStatus"];
  const status =
    typeof httpStatus === "number" && httpStatus >= 400 && httpStatus <= 599 ? httpStatus : 502;

  return Response.json(
    {
      status,
      message,
      error: {
        ...source,
        message,
        type: typeof source["type"] === "string" ? source["type"] : "model_list_error",
      },
    },
    {
      status,
      headers: { "Cache-Control": "no-store", ...PUBLIC_API_CORS_HEADERS },
    },
  );
}

export async function handlePublicModelsRequest(request: Request): Promise<Response> {
  const unauthorized = await authorizePublicApiRequest(request);
  if (unauthorized) return unauthorized;

  try {
    const models = await fetchChatModels();
    return Response.json(
      { object: "list", data: models },
      { headers: { "Cache-Control": "no-store", ...PUBLIC_API_CORS_HEADERS } },
    );
  } catch (error) {
    console.error("Public model list failed", error);
    return modelListError(error);
  }
}

export const Route = createFileRoute("/api/public/models")({
  server: {
    handlers: {
      GET: ({ request }) => handlePublicModelsRequest(request),
      OPTIONS: () => new Response(null, { status: 204, headers: PUBLIC_API_CORS_HEADERS }),
    },
  },
});
