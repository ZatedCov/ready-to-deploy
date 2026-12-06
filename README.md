# 小怪 · 原生 JSON 对话工作台（Ready to Deploy）

本项目已开发、测试并通过构建，可直接同步并在 [Lovable](https://lovable.dev) 中部署使用。

## 1. 授权获取方式（无需手动配置密钥）

- 本项目全部模型调用在服务端通过 `@lovable.dev/ai-gateway` 发起（`src/routes/api/chat.ts` 与 `src/lib/models.server.ts`）。
- **在 Lovable 中自动获取授权**：将本仓库连接或同步到 Lovable 项目（或在新的 Lovable TanStack Start 项目中导入代码）后，平台会自动向沙箱与线上部署环境注入当前工作区的 `LOVABLE_API_KEY`，按工作区积分计费。
- **无需配置 `.env` 或 Secrets**，也不要改动 `@lovable.dev/ai-gateway` 的默认调用方式，更不要把 `LOVABLE_API_KEY` 暴露到浏览器端。
- 脱离 Lovable 在本地直接运行 `bun run dev` 时，因本地无平台注入的 `LOVABLE_API_KEY`，模型列表为空且调用会返回未配置凭据错误，属于正常现象。

## 2. 快速部署与构建命令

### 方式 A：直接通过 GitHub 同步到已连接的 Lovable 项目
本仓库已连接 Lovable（`main` 分支自动双向同步）：
1. 代码推送到 `main` 分支后，打开 [Lovable 编辑器](https://lovable.dev/projects/f3e80ef4-0fa9-4637-9491-b1c95866c36d) 即可看到最新提交。
2. 在 Lovable 中直接点击 **Publish / Deploy** 发布即可，平台会自动构建并注入 `LOVABLE_API_KEY`。

### 方式 B：在新的 Lovable 沙箱中快速构建与验证
在 Lovable（TanStack Start 模板）项目根目录依次执行：

```bash
bun install
bunx ai-gateway generate --model openai/gpt-6.1-sol --model anthropic/claude-fable-5-1 || bunx ai-gateway generate
oj typecheck -b --noEmit
bun run test
bun run build
```

- 若环境无 `oj`，可用 `bunx tsc --noEmit` 替代类型检查。
- 构建完成后开发服务器（端口 `8080`）会自动就绪；`src/routeTree.gen.ts` 由 Vite 插件自动生成，无需手改。

## 3. 验证授权与流式对话链路

服务就绪（默认 `http://localhost:8080`）后，可执行以下命令确认授权已生效：

```bash
# 1. 验证平台授权与工作区可用模型目录（workspace_models 应为 included）
bun -e 'import { listModels } from "@lovable.dev/ai-gateway"; const m = await listModels(); console.log("workspace_models:", m.workspace_models, "| count:", m.data.length)'

# 2. 验证首页返回 200
curl -s -o /dev/null -w "%{http_code}\n" http://localhost:8080/

# 3. 验证 /api/chat 原生 JSON 流式调用与错误回传（model 以 listModels() 实际 ID 为准）
curl -N -s -X POST http://localhost:8080/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"model":"openai/gpt-6.1-sol","stream":true,"messages":[{"role":"user","content":"只回复：好的"}]}'
```

## 4. 功能说明
- **纯 JSON 前端工作台**：左侧仅接受合法 JSON 请求体，支持按结构自动识别 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 与 Google Gemini 四大原生协议（多角色、工具调用、多模态与推理参数均保持网关原生精度）。
- **流式传输与错误回传**：实时展示流式文本 / 思考过程 / 工具调用参数与原始流事件；上游错误按真实 HTTP 状态码、协议原生错误 JSON 与 `Retry-After` 完整回传。
- **单会话无状态**：无数据库与登录依赖，刷新即清空。
