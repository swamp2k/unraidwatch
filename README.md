# UnraidWatch

**UnraidWatch** is a self-hosted monitoring, alerting, and AI troubleshooting dashboard for Unraid 7.2+ servers. It runs on Cloudflare Pages (`frontend/`) and Cloudflare Workers (`worker/`, backed by D1 and KV), with an optional outbound-pull companion agent (`agent/`) on Unraid for AI Detective remediation.

## How the pieces fit together

- **Frontend (`frontend/`)**: React + Vite PWA showing live server stats, Docker/VM controls, log monitors, alert rules, and AI Detective investigations.
- **Worker API (`worker/`)**: Hono API on Cloudflare Workers handling Unraid GraphQL calls, cron monitors, notifications (email + Web Push), Nexus integration, and AI analysis.
- **AI Routing (Paseo Subscription Proxy + Paid Fallback)**:
  - When `PASEO_PROXY_URL` (`https://llm.jeppesen.cc`) and the `PASEO_PROXY_KEY` Worker secret are configured, all Anthropic Claude and OpenAI requests (log analysis, AI Detective, and Detective Fix) are routed first through your Unraid `paseo-llm-proxy` container over a Cloudflare Tunnel (authenticated with Cloudflare Access Service Token headers `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`).
  - If Unraid, the tunnel, or the proxy is offline, busy (`503`), rate-limited (`429`), or returns any non-OK status, UnraidWatch automatically falls back to the paid API key configured in **Settings → AI Provider**.
  - **Settings → AI Provider** displays a live **Paseo Subscription Proxy (Primary)** status card (`GET /api/ai-config/proxy-status`) with a **Test connection** button and labels the form below as **Paid Fallback Provider**.

## Running & Deploying

```bash
npm install
npm run dev:worker     # local Worker emulator (:8787)
npm run dev:frontend   # Vite dev server (:5173)
```

Worker secrets for Paseo proxy (set via `cd worker && npx wrangler secret put <NAME>`):
- `PASEO_PROXY_KEY`
- `CF_ACCESS_CLIENT_ID`
- `CF_ACCESS_CLIENT_SECRET`

See [`AGENTS.md`](AGENTS.md) for full developer details and [`docs/DECISIONS.md`](docs/DECISIONS.md) for architectural decisions.
