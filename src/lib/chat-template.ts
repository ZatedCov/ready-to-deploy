// Raw native JSON request templates for all four supported protocols.
import { isRecord, parseJsonRequestText, type ProtocolId } from "./chat-types";

export type Template = {
  id: string;
  name: string;
  protocol?: ProtocolId;
  json: string;
};

export const BUILTIN_PRESETS: Template[] = [
  {
    id: "preset-chat-completions",
    name: "OpenAI Chat Completions（多角色 + 工具）",
    protocol: "chat-completions",
    json: JSON.stringify(
      {
        model: "openai/gpt-6.1-sol",
        stream: true,
        reasoning_effort: "high",
        messages: [
          { role: "system", content: "你是严谨的技术助手，需要实时信息时优先调用工具。" },
          { role: "user", content: "帮我查一下北京和上海今天的天气。" },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "get_weather",
              description: "查询指定城市的当前天气",
              parameters: {
                type: "object",
                properties: {
                  city: { type: "string", description: "城市名" },
                },
                required: ["city"],
              },
            },
          },
        ],
      },
      null,
      2,
    ),
  },
  {
    id: "preset-responses",
    name: "OpenAI Responses（原生 input + 工具）",
    protocol: "responses",
    json: JSON.stringify(
      {
        model: "openai/gpt-6.1-sol",
        stream: true,
        reasoning: { effort: "high", summary: "auto" },
        instructions: "你是天气助手，必须通过 get_weather 工具获取实时天气后再回答。",
        input: [{ role: "user", content: "北京今天天气怎么样？" }],
        tools: [
          {
            type: "function",
            name: "get_weather",
            description: "查询指定城市的当前天气",
            parameters: {
              type: "object",
              properties: {
                city: { type: "string", description: "城市名" },
              },
              required: ["city"],
            },
          },
        ],
      },
      null,
      2,
    ),
  },
  {
    id: "preset-anthropic",
    name: "Anthropic Messages（原生 tool_use）",
    protocol: "messages",
    json: JSON.stringify(
      {
        model: "anthropic/claude-fable-5-1",
        max_tokens: 4096,
        stream: true,
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
        system: "你是严谨的工程助手，需要查询数据时调用工具。",
        messages: [{ role: "user", content: "查询订单 #A1024 的当前状态。" }],
        tools: [
          {
            name: "query_order",
            description: "按订单号查询状态",
            input_schema: {
              type: "object",
              properties: {
                order_id: { type: "string", description: "订单号" },
              },
              required: ["order_id"],
            },
          },
        ],
      },
      null,
      2,
    ),
  },
  {
    id: "preset-gemini",
    name: "Google Gemini Native（contents + 工具）",
    protocol: "gemini",
    json: JSON.stringify(
      {
        model: "google/gemini-3.8-flash",
        stream: true,
        systemInstruction: {
          parts: [{ text: "你是财经助手，需要实时行情时调用 get_quote。" }],
        },
        contents: [
          {
            role: "user",
            parts: [{ text: "帮我查一下 AAPL 最新报价。" }],
          },
        ],
        tools: [
          {
            functionDeclarations: [
              {
                name: "get_quote",
                description: "查询股票实时报价",
                parameters: {
                  type: "OBJECT",
                  properties: {
                    symbol: { type: "STRING", description: "股票代码" },
                  },
                  required: ["symbol"],
                },
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 2048,
          thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true },
        },
      },
      null,
      2,
    ),
  },
];

export const DEFAULT_JSON_DRAFT = BUILTIN_PRESETS[0]?.json ?? "{}";

export function templatesToJson(templates: Template[]): string {
  return JSON.stringify(
    templates.map((t) => {
      let parsed: unknown = t.json;
      try {
        parsed = JSON.parse(t.json);
      } catch {
        // Keep raw string if invalid
      }
      return { name: t.name, request: parsed };
    }),
    null,
    2,
  );
}

export function templatesFromJson(
  text: string,
  newId: () => string,
): { templates: Template[] } | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { error: "文件不是合法的 JSON" };
  }
  const list = Array.isArray(raw) ? raw : [raw];
  const templates: Template[] = [];
  for (const [i, item] of list.entries()) {
    if (!isRecord(item)) return { error: `第 ${i + 1} 个模板必须是 JSON 对象` };
    const body = isRecord(item["request"]) ? item["request"] : item;
    const formatted = JSON.stringify(body, null, 2);
    const validated = parseJsonRequestText(formatted);
    if (!validated.ok) return { error: `第 ${i + 1} 个模板：${validated.error}` };
    const name = item["name"];
    templates.push({
      id: newId(),
      name: typeof name === "string" && name.trim() ? name.trim() : `导入的模板 ${i + 1}`,
      json: formatted,
    });
  }
  return { templates };
}
