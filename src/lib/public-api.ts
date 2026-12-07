import { DEFAULT_PUBLIC_API_KEY } from "./public-api-default-key";

export const PUBLIC_API_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key",
};

async function tokenMatches(actual: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(actual)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

export async function authorizePublicApiRequest(request: Request): Promise<Response | null> {
  const expected = process.env["CHAT_API_KEY"] || DEFAULT_PUBLIC_API_KEY;
  if (!expected) {
    return Response.json(
      { error: { message: "CHAT_API_KEY 尚未配置。", type: "configuration_error" } },
      { status: 503, headers: PUBLIC_API_CORS_HEADERS },
    );
  }
  const authorization = request.headers.get("Authorization");
  const actual = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length).trim()
    : (request.headers.get("X-API-Key")?.trim() ?? "");
  if (!actual || !(await tokenMatches(actual, expected))) {
    return Response.json(
      { error: { message: "请提供有效的 Bearer 接口密钥。", type: "authentication_error" } },
      { status: 401, headers: PUBLIC_API_CORS_HEADERS },
    );
  }
  return null;
}
