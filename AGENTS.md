<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.

## What Lovable manages

Rules outside this block are the project's own. Change the pieces below in
Lovable, not by hand. With the [Lovable MCP](https://mcp.lovable.dev)
connected, `send_message` asks Lovable to do it; otherwise ask the user to
use the editor.

- **Database.** Do not add or edit `supabase/migrations/` or `drizzle/`.
  Ask Lovable to change the schema.
- **Generated files.** Do not edit a file whose header says it is automatically
  generated.
- **AI gateway.** Keep model calls on Lovable's gateway, and keep
  `LOVABLE_API_KEY` out of browser code.
- **Connectors.** Lovable provides native connectors. `list_connectors` shows
  which are enabled; `add_connector` only returns the dashboard link. When a
  connector is enabled, calls go through the connector gateway and need
  `LOVABLE_API_KEY`. When Lovable does not provide one, users can bring their
  own key and store it in Secrets.
- **Secrets.** Lovable manages them. Do not put secret values in the repo.
<!-- LOVABLE:END -->

## Project rules

- AI model calls live only in `src/routes/api/chat.ts` and `src/lib/models.*`, called by the chat page. Why: the workspace AI credential is for features inside this app; never add key-gated passthrough routes (e.g. `/v1/*`) that no screen calls.
- Chat streams plain text from `/api/chat`; the model is picked at runtime from `listModels()`. Why: the picker shows whatever the workspace catalog offers.
- Conversation state stays in memory only (no database, no sign-in). Why: single-session chat by design.
- `/api/public/chat` is the authenticated downstream API. Independent HTTP requests run concurrently with separate NDJSON streams; optional arrays use request-tagged NDJSON envelopes. Why: downstream callers must never wait for an earlier stream, and errors must remain attached to their request.
