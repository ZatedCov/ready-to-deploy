import { createServerFn } from "@tanstack/react-start";
import { fetchChatModels, type ChatModelOption } from "./models.server";

export const getChatModels = createServerFn({ method: "GET" }).handler(
  async (): Promise<{ models: ChatModelOption[]; error?: string }> => {
    try {
      return { models: await fetchChatModels() };
    } catch (err) {
      console.error("listModels failed", err);
      return { models: [], error: "模型列表暂时获取失败" };
    }
  },
);
