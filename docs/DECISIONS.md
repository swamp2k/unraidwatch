# Decisions

## 2026-12-19 — Route AI calls through `paseo-llm-proxy` with automatic paid-API fallback
- **Context**: UnraidWatch runs on Cloudflare Workers and previously sent every log-analysis and AI Detective request directly to paid Anthropic/OpenAI/Gemini APIs.
- **Why**: Routing Anthropic and OpenAI requests through the self-hosted `paseo-llm-proxy` on Unraid (exposed via Cloudflare Tunnel + Cloudflare Access Service Token) lets UnraidWatch use the existing Paseo subscription pool at zero per-token API cost, while keeping the user's paid API key as a transparent fallback whenever Unraid is offline or busy.
- **Trade-offs / Gotchas**:
  - `GET /api/ai-config/proxy-status` surfaces live proxy health on **Settings → AI Provider** so it is obvious whether Paseo is active or falling back.
  - Prefilled JSON prompts in `detective.ts` and `detectiveFix.ts` were hardened to accept both Anthropic's prefill continuation and full JSON objects returned by Paseo.
  - Google Gemini calls are not proxied through `paseo-llm-proxy` and continue going direct.
