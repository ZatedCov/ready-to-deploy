# Roadmap

- [x] Pure JSON-only frontend workbench (strict JSON input validation, no plain-text chat box)
- [x] Automatic native protocol detection (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, Google Gemini Native)
- [x] Gateway-native precision for multi-role conversations, tool calling, reasoning/thinking, and multimodal inputs (no forced default system prompt)
- [x] Real-time streaming preview, raw native event stream viewer, and complete native response JSON viewer
- [x] Structured HTTP & mid-stream protocol-native error passback (status, Retry-After, diagnostics JSON)
- [x] Multi-turn assistant & tool-call reply append back into request JSON
- [x] JSON templates: built-in presets for all four protocols, save/load/delete, export/import as file
- [x] Pass official native reasoning JSON parameters through unchanged; translate only when the selected model lacks the requested protocol surface
- [x] Accept a JSON array of requests, auto-detect each protocol, and execute all requests concurrently
- [x] Keep every request's streaming events and final output separate by request ID in the UI
- [x] Pass upstream error payloads downstream without blanking or replacing their details
- [x] Commit the completed changes to the user's GitHub repository
- [x] Expose an authenticated downstream API accepting one native JSON request or an optional array
- [x] Let independent HTTP requests run concurrently, each with its own immediate streaming response
- [x] Run optional array requests concurrently and stream each downstream event with its request ID
- [x] Optional native SSE / native JSON output on /api/public/chat
- [x] Write full downstream API documentation (docs/API.md) and link it from README
- [ ] Commit and push to the user's GitHub repository
